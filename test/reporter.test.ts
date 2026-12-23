import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Issue } from "../src/github.ts";
import { Ledger } from "../src/ledger.ts";
import { type ReportFacts, renderReportJson } from "../src/report.ts";
import {
  measureQuality,
  type QualityApi,
  REPORT_LABEL,
  Reporter,
  type ReporterOptions,
  reportIssueTitle,
} from "../src/reporter.ts";
import { RunLog } from "../src/runlog.ts";
import type { RunState } from "../src/runstate.ts";
import { itemEvidenceDir } from "../src/tirion-usage.ts";
import { ITEM } from "./fakes.ts";
import { fakeClock, tempDir } from "./helpers.ts";

const RUN: RunState = {
  runId: "night-test",
  startedAt: "2026-12-22T20:00:00.000Z",
  endAt: new Date(2026, 11, 23, 7, 0).toISOString(),
  restarts: 0,
};

const DOWN = new Error("SonarQube is down");

/** A SonarQube that answers each reading from a list; an `Error` is a call that fails. */
function fakeSonar(issues: readonly (number | Error)[], coverage: readonly (string | Error)[]) {
  const calls = { issues: 0, measures: 0 };
  const next = <T>(answers: readonly (T | Error)[], index: number): T => {
    const answer = answers[Math.min(index, answers.length - 1)];
    if (answer instanceof Error || answer === undefined) throw answer ?? DOWN;
    return answer;
  };
  const sonar: QualityApi = {
    issues: async () => {
      calls.issues += 1;
      return { items: [], total: next(issues, calls.issues - 1) };
    },
    measures: async () => {
      calls.measures += 1;
      const value = next(coverage, calls.measures - 1);
      return value === "" ? {} : { coverage: value };
    },
  };
  return { sonar, calls };
}

/** A GitHub that keeps the issues it is given. */
function fakeGitHub(open: Issue[] = []) {
  const calls: string[] = [];
  const github: NonNullable<ReporterOptions["github"]> = {
    issues: async (label) => {
      calls.push(`issues ${label}`);
      return open;
    },
    createIssue: async (issue) => {
      calls.push(`create ${issue.title} [${issue.labels?.join(",")}]`);
      const created = { number: 31, title: issue.title, body: issue.body, url: "", labels: [] };
      open.push(created);
      return created;
    },
    updateIssue: async (number, body) => {
      calls.push(`update ${number}`);
      return { number, title: "", body, url: "", labels: [] };
    },
  };
  return { github, calls, open };
}

/** Leaves a file in the evidence of an item, as a Tirion run under `dir` would. */
function leaveEvidence(dir: string, item: string, name: string, text: string): void {
  const evidence = itemEvidenceDir(join(dir, "tirion"), item);
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, name), text);
}

/** The result file of a Tirion run that used these tokens. */
function resultOf(inputTokens: number, outputTokens: number): string {
  const turn = { input_tokens: inputTokens, output_tokens: outputTokens };
  return JSON.stringify({ session_id: "sess_abc1", exit_code: 0, usage: { turn } });
}

/** A Reporter on a ledger and a run log in a temporary directory, and fakes for the rest. */
function setup(t: TestContext, options: Partial<ReporterOptions> = {}) {
  const dir = tempDir(t);
  const now = fakeClock("2026-12-22T20:00:00.000Z", 60_000);
  const ledger = new Ledger({ path: join(dir, "ledger.jsonl"), now });
  const log = new RunLog({ dir: join(dir, "runs"), runId: RUN.runId, now });
  const narrated: ReportFacts[] = [];
  const published: string[] = [];
  const reporter = new Reporter({
    dir: join(dir, "reports"),
    runsDir: join(dir, "runs"),
    tirionDir: join(dir, "tirion"),
    ledger,
    scout: { backlog: async () => ({ items: [ITEM], failures: [] }) },
    sonar: fakeSonar([12, 9], ["81.4", "83"]).sonar,
    narrator: async (facts) => {
      narrated.push(facts);
      return { summary: "A quiet night.", next: "Start with `todo-1`." };
    },
    publish: async (path, message) => void published.push(`${message}: ${path}`),
    log: (event, fields) => void log.append(event, fields),
    now,
    ...options,
  });
  const events = () => log.entries().map((entry) => [entry.event, entry.role, entry.detail]);
  return { dir, reporter, ledger, log, narrated, published, events };
}

test("the quality is the open issues and the coverage, as far as SonarQube answers", async () => {
  const { sonar, calls } = fakeSonar([12], ["81.4"]);

  assert.deepEqual(await measureQuality(sonar), { issues: 12, coverage: 81.4 });
  assert.deepEqual(calls, { issues: 1, measures: 1 });
  assert.deepEqual(await measureQuality(fakeSonar([DOWN], ["81.4"]).sonar), { coverage: 81.4 });
  assert.deepEqual(await measureQuality(fakeSonar([3], [DOWN]).sonar), { issues: 3 });
  // A project that was never covered has no coverage measure.
  assert.deepEqual(await measureQuality(fakeSonar([3], [""]).sonar), { issues: 3 });
  assert.equal(await measureQuality(fakeSonar([DOWN], [DOWN]).sonar), undefined);
});

test("the quality at the start of the shift is logged once for a run", async (t) => {
  const { reporter, events } = setup(t);

  await reporter.baseline(RUN);
  // A restarted process finds the reading in the log.
  await reporter.baseline(RUN);

  assert.deepEqual(events(), [
    ["quality.measured", "reporter", { at: "start", issues: 12, coverage: 81.4 }],
  ]);
});

test("a start without SonarQube logs no reading and does not throw", async (t) => {
  const { reporter, events } = setup(t, { sonar: fakeSonar([DOWN], [DOWN]).sonar });

  await reporter.baseline(RUN);

  assert.deepEqual(events(), []);
});

test("the report is written from the ledger, the log, the backlog and SonarQube, and published", async (t) => {
  const { dir, reporter, ledger, log, narrated, published, events } = setup(t);
  log.append("run.started");
  await reporter.baseline(RUN);
  ledger.record({
    item: "sonar-1",
    outcome: "merged",
    title: "Remove the unused variable",
    pr: "https://github.com/acme/app/pull/7",
  });
  ledger.record({ item: ITEM.id, outcome: "needs-human", reason: "Not green" });

  const path = await reporter.write(RUN);

  assert.equal(path, join(dir, "reports", "2026-12-23.md"));
  const report = readFileSync(path, "utf8");
  assert.match(report, /^# Night shift report 2026-12-23\n/);
  assert.match(
    report,
    /\n\nA quiet night\.\n\n## Headline\n\n- Merged: 1\n- Failed: 0\n- Left for a human: 1\n/,
  );
  assert.match(report, /- Pull request: https:\/\/github\.com\/acme\/app\/pull\/7\n/);
  assert.match(report, /\| Open SonarQube issues \| 12 \| 9 \|\n\| Coverage \| 81\.4% \| 83% \|/);
  assert.match(report, /## What the crew would do next\n\nStart with `todo-1`\.\n$/);
  // The item left for a human is in the ledger: it does not wait in the backlog.
  assert.equal(narrated.length, 1);
  assert.deepEqual(narrated[0]?.pending, []);
  assert.equal(narrated[0]?.needsHuman.length, 1);
  assert.deepEqual(published, [`Add the night shift report of 2026-12-23: ${path}`]);
  assert.deepEqual(events().slice(2), [
    ["quality.measured", "reporter", { at: "end", issues: 9, coverage: 83 }],
    [
      "report.written",
      "reporter",
      { date: "2026-12-23", merged: 1, failed: 0, needsHuman: 1, narrated: true },
    ],
  ]);
});

test("the report is written as JSON beside the Markdown, from the same facts", async (t) => {
  const { dir, reporter, ledger, log, narrated, published } = setup(t);
  log.append("run.started");
  ledger.record({
    item: "sonar-1",
    outcome: "merged",
    title: "Remove the unused variable",
    pr: "https://github.com/acme/app/pull/7",
  });
  ledger.record({ item: ITEM.id, outcome: "needs-human", reason: "Not green" });

  const path = await reporter.write(RUN);

  assert.deepEqual(readdirSync(join(dir, "reports")).sort(), ["2026-12-23.json", "2026-12-23.md"]);
  const text = readFileSync(join(dir, "reports", "2026-12-23.json"), "utf8");
  assert.equal(text, renderReportJson(narrated[0] as ReportFacts));
  const json = JSON.parse(text);
  assert.equal(json.date, "2026-12-23");
  assert.deepEqual(
    [json.headline.merged, json.headline.failed, json.headline.leftForAHuman],
    [1, 0, 1],
  );
  assert.deepEqual(
    json.items.map((item: { id: string; pr: string | null }) => [item.id, item.pr]),
    [
      ["sonar-1", "https://github.com/acme/app/pull/7"],
      [ITEM.id, null],
    ],
  );
  // The Markdown is the report that is published, and the path the Reporter answers with.
  assert.deepEqual(published, [`Add the night shift report of 2026-12-23: ${path}`]);

  // Written again, the file is replaced and nothing is left beside it.
  await reporter.write(RUN);
  assert.deepEqual(readdirSync(join(dir, "reports")).sort(), ["2026-12-23.json", "2026-12-23.md"]);
});

test("the report states what Tirion used from the result files of each item", async (t) => {
  const { dir, reporter, ledger } = setup(t);
  ledger.record({ item: "sonar-1", outcome: "merged", title: "Remove the unused variable" });
  ledger.record({ item: ITEM.id, outcome: "needs-human", reason: "Not green" });
  ledger.record({ item: "dep-1", outcome: "failed", reason: "The gate step failed" });
  leaveEvidence(dir, "sonar-1", "round-0-1.result.json", resultOf(1200, 340));
  leaveEvidence(dir, "sonar-1", "round-1-1.result.json", resultOf(800, 60));
  leaveEvidence(dir, "sonar-1", "round-0-1.session.json", resultOf(7, 7));
  leaveEvidence(dir, ITEM.id, "round-0-1.result.json", resultOf(50, 5));
  leaveEvidence(dir, ITEM.id, "round-0-2.result.json", "cut sho");

  const report = readFileSync(await reporter.write(RUN), "utf8");

  assert.deepEqual(report.match(/- Tirion usage: [^\n]+/g), [
    "- Tirion usage: 3 runs, 2050 input tokens, 405 output tokens (1 result file unreadable)",
    "- Tirion usage: 2 runs, 2000 input tokens, 400 output tokens",
    "- Tirion usage: 1 run, 50 input tokens, 5 output tokens (1 result file unreadable)",
    // No Tirion run of this item left a result file.
    "- Tirion usage: 0 runs, 0 input tokens, 0 output tokens",
  ]);
});

test("a report is written from the facts alone when the agent, the scan and SonarQube fail", async (t) => {
  const { reporter, events } = setup(t, {
    narrator: async () => {
      throw new Error("the model is down");
    },
    scout: {
      backlog: async () => {
        throw new Error("the scan failed");
      },
    },
    sonar: fakeSonar([DOWN], [DOWN]).sonar,
  });

  const report = readFileSync(await reporter.write(RUN), "utf8");

  assert.match(report, /reported [^\n]+\.\n\n## Headline\n/);
  assert.match(report, /\| Coverage \| n\/a \| n\/a \|/);
  assert.match(report, /next\n\nThe backlog is empty: nothing waits for the next shift\.\n$/);
  assert.deepEqual(events().at(-1)?.[2], {
    date: "2026-12-23",
    merged: 0,
    failed: 0,
    needsHuman: 0,
    narrated: false,
  });
});

test("a report with no agent, publisher or log is still a file", async (t) => {
  const dir = tempDir(t);
  const reporter = new Reporter({
    dir,
    runsDir: dir,
    tirionDir: join(dir, "tirion"),
    ledger: new Ledger({ path: join(dir, "ledger.jsonl") }),
    scout: { backlog: async () => ({ items: [ITEM], failures: [] }) },
    sonar: fakeSonar([4], ["70"]).sonar,
    now: fakeClock(),
  });

  const report = readFileSync(await reporter.write(RUN), "utf8");

  assert.match(report, /\| Open SonarQube issues \| n\/a \| 4 \|/);
  assert.match(
    report,
    /\n1 backlog item waits for the next shift\. The most urgent first:\n\n- `todo-1` /,
  );
});

test("with an issue asked for, the report is posted once for a run and updated after", async (t) => {
  const { github, calls, open } = fakeGitHub();
  const { reporter } = setup(t, { github });

  const first = readFileSync(await reporter.write(RUN), "utf8");
  assert.equal(open[0]?.body, first);
  await reporter.write(RUN);

  const title = "Night shift report 2026-12-23 (night-test)";
  assert.deepEqual(calls, [
    `issues ${REPORT_LABEL}`,
    `create ${title} [${REPORT_LABEL}]`,
    `issues ${REPORT_LABEL}`,
    "update 31",
  ]);
  assert.equal(reportIssueTitle({ date: "2026-12-23", runId: "night-test" } as ReportFacts), title);
  // The Scout takes the issues labelled `night-shift` for work: a report is not one of them.
  assert.notEqual(REPORT_LABEL, "night-shift");
});

test("a push that fails throws, and the report is on disk all the same", async (t) => {
  const { dir, reporter } = setup(t, {
    publish: async () => {
      throw new Error("git push failed");
    },
  });

  await assert.rejects(reporter.write(RUN), /git push failed/);

  assert.match(
    readFileSync(join(dir, "reports", "2026-12-23.md"), "utf8"),
    /^# Night shift report/,
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDuration } from "../src/duration.ts";
import type { BacklogItem } from "../src/item.ts";
import type { LedgerEntry, LedgerOutcome } from "../src/ledger.ts";
import {
  collectFacts,
  flakyLines,
  headlineNumbers,
  isReading,
  nextFromBacklog,
  PENDING_LISTED,
  pendingList,
  QUALITY_EVENT,
  qualityDetail,
  qualityOf,
  REPORT_SCHEMA_VERSION,
  type ReportFacts,
  type ReportInput,
  type ReportJson,
  renderFacts,
  renderReport,
  renderReportJson,
  reportDate,
  reportJson,
  workedMs,
} from "../src/report.ts";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";
import type { RunState } from "../src/runstate.ts";
import { NO_USAGE, type TirionUsage } from "../src/tirion-usage.ts";

// Seven in the morning on the local clock, the clock the end time is read on.
const END = new Date(2026, 11, 23, 7, 0, 0);
const T0 = Date.parse("2026-12-22T20:00:00.000Z");
const MINUTE = 60_000;

const RUN: RunState = {
  runId: "night-20261222T200000Z",
  startedAt: new Date(T0).toISOString(),
  endAt: END.toISOString(),
  restarts: 1,
};

/** A run log entry `minutes` after the start of the run. */
function logged(minutes: number, event: RunEvent, detail?: RunLogEntry["detail"]): RunLogEntry {
  const ts = new Date(T0 + minutes * MINUTE).toISOString();
  return { ts, run: RUN.runId, event, ...(detail ? { detail } : {}) };
}

function itemEvent(minutes: number, event: RunEvent, item: string): RunLogEntry {
  return { ...logged(minutes, event), item };
}

function entry(minutes: number, fields: Omit<LedgerEntry, "ts">): LedgerEntry {
  return { ts: new Date(T0 + minutes * MINUTE).toISOString(), ...fields };
}

function pending(count: number): BacklogItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `todo-${index + 1}`,
    source: "todo",
    title: `Do  thing\n${index + 1}`,
    detail: "",
    priority: 3,
  }));
}

const MERGED = entry(30, {
  item: "sonar-1",
  outcome: "merged",
  source: "sonar",
  title: "Remove the unused variable",
  pr: "https://github.com/acme/app/pull/7",
  summary: "Removed `unused`.\n\nAdded a test.",
  reviseRounds: 1,
  detail: { gate: "SonarQube quality gate passed, 2 GitHub checks passed" },
});
const STUCK = entry(90, {
  item: "todo-9",
  outcome: "needs-human",
  source: "todo",
  title: "Handle the empty list",
  pr: "https://github.com/acme/app/pull/8",
  reason: "Not green after 3 revise rounds: npm run check failed",
  lastError: "1 test failed",
  reviseRounds: 3,
});
const CRASHED = entry(100, { item: "dep-1", outcome: "failed", reason: "The gate step failed" });

const ENTRIES: RunLogEntry[] = [
  logged(0, "run.started"),
  logged(1, QUALITY_EVENT, qualityDetail({ issues: 12, coverage: 81.44 }, "start")),
  itemEvent(2, "item.started", "sonar-1"),
  itemEvent(30, "item.finished", "sonar-1"),
  itemEvent(40, "item.started", "todo-9"),
  logged(60, "heartbeat"),
  // Killed after an hour, in the middle of an item, and started again twenty minutes later.
  logged(80, "run.resumed"),
  itemEvent(81, "item.started", "todo-9"),
  itemEvent(90, "item.finished", "todo-9"),
  itemEvent(91, "item.started", "dep-1"),
  itemEvent(100.125, "item.finished", "dep-1"),
  logged(200, "heartbeat"),
];

/** What Tirion used for each item; nothing for `dep-1`, which has no result file. */
const USAGE: Record<string, TirionUsage> = {
  "sonar-1": { runs: 2, inputTokens: 2000, outputTokens: 400, skipped: 0 },
  "todo-9": { runs: 1, inputTokens: 50, outputTokens: 5, skipped: 1 },
  // Finished before this run started: not an item of this report.
  "old-1": { runs: 9, inputTokens: 9000, outputTokens: 900, skipped: 9 },
};

const INPUT: ReportInput = {
  run: RUN,
  entries: ENTRIES,
  usageOf: (item) => USAGE[item] ?? NO_USAGE,
  ledger: [
    entry(-600, { item: "old-1", outcome: "merged", title: "Last night's work" }),
    MERGED,
    STUCK,
    CRASHED,
  ],
  pending: pending(2),
  quality: { issues: 9, coverage: 83 },
  now: new Date(T0 + 200 * MINUTE),
};

test("a report is dated by the morning its run ends", () => {
  assert.equal(reportDate(RUN), "2026-12-23");
  assert.equal(
    reportDate({ ...RUN, endAt: new Date(2027, 0, 5, 7, 0).toISOString() }),
    "2027-01-05",
  );
});

test("the hours worked leave out the time between a kill and the restart", () => {
  assert.equal(workedMs(ENTRIES), (60 + 120) * MINUTE);
  assert.equal(workedMs([]), 0);
  assert.equal(workedMs([logged(5, "heartbeat")]), 0);
  assert.equal(workedMs([logged(0, "run.started")]), 0);
});

test("the facts are the items of this run, its restarts and the quality at both ends", () => {
  const facts = collectFacts(INPUT);

  assert.deepEqual(facts, {
    date: "2026-12-23",
    runId: RUN.runId,
    startedAt: "2026-12-22T20:00:00.000Z",
    reportedAt: "2026-12-22T23:20:00.000Z",
    hoursWorked: 3,
    durations: new Map([
      ["sonar-1", 28 * MINUTE],
      ["todo-9", 30 * MINUTE],
      ["dep-1", 9.125 * MINUTE],
    ]),
    durationTotalMs: 67.125 * MINUTE,
    usage: new Map([
      ["sonar-1", USAGE["sonar-1"]],
      ["todo-9", USAGE["todo-9"]],
      ["dep-1", NO_USAGE],
    ]),
    usageTotal: { runs: 3, inputTokens: 2050, outputTokens: 405, skipped: 1 },
    restarts: 1,
    restartTimeline: [
      {
        lastSeen: "2026-12-22T21:00:00.000Z",
        resumed: "2026-12-22T21:20:00.000Z",
        gapMs: 20 * MINUTE,
        item: "todo-9",
        step: "unknown",
      },
    ],
    humanInputs: 0,
    merged: [MERGED],
    failed: [CRASHED],
    needsHuman: [STUCK],
    quality: { start: { issues: 12, coverage: 81.44 }, end: { issues: 9, coverage: 83 } },
    stepDurations: [],
    flakyChecks: [],
    skipped: [],
    pending: pending(2),
    pendingTotal: 2,
  });
});

/** The `check.flaky` line of an item, `minutes` after the start of the run. */
function flaky(minutes: number, item: string, detail: RunLogEntry["detail"]): RunLogEntry {
  return { ...logged(minutes, "check.flaky", detail), item };
}

test("the report lists the flaky checks of the shift, each once and in the order of their text", () => {
  const lint = { check: "lint", source: "github", sha: "abc1234def5678" };
  const entries = [
    ...ENTRIES,
    flaky(31, "todo-9", { check: "verify", source: "local", sha: "fffffff0000000" }),
    flaky(32, "sonar-1", { check: "Zeta\nscan", source: "github", sha: "abc1234def5678" }),
    flaky(33, "sonar-1", lint),
    // The same check on the same commit for the same item, logged again: one line.
    flaky(34, "sonar-1", lint),
    // The same check on the same commit for another item is another line.
    flaky(35, "todo-9", lint),
    // Lines that name no check, or no item, are left out.
    flaky(36, "sonar-1", { check: "lint" }),
    logged(37, "check.flaky", lint),
  ];

  const facts = collectFacts({ ...INPUT, entries });

  // By `localeCompare`, which puts `lint` before `Zeta`: a bare sort would put `Zeta` first.
  assert.deepEqual(facts.flakyChecks, [
    "- `lint` (github) on `abc1234`, item `sonar-1`",
    "- `lint` (github) on `abc1234`, item `todo-9`",
    "- `verify` (local) on `fffffff`, item `todo-9`",
    "- `Zeta scan` (github) on `abc1234`, item `sonar-1`",
  ]);
  assert.deepEqual(flakyLines(entries), facts.flakyChecks);
  // After the items, before the quality of the project.
  const section = ["", "## Flaky checks", facts.flakyChecks.join("\n"), "## Quality trend"];
  const rendered = renderFacts(facts);
  assert.ok(rendered.includes(section.join("\n\n")), rendered);
  assert.ok(rendered.indexOf("## Failed") < rendered.indexOf("## Flaky checks"), rendered);
});

test("a shift without a flaky check has no section for them", () => {
  const facts = collectFacts(INPUT);

  assert.deepEqual(facts.flakyChecks, []);
  assert.deepEqual(flakyLines([]), []);
  assert.doesNotMatch(renderFacts(facts), /Flaky checks/);
  assert.doesNotMatch(renderReport(facts), /Flaky checks/);
});

/** The lines of the run with others among them, in the order of their times as a log has them. */
function withLines(...added: RunLogEntry[]): RunLogEntry[] {
  return [...ENTRIES, ...added].sort((a, b) => a.ts.localeCompare(b.ts));
}

/** The `backlog.scanned` line of a scan that left these quarantined items out. */
function scanned(minutes: number, skipped: { id: string; reason: string }[]): RunLogEntry {
  return logged(minutes, "backlog.scanned", { items: 5, pending: 1, skipped });
}

test("the report lists the quarantined items the shift skipped, by id, each with its reason", () => {
  const entries = withLines(
    scanned(1.5, [
      { id: "todo-2", reason: "The owner\n is on it" },
      { id: "github-issue-73", reason: "Waits for a decision" },
      // Taken off the list during the night: the restart took it, and it is an item of the report.
      { id: "dep-1", reason: "Breaks the build" },
    ]),
    // A later scan names an item again, and one whose reason is blank.
    scanned(35, [
      { id: "todo-2", reason: "The owner is on it" },
      { id: "Zeta", reason: " " },
    ]),
    flaky(36, "sonar-1", { check: "lint", source: "github", sha: "abc1234def5678" }),
  );

  const facts = collectFacts({ ...INPUT, entries, pending: pending(3) });

  // By `localeCompare`, which puts `todo-2` before `Zeta`: a bare sort would put `Zeta` first.
  assert.deepEqual(facts.skipped, [
    { id: "github-issue-73", reason: "Waits for a decision" },
    { id: "todo-2", reason: "The owner is on it" },
    { id: "Zeta", reason: " " },
  ]);
  // After the items and before the flaky checks, one line each.
  const section = [
    "",
    "## Skipped",
    "- `github-issue-73`: Waits for a decision\n- `todo-2`: The owner is on it\n- `Zeta`",
    "## Flaky checks",
  ];
  const rendered = renderFacts(facts);
  assert.ok(rendered.includes(section.join("\n\n")), rendered);
  assert.ok(rendered.indexOf("## Failed") < rendered.indexOf("## Skipped"), rendered);
  assert.match(renderReport(facts), /\n## Skipped\n\n- `github-issue-73`: /);
  // A skipped item is neither merged nor failed, and it does not wait for the next shift.
  const plain = collectFacts(INPUT);
  assert.deepEqual(headlineNumbers(facts), headlineNumbers(plain));
  assert.equal(renderReportJson(facts), renderReportJson(plain));
  assert.deepEqual(
    facts.pending.map((item) => item.id),
    ["todo-1", "todo-3"],
  );
  assert.equal(facts.pendingTotal, 2);
  assert.doesNotMatch(nextFromBacklog(facts), /todo-2/);
});

test("a shift that skipped nothing has no section for it", () => {
  const unnamed = withLines(logged(1.5, "backlog.scanned", { items: 5, pending: 1 }));
  const facts = collectFacts({ ...INPUT, entries: unnamed });

  assert.deepEqual(facts.skipped, []);
  assert.doesNotMatch(renderFacts(facts), /Skipped/);
  assert.equal(renderReport(facts), renderReport(collectFacts(INPUT)));
});

test("without a reading now the last one logged for a report is the end of the shift", () => {
  const earlier = logged(190, QUALITY_EVENT, qualityDetail({ issues: 10 }, "end"));
  const { quality: _now, ...offline } = INPUT;

  assert.deepEqual(collectFacts({ ...offline, entries: [...ENTRIES, earlier] }).quality, {
    start: { issues: 12, coverage: 81.44 },
    end: { issues: 10 },
  });
  assert.deepEqual(collectFacts({ ...offline, entries: [earlier] }).quality, {
    end: { issues: 10 },
  });
  assert.deepEqual(collectFacts({ ...offline, entries: [] }).quality, {});
  assert.equal(isReading(earlier, "end"), true);
  assert.equal(isReading(earlier, "start"), false);
  assert.deepEqual(qualityOf(logged(1, QUALITY_EVENT, { issues: "many", coverage: 80 })), {
    coverage: 80,
  });
});

test("the facts name at most ten waiting items and count them all", () => {
  const facts = collectFacts({ ...INPUT, pending: pending(PENDING_LISTED + 3) });

  assert.equal(facts.pending.length, PENDING_LISTED);
  assert.equal(facts.pendingTotal, 13);
  assert.match(nextFromBacklog(facts), /^13 backlog items wait for the next shift\./);
  assert.match(nextFromBacklog(facts), /\n\nAnd 3 more\.$/);
  assert.equal(pendingList(facts).split("\n")[0], "- `todo-1` (todo, priority 3): Do thing 1");
});

test("the report states the facts in its sections, with the Reporter's words around them", () => {
  const report = renderReport(collectFacts(INPUT), {
    summary: "A quiet night.",
    next: "Start with `todo-1`.",
  });

  assert.equal(
    report,
    `# Night shift report 2026-12-23

Run \`night-20261222T200000Z\`, started 2026-12-22T20:00:00.000Z, reported 2026-12-22T23:20:00.000Z.

A quiet night.

## Headline

- Merged: 1
- Failed: 1
- Left for a human: 1
- Hours worked: 3.0
- Time on items: 1h 07m 07s
- Tirion usage: 3 runs, 2050 input tokens, 405 output tokens (1 result file unreadable)
- Restarts survived: 1
- Human input requested: 0

## Restarts

- Last seen 2026-12-22T21:00:00.000Z, resumed 2026-12-22T21:20:00.000Z, gap 20m 00s, item \`todo-9\`, step \`unknown\`

## Merged

### Remove the unused variable

- Pull request: https://github.com/acme/app/pull/7
- Item: \`sonar-1\` (sonar), 1 revise round
- Time taken: 28m 00s
- SonarQube gate: SonarQube quality gate passed, 2 GitHub checks passed
- Tirion usage: 2 runs, 2000 input tokens, 400 output tokens
- What changed:

  > Removed \`unused\`.
  >
  > Added a test.

## Needs a human

### Handle the empty list

- Item: \`todo-9\` (todo), 3 revise rounds
- Time taken: 30m 00s
- Pull request: https://github.com/acme/app/pull/8
- Reason: Not green after 3 revise rounds: npm run check failed
- Tirion usage: 1 run, 50 input tokens, 5 output tokens (1 result file unreadable)
- Last error:

  > 1 test failed

## Failed

### dep-1

- Item: \`dep-1\`
- Time taken: 9m 07s
- Reason: The gate step failed
- Tirion usage: 0 runs, 0 input tokens, 0 output tokens

## Quality trend

| | Start of shift | End of shift |
| --- | --- | --- |
| Open SonarQube issues | 12 | 9 |
| Coverage | 81.4% | 83% |

## Step durations

No step finished.

## What the crew would do next

Start with \`todo-1\`.
`,
  );
});

test("each item states how long it took without the downtime, and the headline their sum", () => {
  const input: ReportInput = {
    ...INPUT,
    entries: [
      logged(0, "run.started"),
      itemEvent(5, "item.started", "sonar-1"),
      itemEvent(8.75, "item.finished", "sonar-1"),
      itemEvent(10, "item.started", "dep-1"),
      logged(30, "heartbeat"),
      // Killed in the middle of the item, started again an hour and a half later.
      logged(120, "run.resumed"),
      itemEvent(121, "item.started", "dep-1"),
      itemEvent(165.1, "item.finished", "dep-1"),
      // In the ledger, but the process died before the log saw it finish.
      itemEvent(166, "item.started", "todo-9"),
    ],
  };
  const facts = collectFacts(input);
  const report = renderReport(facts);

  assert.match(report, /\n- Hours worked: [^\n]+\n- Time on items: 1h 08m 51s\n/);
  assert.match(report, /\n- Item: `sonar-1` \(sonar\), 1 revise round\n- Time taken: 3m 45s\n/);
  assert.match(report, /\n- Item: `dep-1`\n- Time taken: 1h 05m 06s\n/);
  assert.match(report, /\n- Item: `todo-9` \(todo\), 3 revise rounds\n- Pull request: /);
  assert.equal(report.match(/- Time taken: /g)?.length, 2);
  assert.equal(facts.durationTotalMs, 68 * MINUTE + 51_000);
  // Nothing but the log decides the times: the same log gives the same report at any hour.
  assert.equal(renderReport(collectFacts(input)), report);
  assert.equal(
    renderFacts(collectFacts({ ...input, now: new Date(T0 + 900 * MINUTE) })),
    renderFacts(facts),
  );
});

test("the restarts the headline counts are listed below it, oldest first", () => {
  const step = (minutes: number, item: string, name: string): RunLogEntry => ({
    ...itemEvent(minutes, "step.started", item),
    detail: { step: name },
  });
  const facts = collectFacts({
    ...INPUT,
    entries: [
      logged(0, "run.started"),
      itemEvent(2, "item.started", "sonar-1"),
      step(3, "sonar-1", "code"),
      logged(10, "heartbeat"),
      logged(12.5, "run.resumed"),
      itemEvent(13, "item.started", "sonar-1"),
      itemEvent(30, "item.finished", "sonar-1"),
      logged(31, "run.resumed"),
      itemEvent(32, "item.started", "todo-9"),
    ],
  });
  const report = renderReport(facts);

  assert.equal(facts.restarts, 2);
  assert.equal(facts.restartTimeline.length, 2);
  assert.ok(
    report.includes(`- Restarts survived: 2
- Human input requested: 0

## Restarts

- Last seen 2026-12-22T20:10:00.000Z, resumed 2026-12-22T20:12:30.000Z, gap 2m 30s, item \`sonar-1\`, step \`code\`
- Last seen 2026-12-22T20:30:00.000Z, resumed 2026-12-22T20:31:00.000Z, gap 1m 00s, item \`none\`, step \`none\`

## Merged
`),
    report,
  );
});

test("a run that was never restarted has no restarts section", () => {
  const entries = ENTRIES.filter((entry) => entry.event !== "run.resumed");
  const facts = collectFacts({ ...INPUT, entries });
  const report = renderReport(facts);

  assert.deepEqual(facts.restartTimeline, []);
  assert.match(report, /\n- Restarts survived: 0\n- Human input requested: 0\n\n## Merged\n/);
  assert.doesNotMatch(report, /## Restarts/);
});

test("the report has a table of the step durations, with the slow steps marked", () => {
  const step = (minutes: number, event: RunEvent, name: string): RunLogEntry => ({
    ...itemEvent(minutes, event, "sonar-1"),
    detail: { step: name },
  });
  const run = (start: number, minutes: number, name: string): RunLogEntry[] => [
    step(start, "step.started", name),
    step(start + minutes, "step.finished", name),
  ];
  const entries = [
    logged(0, "run.started"),
    ...run(1, 2, "plan"),
    ...run(3, 1, "verify"),
    ...run(4, 1, "verify"),
    // More than three times the median of one minute.
    ...run(5, 3.5, "verify"),
    step(10, "step.started", "gate"),
    logged(12, "heartbeat"),
    // Killed in the middle of the gate, started again half an hour later: not time of the step.
    logged(42, "run.resumed"),
    step(45, "step.finished", "gate"),
    // Started and never finished: no row.
    step(46, "step.started", "merge"),
  ];
  const facts = collectFacts({ ...INPUT, entries });
  const report = renderReport(facts);

  assert.deepEqual(facts.stepDurations, [
    { step: "plan", runs: 1, medianMs: 2 * MINUTE, p95Ms: 2 * MINUTE, slow: false },
    { step: "verify", runs: 3, medianMs: MINUTE, p95Ms: 3.5 * MINUTE, slow: true },
    { step: "gate", runs: 1, medianMs: 5 * MINUTE, p95Ms: 5 * MINUTE, slow: false },
  ]);
  assert.ok(
    report.includes(`| Coverage | n/a | 83% |

## Step durations

| Step | Runs | Median | p95 | Slow |
| --- | --- | --- | --- | --- |
| plan | 1 | 2m 00s | 2m 00s |  |
| verify | 3 | 1m 00s | 3m 30s | slow |
| gate | 1 | 5m 00s | 5m 00s |  |

## What the crew would do next
`),
    report,
  );
  // The table is a fact like the others: the Reporter agent is given it to read.
  assert.ok(renderFacts(facts).endsWith("| gate | 1 | 5m 00s | 5m 00s |  |"));
});

test("a shift without a finished step says so in place of the table", () => {
  const entries = [logged(0, "run.started"), itemEvent(1, "item.started", "sonar-1")];
  const facts = collectFacts({ ...INPUT, entries });

  assert.deepEqual(facts.stepDurations, []);
  assert.ok(renderFacts(facts).endsWith("\n\n## Step durations\n\nNo step finished."));
});

test("each item states what Tirion used for it, and the headline their sum", () => {
  const usage = (text: string) => text.match(/- Tirion usage: [^\n]+/g);
  const { usageOf: _reader, ...unread } = INPUT;
  const none = "- Tirion usage: 0 runs, 0 input tokens, 0 output tokens";

  assert.deepEqual(usage(renderFacts(collectFacts(INPUT))), [
    "- Tirion usage: 3 runs, 2050 input tokens, 405 output tokens (1 result file unreadable)",
    "- Tirion usage: 2 runs, 2000 input tokens, 400 output tokens",
    "- Tirion usage: 1 run, 50 input tokens, 5 output tokens (1 result file unreadable)",
    none,
  ]);
  // No item has a result file: the report states the zeros, for each item and for the shift.
  assert.deepEqual(usage(renderFacts(collectFacts(unread))), [none, none, none, none]);
  assert.deepEqual(collectFacts(unread).usageTotal, NO_USAGE);
  // Facts that hold no usage of an item state that it used nothing.
  assert.deepEqual(usage(renderFacts({ ...collectFacts(INPUT), usage: new Map() }))?.slice(1), [
    none,
    none,
    none,
  ]);
});

test("a night with nothing to show says so, from the backlog alone", () => {
  const facts = collectFacts({ run: RUN, entries: [], ledger: [], pending: [], now: END });
  const report = renderReport(facts);

  assert.match(report, /\n- Time on items: 0s\n/);
  assert.match(report, /\n- Tirion usage: 0 runs, 0 input tokens, 0 output tokens\n/);
  assert.match(report, /## Merged\n\nNothing was merged\.\n/);
  assert.match(report, /## Needs a human\n\nNothing was left for a human\.\n/);
  assert.match(report, /## Failed\n\nNothing failed\.\n/);
  assert.match(report, /\| Open SonarQube issues \| n\/a \| n\/a \|/);
  assert.match(report, /\| Coverage \| n\/a \| n\/a \|/);
  assert.match(report, /next\n\nThe backlog is empty: nothing waits for the next shift\.\n$/);
  assert.doesNotMatch(report, /reported [^\n]+\n\n\n/);
  // An empty part of the Reporter's answer falls back the same way.
  assert.equal(renderReport(facts, { summary: " ", next: "" }), report);
  assert.match(
    nextFromBacklog({ ...facts, pending: pending(1), pendingTotal: 1 }),
    /^1 backlog item waits /,
  );
});

/** The section of the Markdown report the items of an outcome are listed in. */
const SECTION_OF: Record<LedgerOutcome, string> = {
  merged: "Merged",
  "needs-human": "Needs a human",
  failed: "Failed",
};

/** What the Markdown headline states after each of its labels. */
function markdownHeadline(report: string): Record<string, string> {
  const body = report.split("## Headline\n\n")[1]?.split("\n\n")[0] ?? "";
  return Object.fromEntries(
    [...body.matchAll(/^- ([^:]+): (.*)$/gm)].map((match) => [match[1], match[2]]),
  );
}

/** The items of a Markdown report in its order: the section, the heading and the lines of each. */
function markdownItems(report: string): { section: string; title: string; body: string }[] {
  const items: { section: string; title: string; body: string }[] = [];
  let section = "";
  for (const text of report.split("\n")) {
    const last = items.at(-1);
    if (text.startsWith("## ")) section = text.slice(3);
    else if (text.startsWith("### ")) items.push({ section, title: text.slice(4), body: "" });
    else if (last?.section === section) last.body += `${text}\n`;
  }
  return items;
}

/** The line of the Markdown item that states the value; no such line at all for a null. */
function assertStated(body: string, label: string, value: string | null): void {
  const stated = body.match(new RegExp(`^- ${label}: (.*)$`, "m"))?.[1] ?? null;
  assert.equal(stated, value, label);
}

/** Every number of the JSON headline is the one the Markdown headline states. */
function assertHeadlinesAgree(report: string, headline: ReportJson["headline"]): void {
  const stated = markdownHeadline(report);
  const usage =
    /^(\d+) runs?, (\d+) input tokens, (\d+) output tokens(?: \((\d+) result files? unreadable\))?$/;
  assert.deepEqual(headline, {
    merged: Number(stated.Merged),
    failed: Number(stated.Failed),
    leftForAHuman: Number(stated["Left for a human"]),
    hoursWorked: Number(stated["Hours worked"]),
    timeOnItemsMs: headline.timeOnItemsMs,
    tirionUsageRuns: Number(usage.exec(stated["Tirion usage"] ?? "")?.[1]),
    tirionUsageInputTokens: Number(usage.exec(stated["Tirion usage"] ?? "")?.[2]),
    tirionUsageOutputTokens: Number(usage.exec(stated["Tirion usage"] ?? "")?.[3]),
    tirionUsageResultFilesUnreadable: Number(usage.exec(stated["Tirion usage"] ?? "")?.[4] ?? 0),
    restartsSurvived: Number(stated["Restarts survived"]),
    humanInputRequested: Number(stated["Human input requested"]),
  });
  assert.equal(stated["Time on items"], formatDuration(headline.timeOnItemsMs));
  // The Markdown headline states nothing the JSON leaves out: one label for the usage's four keys.
  assert.equal(Object.keys(stated).length, Object.keys(headline).length - 3);
}

/** The Markdown and the JSON of the same facts state the same headline and the same items. */
function assertAgreement(facts: ReportFacts): ReportJson {
  const report = renderReport(facts);
  const json: ReportJson = JSON.parse(renderReportJson(facts));
  const items = markdownItems(report);

  assertHeadlinesAgree(report, json.headline);
  assert.deepEqual(
    json.items.map((item) => [SECTION_OF[item.outcome], item.title]),
    items.map((item) => [item.section, item.title]),
  );
  for (const [index, item] of json.items.entries()) {
    const body = items[index]?.body ?? "";
    assert.ok(body.includes(`- Item: \`${item.id}\``), item.id);
    assertStated(body, "Pull request", item.pr);
    assertStated(body, "Reason", item.reason);
    const took = item.durationMs === null ? null : formatDuration(item.durationMs);
    assertStated(body, "Time taken", took);
  }
  return json;
}

test("the JSON report states the headline and each item in a fixed shape, with null for what is missing", () => {
  const text = renderReportJson(collectFacts(INPUT));
  const json = JSON.parse(text);

  assert.deepEqual(json, {
    schemaVersion: 1,
    date: "2026-12-23",
    headline: {
      merged: 1,
      failed: 1,
      leftForAHuman: 1,
      hoursWorked: 3,
      timeOnItemsMs: 67.125 * MINUTE,
      tirionUsageRuns: 3,
      tirionUsageInputTokens: 2050,
      tirionUsageOutputTokens: 405,
      tirionUsageResultFilesUnreadable: 1,
      restartsSurvived: 1,
      humanInputRequested: 0,
    },
    items: [
      {
        id: "sonar-1",
        title: "Remove the unused variable",
        outcome: "merged",
        pr: "https://github.com/acme/app/pull/7",
        durationMs: 28 * MINUTE,
        reason: null,
      },
      {
        id: "todo-9",
        title: "Handle the empty list",
        outcome: "needs-human",
        pr: "https://github.com/acme/app/pull/8",
        durationMs: 30 * MINUTE,
        reason: "Not green after 3 revise rounds: npm run check failed",
      },
      {
        id: "dep-1",
        title: "dep-1",
        outcome: "failed",
        pr: null,
        durationMs: 9.125 * MINUTE,
        reason: "The gate step failed",
      },
    ],
  });
  assert.equal(REPORT_SCHEMA_VERSION, 1);
  // The keys come in the documented order, whatever a reader makes of that.
  assert.deepEqual(Object.keys(json), ["schemaVersion", "date", "headline", "items"]);
  assert.deepEqual(Object.keys(json.items[2] ?? {}), [
    "id",
    "title",
    "outcome",
    "pr",
    "durationMs",
    "reason",
  ]);
  assert.match(
    text,
    /^\{\n {2}"schemaVersion": 1,\n {2}"date": "2026-12-23",\n {2}"headline": \{\n {4}"merged": 1,\n/,
  );
});

test("the Markdown and the JSON of a report agree on the headline and on every item", () => {
  const facts = collectFacts(INPUT);

  const json = assertAgreement(facts);

  assert.deepEqual(json.headline, headlineNumbers(facts));
  assert.deepEqual(
    json.items.map((item) => item.id),
    ["sonar-1", "todo-9", "dep-1"],
  );
});

test("the JSON states only what the Markdown states of an item", () => {
  // A reason on a merged item, a blank pull request, a text over two lines, and no finish in the log.
  const odd = [
    entry(10, { item: "sonar-1", outcome: "merged", reason: "Not shown", pr: " " }),
    entry(20, { item: "lost-1", outcome: "failed", title: "Fix\n the  build", reason: "a\n b" }),
  ];
  const facts = collectFacts({ ...INPUT, ledger: odd });

  assert.deepEqual(assertAgreement(facts).items, [
    {
      id: "sonar-1",
      title: "sonar-1",
      outcome: "merged",
      pr: null,
      durationMs: 28 * MINUTE,
      reason: null,
    },
    {
      id: "lost-1",
      title: "Fix the build",
      outcome: "failed",
      pr: null,
      durationMs: null,
      reason: "a b",
    },
  ]);
});

test("the JSON of a night with nothing to show has zeros and no items, and agrees all the same", () => {
  const facts = collectFacts({ run: RUN, entries: [], ledger: [], pending: [], now: END });

  const json = assertAgreement(facts);

  assert.deepEqual(json.items, []);
  assert.deepEqual(new Set(Object.values(json.headline)), new Set([0]));
  assert.deepEqual(reportJson(facts), json);
});

test("the same facts give the same JSON, ending in a newline", () => {
  const text = renderReportJson(collectFacts(INPUT));

  assert.equal(renderReportJson(collectFacts(INPUT)), text);
  // The time of the report is no part of it: a report written again later is the same file.
  assert.equal(
    renderReportJson(collectFacts({ ...INPUT, now: new Date(T0 + 900 * MINUTE) })),
    text,
  );
  assert.ok(text.endsWith("}\n"));
  assert.ok(!text.endsWith("\n\n"));
});

test("a long text is cut in its quote", () => {
  const long = { ...MERGED, summary: "y".repeat(1300) };
  const text = renderFacts(collectFacts({ ...INPUT, ledger: [long] }));

  assert.match(text, / {2}> y{1200}…\n/);
});

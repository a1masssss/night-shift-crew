import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RUN_EVENTS, RunLog, type RunLogFields, startHeartbeat } from "../src/runlog.ts";
import { checkRunLogLine, RUN_LOG_SCHEMA, verifyRunLog } from "../src/runlog-schema.ts";
import { fakeClock, manualTimers, tempDir } from "./helpers.ts";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

const ITEM = "todo-1";
const PR_URL = "https://github.com/acme/app/pull/7";
const SHA = "abc1234def5678";
const SUPERVISOR = { role: "supervisor" } as const;
const CODER = { item: ITEM, role: "coder" } as const;
const GATEKEEPER = { item: ITEM, role: "gatekeeper" } as const;

/** The fields of one line of each event, with every field its emitter can write. */
const SAMPLES: Readonly<Record<string, RunLogFields>> = {
  "run.started": { ...SUPERVISOR, detail: { endAt: "2026-12-23T07:00:00.000Z" } },
  "run.resumed": { ...SUPERVISOR, detail: { endAt: "2026-12-23T07:00:00.000Z" } },
  heartbeat: { ...SUPERVISOR, detail: { item: ITEM, step: "code", beat: 3 } },
  "item.started": {
    ...SUPERVISOR,
    item: ITEM,
    detail: { source: "todo", title: "Handle the empty list", resumed: false },
  },
  "step.started": { ...CODER, detail: { step: "code" } },
  "step.finished": { ...CODER, detail: { step: "code", status: "succeeded", durationMs: 840 } },
  "tirion.started": { ...CODER, detail: { label: "round-0", attempt: 1, resumed: false } },
  "tirion.finished": {
    ...CODER,
    detail: { label: "round-0", attempt: 1, status: "succeeded", exitCode: 0, session: "s-1" },
  },
  "pr.opened": { ...GATEKEEPER, detail: { number: 7, url: PR_URL } },
  "gate.passed": {
    ...GATEKEEPER,
    detail: {
      pr: 7,
      summary: "The quality gate passed",
      sha: SHA,
      checks: [{ name: "check", state: "passed", sha: SHA }],
    },
  },
  "gate.failed": {
    ...GATEKEEPER,
    detail: {
      pr: 7,
      summary: "Coverage on new code is 61%",
      sha: SHA,
      checks: [{ name: "lint", state: "failed" }],
    },
  },
  "pr.merged": { ...GATEKEEPER, detail: { number: 7, url: PR_URL } },
  "item.finished": {
    ...SUPERVISOR,
    item: ITEM,
    detail: { outcome: "failed", pr: PR_URL, error: "The workflow run threw" },
  },
  "human.input.requested": {},
  "run.finished": { ...SUPERVISOR, detail: { items: 4, reportError: "SonarQube answered 503" } },
  "backlog.scanned": {
    role: "scout",
    detail: {
      items: 4,
      pending: 2,
      skipped: [{ id: "github-issue-73", reason: "Waits for a decision" }],
      failures: [{ source: "sonar", error: "401" }],
    },
  },
  "log.publish.failed": { ...SUPERVISOR, detail: { error: "The push was rejected" } },
  "worktree.cleanup.failed": { ...SUPERVISOR, item: ITEM, detail: { error: "Not a worktree" } },
  "run.paused": SUPERVISOR,
  "run.unpaused": SUPERVISOR,
  "lock.recovered": { ...SUPERVISOR, detail: { pid: 4242, startedAt: "2026-12-22T19:00:00.000Z" } },
  "budget.exhausted": { ...SUPERVISOR, detail: { runs: 200, limit: 200 } },
  "run.winding_down": { ...SUPERVISOR, detail: { lastStartMinutes: 20 } },
  "source.limit_reached": {
    ...SUPERVISOR,
    detail: { source: "github-issues", limit: 3, taken: 3 },
  },
  "quality.measured": { role: "reporter", detail: { at: "start", issues: 12, coverage: 91.4 } },
  "report.written": {
    role: "reporter",
    detail: { date: "2026-12-23", merged: 2, failed: 1, needsHuman: 1, narrated: true },
  },
  "pr.summary.failed": { ...GATEKEEPER, detail: { pr: 7, error: "GitHub answered 503" } },
  "notify.failed": { ...SUPERVISOR, detail: { kind: "end", error: "the webhook answered 500" } },
  "check.flaky": {
    ...SUPERVISOR,
    item: ITEM,
    detail: { check: "lint", source: "github", sha: SHA },
  },
};

/** One line of a run log, as text. */
function line(event: unknown, fields: object = {}): string {
  return JSON.stringify({ ts: "2026-12-22T20:00:00.000Z", run: "night-1", event, ...fields });
}

/** The sample line of an event with some of its fields replaced. */
function sample(event: string, fields: object = {}): string {
  return line(event, { ...SAMPLES[event], ...fields });
}

test("the schema has an entry for every event of the run log, and a line of each is valid", () => {
  assert.deepEqual(Object.keys(RUN_LOG_SCHEMA).sort(), [...RUN_EVENTS].sort());
  for (const event of Object.keys(RUN_LOG_SCHEMA)) {
    assert.ok(SAMPLES[event], `no sample line for ${event}`);
    assert.equal(checkRunLogLine(sample(event)), undefined, event);
  }
});

test("what the writer appends to a log is valid, line by line", (t) => {
  const log = new RunLog({ dir: tempDir(t), runId: "night-1", now: fakeClock() });
  const { timers, tick } = manualTimers();
  const stop = startHeartbeat(log, { timers });

  for (const event of RUN_EVENTS) log.append(event, SAMPLES[event]);
  tick();
  stop();

  assert.deepEqual(verifyRunLog(readFileSync(log.path, "utf8")), {
    lines: RUN_EVENTS.length + 1,
    bad: [],
  });
});

test("a field an event may leave out is not asked for", () => {
  const lines = [
    line("heartbeat", { ...SUPERVISOR, detail: { beat: 1 } }),
    sample("tirion.finished", {
      detail: { label: "round-1", attempt: 2, status: "failed", exitCode: 75 },
    }),
    sample("item.finished", { detail: { outcome: "merged" } }),
    // A line of a log written before a step had a duration.
    sample("step.finished", { detail: { step: "code", status: "succeeded" } }),
    // The plan step: the start of its brief, and why the brief's file is missing when it is.
    sample("step.finished", {
      role: "planner",
      detail: { step: "plan", status: "succeeded", durationMs: 9, brief: "# Brief" },
    }),
    sample("step.finished", {
      role: "planner",
      detail: { step: "plan", status: "succeeded", brief: "", briefError: "Error: ENOSPC" },
    }),
    // The verify step: what the local checks said, with their commit only for a clean worktree.
    sample("step.finished", {
      role: "gatekeeper",
      detail: { step: "verify", status: "succeeded", durationMs: 9, passed: true, sha: SHA },
    }),
    sample("step.finished", {
      role: "gatekeeper",
      detail: { step: "verify", status: "succeeded", durationMs: 9, passed: false },
    }),
    // A verdict of the gate in a log written before it named its commit and its checks.
    sample("gate.passed", { detail: { pr: 7, summary: "The quality gate passed" } }),
    sample("gate.failed", { detail: { pr: 7, summary: "Coverage on new code is 61%" } }),
    line("run.finished", { ...SUPERVISOR, detail: { items: 0 } }),
    line("backlog.scanned", { role: "scout", detail: { items: 0, pending: 0 } }),
    line("worktree.cleanup.failed", { ...SUPERVISOR, detail: { error: "Not a worktree" } }),
    line("quality.measured", { role: "reporter", detail: { at: "end" } }),
    line("human.input.requested", { ...CODER, detail: { question: "Which branch?" } }),
  ];

  for (const each of lines) assert.equal(checkRunLogLine(each), undefined, each);
});

test("a field the schema does not name is allowed, on the line and in its detail", () => {
  const extra = sample("step.started", { host: "crew-1", detail: { step: "code", attempt: 2 } });

  assert.equal(checkRunLogLine(extra), undefined);
});

/** A bad line, and the reason that names what is wrong with it. */
const BAD_LINES: readonly (readonly [string, string])[] = [
  ["not json", "not valid JSON"],
  ['{"ts":"2026-12-22T20:10', "not valid JSON"],
  ["", "blank line"],
  ["  \t", "blank line"],
  ["[1]", "not a JSON object"],
  ['"run.started"', "not a JSON object"],
  ["null", "not a JSON object"],
  ["7", "not a JSON object"],
  ['{"ts":"2026-12-22T20:00:00.000Z","run":"night-1"}', "event is missing"],
  [line(7), "event is not a string"],
  [line("item.paused"), 'unknown event "item.paused"'],
  // A name every object has is not an event.
  [line("constructor"), 'unknown event "constructor"'],
  [sample("run.started", { ts: undefined }), "ts is missing"],
  [sample("run.started", { run: undefined }), "run is missing"],
  [sample("item.started", { item: undefined }), "item is missing"],
  [sample("step.started", { role: undefined }), "role is missing"],
  [sample("heartbeat", { detail: undefined }), "detail is missing"],
  [sample("run.started", { ts: 1798056000000 }), "ts is not a string"],
  [sample("run.started", { run: null }), "run is not a string"],
  [sample("pr.opened", { item: 7 }), "item is not a string"],
  [
    sample("step.started", { role: "janitor" }),
    "role is not one of supervisor, scout, planner, coder, gatekeeper, reporter",
  ],
  [sample("run.finished", { detail: [4] }), "detail is not an object"],
  [sample("run.finished", { detail: "4 items" }), "detail is not an object"],
  // A field an event may leave out has its type all the same.
  [line("worktree.cleanup.failed", { ...SUPERVISOR, item: 7 }), "item is not a string"],
  [line("human.input.requested", { detail: null }), "detail is not an object"],
  [sample("step.finished", { detail: { step: "code" } }), "detail.status is missing"],
  [
    sample("step.finished", { detail: { step: "code", status: "succeeded", durationMs: "14m" } }),
    "detail.durationMs is not a number",
  ],
  [
    sample("step.finished", { detail: { step: "plan", status: "succeeded", brief: 500 } }),
    "detail.brief is not a string",
  ],
  [
    sample("step.finished", { detail: { step: "plan", status: "succeeded", briefError: {} } }),
    "detail.briefError is not a string",
  ],
  [sample("gate.failed", { detail: { pr: "7", summary: "" } }), "detail.pr is not a number"],
  [sample("run.started", { detail: { endAt: 7 } }), "detail.endAt is not a string"],
  [
    sample("tirion.started", { detail: { label: "round-0", attempt: 1, resumed: "no" } }),
    "detail.resumed is not a boolean",
  ],
  [
    sample("backlog.scanned", { detail: { items: 1, pending: 1, failures: {} } }),
    "detail.failures is not an array",
  ],
  [
    sample("backlog.scanned", { detail: { items: 1, pending: 0, skipped: "todo-1" } }),
    "detail.skipped is not an array",
  ],
  [sample("item.finished", { detail: { outcome: "merged", pr: 7 } }), "detail.pr is not a string"],
  [sample("pr.summary.failed", { detail: { pr: 7 } }), "detail.error is missing"],
  [sample("notify.failed", { detail: { error: "timeout" } }), "detail.kind is missing"],
  [sample("budget.exhausted", { detail: { runs: 200 } }), "detail.limit is missing"],
  [
    sample("budget.exhausted", { detail: { runs: "200", limit: 200 } }),
    "detail.runs is not a number",
  ],
  [sample("run.winding_down", { detail: {} }), "detail.lastStartMinutes is missing"],
  [
    sample("run.winding_down", { detail: { lastStartMinutes: "20" } }),
    "detail.lastStartMinutes is not a number",
  ],
  [sample("run.winding_down", { role: undefined }), "role is missing"],
  [sample("source.limit_reached", { detail: { limit: 3, taken: 3 } }), "detail.source is missing"],
  [
    sample("source.limit_reached", { detail: { source: "todo", limit: "3", taken: 3 } }),
    "detail.limit is not a number",
  ],
  [
    sample("source.limit_reached", { detail: { source: "todo", limit: 3 } }),
    "detail.taken is missing",
  ],
  [sample("source.limit_reached", { detail: undefined }), "detail is missing"],
];

test("a bad line is rejected with a reason that names what is wrong", () => {
  for (const [bad, reason] of BAD_LINES) assert.equal(checkRunLogLine(bad), reason, bad);
});

/**
 * A call of what writes a run log event, up to the end of its first argument, the name of the
 * event: `RunLog.append`, a `StepLog` (`log`), or the `onEvent` of the Tirion worker.
 */
const EMIT_CALL = /\b(?:log\.append|super\.append|log|onEvent)(?:\?\.)?\(\s*([^,)]*)/g;
const STRING_LITERAL = /"([^"]+)"/g;

/**
 * The calls that pass a name that is not a literal, as `<file>: <argument>`, each with the names
 * it adds to the ones the scan finds. A call the scan meets that is not listed here fails the test.
 */
const INDIRECT_EMITS: Readonly<Record<string, readonly string[]>> = {
  // `runShift`: the `StepLog` of the crew, which forwards the names its callers pass.
  "cli.ts: event": [],
  // `tirionCoder`: forwards the two literals of `TirionWorker.#attempt` in src/tirion.ts.
  "crew.ts: event": [],
  // `Reporter.#measure`: the constant of src/report.ts.
  "reporter.ts: QUALITY_EVENT": ["quality.measured"],
  // `ActivityRunLog.append`: hands its own argument on to `RunLog.append`.
  "supervisor.ts: event": [],
  // `Supervisor.#hold`: forwards the two literals of `holdWhilePaused` in src/pause.ts.
  "supervisor.ts: pauseEvent": [],
  // `openSession`: the workflow event given to `stepLogger`, whose two names are literals.
  "workflow.ts: event": [],
};

/** The event names the emit calls under `src/` pass as literals, and the calls that pass none. */
function scanEmits(): { names: Set<string>; indirect: string[] } {
  const names = new Set<string>();
  const indirect: string[] = [];
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" });
  for (const file of files.filter((name) => name.endsWith(".ts")).sort()) {
    for (const [, argument = ""] of readFileSync(join(SRC, file), "utf8").matchAll(EMIT_CALL)) {
      const literals = [...argument.matchAll(STRING_LITERAL)].map(([, name]) => String(name));
      if (literals.length === 0) indirect.push(`${file}: ${argument.trim()}`);
      for (const name of literals) names.add(name);
    }
  }
  return { names, indirect };
}

test("every event emitted anywhere in src/ is in the schema", () => {
  const { names, indirect } = scanEmits();
  const emitted = [...names, ...Object.values(INDIRECT_EMITS).flat()];

  assert.ok(names.size > 0, "the scan found no emit call");
  assert.deepEqual(indirect, Object.keys(INDIRECT_EMITS));
  for (const event of emitted) {
    assert.ok(Object.hasOwn(RUN_LOG_SCHEMA, event), `${event} is emitted but not in the schema`);
  }
  // The scan sees the whole crew: the one event nothing emits is the one the schema says so of.
  assert.deepEqual(
    RUN_EVENTS.filter((event) => !emitted.includes(event)),
    ["human.input.requested"],
  );
});

test("a log of valid lines has no bad line, with or without the newline that ends it", () => {
  const text = [sample("run.started"), sample("heartbeat"), sample("run.finished")].join("\n");

  assert.deepEqual(verifyRunLog(text), { lines: 3, bad: [] });
  assert.deepEqual(verifyRunLog(`${text}\n`), { lines: 3, bad: [] });
  assert.deepEqual(verifyRunLog(""), { lines: 0, bad: [] });
});

test("the bad lines of a log come with their numbers, counted from 1, and their reasons", () => {
  const text = [
    sample("run.started"),
    "not json",
    sample("heartbeat"),
    line("item.paused"),
    sample("step.started", { detail: {} }),
  ].join("\n");

  assert.deepEqual(verifyRunLog(`${text}\n`), {
    lines: 5,
    bad: [
      { lineNumber: 2, reason: "not valid JSON" },
      { lineNumber: 4, reason: 'unknown event "item.paused"' },
      { lineNumber: 5, reason: "detail.step is missing" },
    ],
  });
});

test("a blank line is a bad line, but for the one newline that ends the log", () => {
  const started = sample("run.started");
  const beat = sample("heartbeat");

  assert.deepEqual(verifyRunLog(`${started}\n\n${beat}\n`), {
    lines: 3,
    bad: [{ lineNumber: 2, reason: "blank line" }],
  });
  // Only one newline ends a log: a second one is a blank line after it.
  assert.deepEqual(verifyRunLog(`${started}\n${beat}\n\n`), {
    lines: 3,
    bad: [{ lineNumber: 3, reason: "blank line" }],
  });
  assert.deepEqual(verifyRunLog("\n"), {
    lines: 1,
    bad: [{ lineNumber: 1, reason: "blank line" }],
  });
});

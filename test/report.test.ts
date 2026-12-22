import assert from "node:assert/strict";
import { test } from "node:test";
import type { BacklogItem } from "../src/item.ts";
import type { LedgerEntry } from "../src/ledger.ts";
import {
  collectFacts,
  isReading,
  nextFromBacklog,
  PENDING_LISTED,
  pendingList,
  QUALITY_EVENT,
  qualityDetail,
  qualityOf,
  type ReportInput,
  renderFacts,
  renderReport,
  reportDate,
  workedMs,
} from "../src/report.ts";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";
import type { RunState } from "../src/runstate.ts";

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
  logged(60, "heartbeat"),
  // Killed after an hour, started again twenty minutes later.
  logged(80, "run.resumed"),
  logged(200, "heartbeat"),
];

const INPUT: ReportInput = {
  run: RUN,
  entries: ENTRIES,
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
    restarts: 1,
    humanInputs: 0,
    merged: [MERGED],
    failed: [CRASHED],
    needsHuman: [STUCK],
    quality: { start: { issues: 12, coverage: 81.44 }, end: { issues: 9, coverage: 83 } },
    pending: pending(2),
    pendingTotal: 2,
  });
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
- Restarts survived: 1
- Human input requested: 0

## Merged

### Remove the unused variable

- Pull request: https://github.com/acme/app/pull/7
- Item: \`sonar-1\` (sonar), 1 revise round
- SonarQube gate: SonarQube quality gate passed, 2 GitHub checks passed
- What changed:

  > Removed \`unused\`.
  >
  > Added a test.

## Needs a human

### Handle the empty list

- Item: \`todo-9\` (todo), 3 revise rounds
- Pull request: https://github.com/acme/app/pull/8
- Reason: Not green after 3 revise rounds: npm run check failed
- Last error:

  > 1 test failed

## Failed

### dep-1

- Item: \`dep-1\`
- Reason: The gate step failed

## Quality trend

| | Start of shift | End of shift |
| --- | --- | --- |
| Open SonarQube issues | 12 | 9 |
| Coverage | 81.4% | 83% |

## What the crew would do next

Start with \`todo-1\`.
`,
  );
});

test("a night with nothing to show says so, from the backlog alone", () => {
  const facts = collectFacts({ run: RUN, entries: [], ledger: [], pending: [], now: END });
  const report = renderReport(facts);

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

test("a long text is cut in its quote", () => {
  const long = { ...MERGED, summary: "y".repeat(1300) };
  const text = renderFacts(collectFacts({ ...INPUT, ledger: [long] }));

  assert.match(text, / {2}> y{1200}…\n/);
});

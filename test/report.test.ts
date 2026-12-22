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

test("a long text is cut in its quote", () => {
  const long = { ...MERGED, summary: "y".repeat(1300) };
  const text = renderFacts(collectFacts({ ...INPUT, ledger: [long] }));

  assert.match(text, / {2}> y{1200}…\n/);
});

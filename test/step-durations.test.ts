import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";
import {
  SLOW_FACTOR,
  SLOW_MARK,
  type StepStats,
  stepRow,
  stepSamples,
  stepStats,
  stepTable,
  summarize,
  TAIL_PERCENTILE,
} from "../src/step-durations.ts";

const T0 = Date.parse("2026-12-22T20:00:00.000Z");
const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** A run log entry `minutes` after the start of the run. */
function logged(minutes: number, event: RunEvent): RunLogEntry {
  return { ts: new Date(T0 + minutes * MINUTE).toISOString(), run: "night-1", event };
}

function started(minutes: number, item: string, step: string): RunLogEntry {
  return { ...logged(minutes, "step.started"), item, detail: { step } };
}

function finished(minutes: number, item: string, step: string, status = "completed"): RunLogEntry {
  return { ...logged(minutes, "step.finished"), item, detail: { step, status } };
}

/** The numbers from 1 to `count`, as durations in seconds. */
function seconds(count: number): number[] {
  return Array.from({ length: count }, (_, index) => (index + 1) * SECOND);
}

function samples(entries: readonly RunLogEntry[]): [string, number[]][] {
  return [...stepSamples(entries)];
}

test("the limits of the table are the 95th percentile and three times the median", () => {
  assert.equal(TAIL_PERCENTILE, 95);
  assert.equal(SLOW_FACTOR, 3);
  assert.equal(SLOW_MARK, "slow");
});

test("a step takes the time from its start to its finish, grouped by its name over every item", () => {
  const entries = [
    logged(0, "run.started"),
    { ...logged(1, "item.started"), item: "a" },
    started(1, "a", "plan"),
    finished(3, "a", "plan"),
    started(3, "a", "code"),
    logged(5, "heartbeat"),
    finished(13.5, "a", "code"),
    { ...logged(14, "item.finished"), item: "a" },
    started(20, "b", "plan"),
    finished(24, "b", "plan"),
  ];

  assert.deepEqual(samples(entries), [
    ["plan", [2 * MINUTE, 4 * MINUTE]],
    ["code", [10.5 * MINUTE]],
  ]);
  assert.deepEqual(stepStats(entries), [
    { step: "plan", runs: 2, medianMs: 3 * MINUTE, p95Ms: 4 * MINUTE, slow: false },
    { step: "code", runs: 1, medianMs: 10.5 * MINUTE, p95Ms: 10.5 * MINUTE, slow: false },
  ]);
});

test("the steps are in the order their names first appear in the log", () => {
  const entries = [
    started(0, "a", "verify"),
    started(1, "b", "plan"),
    finished(2, "b", "plan"),
    finished(5, "a", "verify"),
  ];

  assert.deepEqual(
    stepStats(entries).map(({ step }) => step),
    ["verify", "plan"],
  );
});

test("step names are grouped by the exact string the log has", () => {
  const entries = [
    started(0, "a", "code"),
    finished(1, "a", "code"),
    started(1, "a", "Code"),
    finished(3, "a", "Code"),
    started(3, "a", "code "),
    finished(6, "a", "code "),
  ];

  assert.deepEqual(samples(entries), [
    ["code", [MINUTE]],
    ["Code", [2 * MINUTE]],
    ["code ", [3 * MINUTE]],
  ]);
});

test("the time between a kill and the restart in the middle of a step is left out", () => {
  const entries = [
    logged(0, "run.started"),
    started(1, "a", "code"),
    logged(10, "heartbeat"),
    // Killed after ten minutes: the log has no line for the kill, so the downtime runs from the
    // last line before the restart to the restart, half an hour later.
    logged(40, "run.resumed"),
    finished(45, "a", "code"),
  ];

  assert.deepEqual(samples(entries), [["code", [(9 + 5) * MINUTE]]]);
});

test("two restarts in the middle of a step leave out both gaps", () => {
  const entries = [
    started(2, "a", "gate"),
    logged(4, "heartbeat"),
    logged(24, "run.resumed"),
    logged(27, "heartbeat"),
    logged(60, "run.resumed"),
    finished(61, "a", "gate"),
  ];

  assert.deepEqual(samples(entries), [["gate", [(2 + 3 + 1) * MINUTE]]]);
});

test("a restart between two steps changes neither", () => {
  const entries = [
    started(1, "a", "plan"),
    finished(4, "a", "plan"),
    logged(30, "run.resumed"),
    started(31, "a", "code"),
    finished(38, "a", "code"),
  ];

  assert.deepEqual(samples(entries), [
    ["plan", [3 * MINUTE]],
    ["code", [7 * MINUTE]],
  ]);
});

test("a step a kill cut off and the restart started again is measured from its new start", () => {
  const entries = [
    started(1, "a", "code"),
    logged(10, "heartbeat"),
    logged(40, "run.resumed"),
    started(41, "a", "code"),
    finished(45, "a", "code"),
  ];

  assert.deepEqual(samples(entries), [["code", [4 * MINUTE]]]);
  assert.equal(stepStats(entries)[0]?.runs, 1);
});

test("a step that never finished is no run and has no row", () => {
  const entries = [
    started(0, "a", "plan"),
    finished(1, "a", "plan"),
    // Never finished: the next step of the item takes its place.
    started(1, "a", "code"),
    started(9, "a", "verify"),
    // The finish of a step that is not the one running measures nothing.
    finished(10, "a", "code"),
    finished(12, "a", "verify"),
    // Still running when the log ends.
    started(13, "a", "gate"),
  ];

  assert.deepEqual(samples(entries), [
    ["plan", [MINUTE]],
    ["code", []],
    ["verify", [3 * MINUTE]],
    ["gate", []],
  ]);
  assert.deepEqual(
    stepStats(entries).map(({ step, runs }) => [step, runs]),
    [
      ["plan", 1],
      ["verify", 1],
    ],
  );
});

test("a finish without a start, and a second finish of the same run, measure nothing", () => {
  const entries = [
    finished(1, "a", "plan"),
    started(2, "a", "code"),
    finished(3, "a", "code"),
    finished(8, "a", "code"),
  ];

  assert.deepEqual(samples(entries), [
    ["plan", []],
    ["code", [MINUTE]],
  ]);
});

test("the steps of two items in flight at once are told apart by their item", () => {
  const entries = [
    started(0, "a", "code"),
    started(1, "b", "code"),
    finished(4, "b", "code"),
    finished(10, "a", "code"),
  ];

  assert.deepEqual(samples(entries), [["code", [3 * MINUTE, 10 * MINUTE]]]);
});

test("a step that failed is a finished run like any other", () => {
  const entries = [started(0, "a", "verify"), finished(2, "a", "verify", "failed")];

  assert.deepEqual(samples(entries), [["verify", [2 * MINUTE]]]);
});

test("a line without an item, without a step name or without a readable time is left out", () => {
  const nameless = { ...logged(1, "step.started"), item: "a", detail: { step: 7 } };
  const itemless = { ...logged(1, "step.started"), detail: { step: "plan" } };
  const undated = { ...started(2, "a", "plan"), ts: "not a time" };
  const entries = [
    nameless,
    itemless,
    undated,
    { ...logged(3, "step.finished"), item: "a" },
    // Another event that names a step, as a heartbeat does, starts and finishes nothing.
    { ...logged(4, "heartbeat"), item: "a", detail: { step: "plan" } },
    finished(5, "a", "plan"),
  ];

  assert.deepEqual(samples(entries), [["plan", []]]);
  assert.deepEqual(stepStats(entries), []);
  assert.deepEqual(stepStats([]), []);
});

test("a finish the log dates before its start counts as no time", () => {
  assert.deepEqual(samples([started(5, "a", "plan"), finished(4, "a", "plan")]), [["plan", [0]]]);
});

test("the median is the middle duration, or the mean of the two middle ones", () => {
  assert.equal(summarize("s", [5000, 1000, 3000]).medianMs, 3000);
  assert.equal(summarize("s", [4000, 1000, 2000, 3000]).medianMs, 2500);
  assert.equal(summarize("s", [1000, 2000]).medianMs, 1500);
  assert.equal(summarize("s", [7000]).medianMs, 7000);
});

test("the p95 is the duration at the nearest rank, ceil(0.95 n) counted from 1", () => {
  // One run: the p95 is that run, and so is the median.
  assert.deepEqual(summarize("s", [7000]), {
    step: "s",
    runs: 1,
    medianMs: 7000,
    p95Ms: 7000,
    slow: false,
  });
  // Two runs: ceil(1.9) is the second.
  assert.equal(summarize("s", [9000, 1000]).p95Ms, 9000);
  // Nineteen runs: ceil(18.05) is the nineteenth.
  assert.equal(summarize("s", seconds(19)).p95Ms, 19 * SECOND);
  // Twenty runs: 0.95 times 20 is exactly 19, so the nineteenth and not the twentieth.
  assert.equal(summarize("s", seconds(20)).p95Ms, 19 * SECOND);
  // Twenty-one runs: ceil(19.95) is the twentieth.
  assert.equal(summarize("s", seconds(21)).p95Ms, 20 * SECOND);
  assert.equal(summarize("s", seconds(100)).p95Ms, 95 * SECOND);
  assert.equal(summarize("s", seconds(101)).p95Ms, 96 * SECOND);
  // The order the runs are given in changes nothing, and the list given is left as it was.
  const runs = seconds(40).reverse();
  assert.equal(summarize("s", runs).p95Ms, 38 * SECOND);
  assert.equal(runs[0], 40 * SECOND);
});

test("the durations are sorted as numbers", () => {
  assert.deepEqual(summarize("s", [10_000, 9000, 100_000]), {
    step: "s",
    runs: 3,
    medianMs: 10_000,
    p95Ms: 100_000,
    slow: true,
  });
});

test("a step is slow when its p95 is more than three times its median, and not at exactly three times", () => {
  assert.equal(summarize("s", [1000, 1000, 3000]).slow, false);
  assert.equal(summarize("s", [1000, 1000, 3001]).slow, true);
  assert.equal(summarize("s", [1000, 1000, 2999]).slow, false);
  // An even number of runs: the median is the mean of the two middle ones, 1500.
  assert.equal(summarize("s", [1000, 1000, 2000, 4500]).slow, false);
  assert.equal(summarize("s", [1000, 1000, 2000, 4501]).slow, true);
  // A median of no time at all: any p95 above it is more than three times it.
  assert.equal(summarize("s", [0, 0, 0]).slow, false);
  assert.equal(summarize("s", [0, 0, 1]).slow, true);
  assert.deepEqual(summarize("s", []), { step: "s", runs: 0, medianMs: 0, p95Ms: 0, slow: false });
});

test("the slow mark is decided on the milliseconds, not on the durations as the table shows them", () => {
  // Both show as 1s and 3s: one is at 3.9 times the median, the other at exactly 3 times.
  const slow = summarize("gate", [1000, 1000, 3900]);
  const even = summarize("gate", [1000, 1000, 3000]);

  assert.equal(stepRow(slow), "| gate | 3 | 1s | 3s | slow |");
  assert.equal(stepRow(even), "| gate | 3 | 1s | 3s |  |");
});

test("the table has one row per step, with the word slow in its last column or nothing", () => {
  const steps: StepStats[] = [
    { step: "plan", runs: 4, medianMs: 90 * SECOND, p95Ms: 2 * MINUTE, slow: false },
    { step: "code", runs: 12, medianMs: 10 * MINUTE, p95Ms: 65 * MINUTE, slow: true },
  ];

  assert.equal(
    stepTable(steps),
    [
      "| Step | Runs | Median | p95 | Slow |",
      "| --- | --- | --- | --- | --- |",
      "| plan | 4 | 1m 30s | 2m 00s |  |",
      "| code | 12 | 10m 00s | 1h 05m 00s | slow |",
    ].join("\n"),
  );
  assert.equal(stepTable([]), "");
});

test("a step name stays in its cell whatever it holds", () => {
  const row = stepRow(summarize("a|b\nc", [1000]));

  assert.equal(row, "| a\\|b c | 1 | 1s | 1s |  |");
});

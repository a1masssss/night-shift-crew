import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activeMinutes,
  durationsOf,
  formatDuration,
  itemDurations,
  totalDuration,
} from "../src/duration.ts";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";

const T0 = Date.parse("2026-12-22T20:00:00.000Z");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** A run log entry `minutes` after the start of the run. */
function logged(minutes: number, event: RunEvent, item?: string): RunLogEntry {
  const ts = new Date(T0 + minutes * MINUTE).toISOString();
  return { ts, run: "night-1", event, ...(item === undefined ? {} : { item }) };
}

function durations(entries: readonly RunLogEntry[]): [string, number][] {
  return [...itemDurations(entries)];
}

test("an item takes the time from its start to its finish", () => {
  const entries = [
    logged(0, "run.started"),
    logged(1, "item.started", "a"),
    logged(5, "heartbeat"),
    logged(13.5, "item.finished", "a"),
  ];

  assert.deepEqual(durations(entries), [["a", 12.5 * MINUTE]]);
});

test("the time between a kill and the restart in the middle of an item is left out", () => {
  const entries = [
    logged(0, "run.started"),
    logged(1, "item.started", "a"),
    logged(10, "heartbeat"),
    // Killed after ten minutes, started again half an hour later.
    logged(40, "run.resumed"),
    logged(41, "item.started", "a"),
    logged(45, "item.finished", "a"),
  ];

  assert.deepEqual(durations(entries), [["a", (9 + 5) * MINUTE]]);
});

test("two restarts in the middle of an item leave out both gaps", () => {
  const entries = [
    logged(0, "run.started"),
    logged(2, "item.started", "a"),
    logged(4, "heartbeat"),
    logged(24, "run.resumed"),
    logged(27, "heartbeat"),
    logged(60, "run.resumed"),
    logged(61, "item.finished", "a"),
  ];

  assert.deepEqual(durations(entries), [["a", (2 + 3 + 1) * MINUTE]]);
});

test("a restart between two items changes neither", () => {
  const entries = [
    logged(0, "run.started"),
    logged(1, "item.started", "a"),
    logged(4, "item.finished", "a"),
    logged(30, "run.resumed"),
    logged(31, "item.started", "b"),
    logged(38, "item.finished", "b"),
  ];

  assert.deepEqual(durations(entries), [
    ["a", 3 * MINUTE],
    ["b", 7 * MINUTE],
  ]);
});

test("a long gap without a restart is counted", () => {
  const entries = [logged(0, "item.started", "a"), logged(300, "item.finished", "a")];

  assert.deepEqual(durations(entries), [["a", 5 * HOUR]]);
});

test("an item without a finish has no duration", () => {
  const entries = [
    logged(0, "run.started"),
    logged(1, "item.started", "a"),
    logged(2, "item.finished", "a"),
    logged(3, "item.started", "b"),
    logged(9, "heartbeat"),
  ];

  assert.deepEqual(durations(entries), [["a", MINUTE]]);
});

test("a finish without a start, and an event without an item, count for nothing", () => {
  const entries = [
    logged(0, "run.started"),
    logged(1, "item.finished", "a"),
    logged(2, "item.started"),
    logged(3, "item.finished"),
  ];

  assert.deepEqual(durations(entries), []);
});

test("an item with two attempts takes the sum of both", () => {
  const entries = [
    logged(0, "run.started"),
    logged(1, "item.started", "a"),
    logged(3, "item.finished", "a"),
    logged(10, "item.started", "a"),
    logged(14, "item.finished", "a"),
  ];

  assert.deepEqual(durations(entries), [["a", (2 + 4) * MINUTE]]);
});

test("an empty log has no durations and a total of zero", () => {
  assert.deepEqual(durations([]), []);
  assert.equal(totalDuration(itemDurations([])), 0);
});

test("a line whose time cannot be read is left out, and a clock set back takes no time", () => {
  const unreadable: RunLogEntry = { ts: "last night", run: "night-1", event: "run.resumed" };
  const entries = [
    logged(0, "run.started"),
    logged(1, "item.started", "a"),
    unreadable,
    { ...unreadable, event: "item.finished", item: "a" } satisfies RunLogEntry,
    logged(6, "item.finished", "a"),
    logged(9, "item.started", "b"),
    // The restarted process reads an earlier time than the last line of the one before it.
    logged(7, "run.resumed"),
    logged(8, "item.finished", "b"),
  ];

  assert.deepEqual(durations(entries), [
    ["a", 5 * MINUTE],
    ["b", 0],
  ]);
});

/** The `step.finished` of a step of item `a` that took `took` minutes, logged at `minutes`. */
function finished(minutes: number, took: number, item = "a", step = "code"): RunLogEntry {
  const detail = { step, status: "succeeded", durationMs: took * MINUTE };
  return { ...logged(minutes, "step.finished", item), role: "coder", detail };
}

/** A `step.finished` of item `a` with `detail` as a damaged or an older line can hold it. */
function finishedWith(detail: unknown): RunLogEntry {
  return { ...logged(5, "step.finished", "a"), detail } as RunLogEntry;
}

test("an empty log has no active time", () => {
  assert.equal(activeMinutes([], "a"), 0);
});

test("the active time of an item is the sum of its finished steps, over every round", () => {
  const entries = [
    logged(0, "run.started"),
    logged(0, "item.started", "a"),
    finished(1, 1, "a", "plan"),
    finished(31, 30),
    finished(36, 4.5, "a", "verify"),
    finished(50, 12, "a", "gate"),
    finished(51, 0.5, "a", "revise"),
    finished(71, 20),
    logged(72, "item.finished", "a"),
  ];

  assert.equal(activeMinutes(entries, "a"), 68);
});

test("the steps of another item are not counted", () => {
  const entries = [finished(10, 10), finished(40, 30, "b"), finished(45, 5), finished(50, 5, "")];

  assert.equal(activeMinutes(entries, "a"), 15);
  assert.equal(activeMinutes(entries, "b"), 30);
  assert.equal(activeMinutes(entries, "c"), 0);
});

test("the time the process was down between two steps is not active time", () => {
  const before = [logged(0, "run.started"), logged(1, "item.started", "a"), finished(21, 20)];
  // Killed, and started again eight hours later: only what the steps took is counted.
  const after = [
    ...before,
    logged(501, "run.resumed"),
    logged(502, "item.started", "a"),
    finished(512, 10),
  ];

  assert.equal(activeMinutes(before, "a"), 20);
  assert.equal(activeMinutes(after, "a"), 30);
  // Without a `run.resumed` either: the time between two lines is never read.
  assert.equal(activeMinutes([finished(21, 20), finished(900, 10)], "a"), 30);
});

test("a step that was started and never finished takes no active time", () => {
  const started: RunLogEntry = { ...logged(22, "step.started", "a"), detail: { step: "gate" } };
  const entries = [
    finished(21, 20),
    started,
    logged(60, "heartbeat"),
    logged(200, "run.resumed"),
    // The same step, started again by the next process and finished.
    started,
    finished(205, 5, "a", "gate"),
  ];

  assert.equal(activeMinutes(entries.slice(0, 4), "a"), 20);
  assert.equal(activeMinutes(entries, "a"), 25);
});

test("a finished step without a duration counts as zero", () => {
  const entries = [
    // As the crew wrote the line before a step had a duration.
    finishedWith({ step: "code", status: "succeeded" }),
    logged(5, "step.finished", "a"),
    finishedWith({ step: "code", durationMs: "1200000" }),
    finishedWith({ step: "code", durationMs: -3 * MINUTE }),
    finishedWith({ step: "code", durationMs: Number.POSITIVE_INFINITY }),
    finishedWith({ step: "code", durationMs: null }),
    finishedWith(null),
    finishedWith("20 minutes"),
    finishedWith([20 * MINUTE]),
    finished(30, 7),
  ];

  assert.equal(activeMinutes(entries, "a"), 7);
});

test("the total is the sum of the durations of the items asked for", () => {
  const all = new Map([
    ["a", 3 * MINUTE],
    ["b", 7 * MINUTE],
    ["c", 500],
  ]);

  const picked = durationsOf(all, ["c", "missing", "a"]);

  assert.deepEqual(
    [...picked],
    [
      ["c", 500],
      ["a", 3 * MINUTE],
    ],
  );
  assert.equal(totalDuration(picked), 3 * MINUTE + 500);
  assert.equal(totalDuration(all), 10 * MINUTE + 500);
});

test("a duration is written in whole seconds, rounded down", () => {
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(45 * SECOND), "45s");
  assert.equal(formatDuration(59 * SECOND), "59s");
  assert.equal(formatDuration(60 * SECOND), "1m 00s");
  assert.equal(formatDuration(3 * MINUTE + 7 * SECOND), "3m 07s");
  assert.equal(formatDuration(3599 * SECOND), "59m 59s");
  assert.equal(formatDuration(3600 * SECOND), "1h 00m 00s");
  assert.equal(formatDuration(HOUR + 2 * MINUTE + 5 * SECOND), "1h 02m 05s");
  assert.equal(formatDuration(27 * HOUR + 15 * MINUTE), "27h 15m 00s");
  assert.equal(formatDuration(59_999), "59s");
  assert.equal(formatDuration(999), "0s");
  assert.equal(formatDuration(-5 * SECOND), "0s");
});

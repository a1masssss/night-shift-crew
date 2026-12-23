import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunEvent, RunLogEntry, RunLogFields } from "../src/runlog.ts";
import { buildTimeline, PHASES, type PhaseId, type Segment } from "../src/timeline.ts";

const T0 = Date.parse("2026-12-22T20:00:00.000Z");
const MINUTE = 60_000;

/** The time `minutes` after the start of the run, in milliseconds. */
function ms(minutes: number): number {
  return T0 + minutes * MINUTE;
}

/** A run log entry `minutes` after the start of the run. */
function logged(minutes: number, event: RunEvent, fields: RunLogFields = {}): RunLogEntry {
  return { ts: new Date(ms(minutes)).toISOString(), run: "night-test", event, ...fields };
}

function itemStarted(minutes: number, item: string, title: string): RunLogEntry {
  return logged(minutes, "item.started", { item, detail: { source: "todo", title } });
}

function started(minutes: number, item: string, step: string): RunLogEntry {
  return logged(minutes, "step.started", { item, detail: { step } });
}

function finished(minutes: number, item: string, step: string): RunLogEntry {
  return logged(minutes, "step.finished", { item, detail: { step, status: "succeeded" } });
}

/** A step from its start to its end, both in minutes. */
function ran(item: string, step: string, from: number, to: number): RunLogEntry[] {
  return [started(from, item, step), finished(to, item, step)];
}

/** The segment of a phase between two minutes of the run. */
function segment(phase: PhaseId, from: number, to: number, open = false): Segment {
  return { phase, start: ms(from), end: ms(to), open };
}

test("the five phases are one table of distinct names, labels and colours", () => {
  assert.deepEqual(
    PHASES.map(({ id }) => id),
    ["plan", "code", "verify", "gate", "merge"],
  );
  for (const field of ["id", "label", "colour"] as const) {
    assert.equal(new Set(PHASES.map((phase) => phase[field])).size, PHASES.length);
  }
});

test("an item through all five phases has five segments in order, each with its start and end", () => {
  const timeline = buildTimeline([
    logged(0, "run.started"),
    itemStarted(1, "todo-1", "Fix the parser"),
    ...ran("todo-1", "plan", 1, 2),
    ...ran("todo-1", "code", 2, 10),
    ...ran("todo-1", "verify", 10, 12),
    // Steps of the workflow that are none of the five phases.
    ...ran("todo-1", "open_pr", 12, 13),
    ...ran("todo-1", "gate", 13, 20),
    ...ran("todo-1", "merge", 20, 21),
    ...ran("todo-1", "record", 21, 21.5),
    logged(22, "item.finished", { item: "todo-1", detail: { outcome: "merged" } }),
  ]);

  assert.deepEqual(timeline, {
    runId: "night-test",
    axis: { start: ms(0), end: ms(22) },
    rows: [
      {
        item: "todo-1",
        title: "Fix the parser",
        segments: [
          segment("plan", 1, 2),
          segment("code", 2, 10),
          segment("verify", 10, 12),
          segment("gate", 13, 20),
          segment("merge", 20, 21),
        ],
      },
    ],
    restarts: [],
  });
});

test("two items are two rows in the order they first appear, on one axis from the first line to the last", () => {
  const timeline = buildTimeline([
    // The first line is not the earliest: the axis is the earliest and the latest time.
    logged(3, "backlog.scanned"),
    logged(0, "run.started"),
    itemStarted(4, "todo-2", "Second in the backlog"),
    ...ran("todo-2", "plan", 4, 5),
    // An item the log names before it ever starts: a row without a title.
    logged(6, "worktree.cleanup.failed", { item: "todo-1", detail: { error: "busy" } }),
    ...ran("todo-1", "code", 7, 9),
    ...ran("todo-2", "code", 9, 30),
    logged(31, "heartbeat"),
  ]);

  assert.deepEqual(timeline.axis, { start: ms(0), end: ms(31) });
  assert.deepEqual(timeline.rows, [
    {
      item: "todo-2",
      title: "Second in the backlog",
      segments: [segment("plan", 4, 5), segment("code", 9, 30)],
    },
    { item: "todo-1", title: undefined, segments: [segment("code", 7, 9)] },
  ]);
});

test("a revise round repeats code and verify on the row of the item", () => {
  const { rows } = buildTimeline([
    itemStarted(0, "todo-1", "Fix the parser"),
    ...ran("todo-1", "code", 1, 5),
    ...ran("todo-1", "verify", 5, 6),
    ...ran("todo-1", "revise", 6, 6.5),
    ...ran("todo-1", "code", 7, 9),
    ...ran("todo-1", "verify", 9, 10),
  ]);

  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]?.segments, [
    segment("code", 1, 5),
    segment("verify", 5, 6),
    segment("code", 7, 9),
    segment("verify", 9, 10),
  ]);
});

test("a phase without an end is closed at the last time of the log and marked open", () => {
  const { rows } = buildTimeline([
    itemStarted(0, "todo-1", "Fix the parser"),
    ...ran("todo-1", "plan", 0, 1),
    started(1, "todo-1", "code"),
    logged(9, "heartbeat"),
  ]);

  assert.deepEqual(rows[0]?.segments, [segment("plan", 0, 1), segment("code", 1, 9, true)]);
});

test("a restart is a marker at its time, and ends the phase in flight at the last line before it", () => {
  const { rows, restarts } = buildTimeline([
    logged(0, "run.started"),
    itemStarted(1, "todo-1", "Fix the parser"),
    started(2, "todo-1", "code"),
    logged(10, "heartbeat"),
    logged(25, "run.resumed"),
    // The restarted process names the item again: the row keeps the title it had.
    itemStarted(26, "todo-1", "Another title"),
    ...ran("todo-1", "code", 26, 30),
    logged(40, "run.resumed"),
  ]);

  assert.deepEqual(restarts, [{ at: ms(25) }, { at: ms(40) }]);
  assert.deepEqual(rows, [
    {
      item: "todo-1",
      title: "Fix the parser",
      segments: [segment("code", 2, 10, true), segment("code", 26, 30)],
    },
  ]);
});

test("a run that was never restarted has no markers", () => {
  const { restarts } = buildTimeline([
    logged(0, "run.started"),
    // A long silence without a run.resumed is not a restart.
    logged(90, "heartbeat"),
  ]);

  assert.deepEqual(restarts, []);
});

test("a log that starts with a restart has the marker and no row", () => {
  assert.deepEqual(buildTimeline([logged(5, "run.resumed")]), {
    runId: "night-test",
    axis: { start: ms(5), end: ms(5) },
    rows: [],
    restarts: [{ at: ms(5) }],
  });
});

test("a step that is no phase, or names none, is ignored", () => {
  const { rows } = buildTimeline([
    logged(0, "item.started", { item: "todo-1" }),
    ...ran("todo-1", "deploy", 1, 2),
    ...ran("todo-1", "constructor", 2, 3),
    logged(3, "step.started", { item: "todo-1" }),
    logged(4, "step.started", { item: "todo-1", detail: { step: 7 } }),
    logged(5, "step.finished", { item: "todo-1", detail: { status: "succeeded" } }),
    // The end of a phase that never started.
    finished(6, "todo-1", "merge"),
  ]);

  assert.deepEqual(rows, [{ item: "todo-1", title: undefined, segments: [] }]);
});

test("a phase that starts while another runs takes its place, and only its own end closes it", () => {
  const { rows } = buildTimeline([
    started(1, "todo-1", "plan"),
    started(3, "todo-1", "code"),
    // The end of the phase that was cut does not end the one that runs.
    finished(4, "todo-1", "plan"),
    finished(8, "todo-1", "code"),
  ]);

  assert.deepEqual(rows[0]?.segments, [segment("plan", 1, 3, true), segment("code", 3, 8)]);
});

test("a segment never ends before it starts", () => {
  const { rows } = buildTimeline([started(5, "todo-1", "code"), finished(4, "todo-1", "code")]);

  assert.deepEqual(rows[0]?.segments, [segment("code", 5, 5)]);
});

test("a line without a readable time, and one whose item is not a string, are left out", () => {
  const unreadable = { ...started(1, "todo-0", "plan"), ts: "yesterday" };
  const numbered = { ...started(2, "todo-0", "plan"), item: 7 } as unknown as RunLogEntry;

  const timeline = buildTimeline([unreadable, numbered, ...ran("todo-1", "plan", 3, 4)]);

  assert.deepEqual(timeline.axis, { start: ms(2), end: ms(4) });
  assert.deepEqual(timeline.rows, [
    { item: "todo-1", title: undefined, segments: [segment("plan", 3, 4)] },
  ]);
});

test("an empty log is an empty timeline", () => {
  const empty = { runId: undefined, axis: undefined, rows: [], restarts: [] };

  assert.deepEqual(buildTimeline([]), empty);
  assert.deepEqual(buildTimeline([{ ...logged(0, "run.started"), ts: "" }]), empty);
});

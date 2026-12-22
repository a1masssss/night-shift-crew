import assert from "node:assert/strict";
import { test } from "node:test";
import { isRestart, type Restart, restartLine, restartTimeline } from "../src/restarts.ts";
import type { RunEvent, RunLogEntry, RunLogFields } from "../src/runlog.ts";

const T0 = Date.parse("2026-12-22T20:00:00.000Z");
const MINUTE = 60_000;

/** The timestamp `minutes` after the start of the run. */
function at(minutes: number): string {
  return new Date(T0 + minutes * MINUTE).toISOString();
}

/** A run log entry `minutes` after the start of the run. */
function logged(minutes: number, event: RunEvent, fields: RunLogFields = {}): RunLogEntry {
  return { ts: at(minutes), run: "night-test", event, ...fields };
}

function step(minutes: number, item: string, name: string): RunLogEntry {
  return logged(minutes, "step.started", { item, detail: { step: name } });
}

test("only a run.resumed line marks a restart", () => {
  assert.equal(isRestart(logged(5, "run.resumed")), true);
  assert.equal(isRestart(logged(0, "run.started")), false);
  assert.equal(isRestart(logged(5, "heartbeat")), false);
});

test("a run that was never restarted has no restarts", () => {
  assert.deepEqual(restartTimeline([]), []);
  assert.deepEqual(
    restartTimeline([
      logged(0, "run.started"),
      logged(1, "item.started", { item: "sonar-1" }),
      // A long silence without a run.resumed is not a restart.
      logged(90, "item.finished", { item: "sonar-1" }),
    ]),
    [],
  );
});

test("a restart in the middle of a step names the last line before it, the gap, the item and the step", () => {
  const restarts = restartTimeline([
    logged(0, "run.started"),
    logged(2, "item.started", { item: "sonar-1" }),
    step(3, "sonar-1", "plan"),
    logged(4, "step.finished", { item: "sonar-1", detail: { step: "plan", status: "completed" } }),
    step(5, "sonar-1", "code"),
    logged(10, "heartbeat"),
    logged(25.5, "run.resumed"),
    logged(26, "item.started", { item: "sonar-1" }),
  ]);

  assert.deepEqual(restarts, [
    { lastSeen: at(10), resumed: at(25.5), gapMs: 15.5 * MINUTE, item: "sonar-1", step: "code" },
  ]);
});

test("two restarts on different items are told in order, each with its own item and step", () => {
  const restarts = restartTimeline([
    logged(0, "run.started"),
    logged(1, "item.started", { item: "sonar-1" }),
    step(2, "sonar-1", "code"),
    logged(20, "run.resumed"),
    logged(21, "item.started", { item: "sonar-1" }),
    step(22, "sonar-1", "gate"),
    logged(30, "item.finished", { item: "sonar-1" }),
    logged(31, "item.started", { item: "todo-9" }),
    step(32, "todo-9", "plan"),
    logged(33, "heartbeat"),
    logged(93, "run.resumed"),
  ]);

  assert.deepEqual(restarts, [
    { lastSeen: at(2), resumed: at(20), gapMs: 18 * MINUTE, item: "sonar-1", step: "code" },
    { lastSeen: at(33), resumed: at(93), gapMs: 60 * MINUTE, item: "todo-9", step: "plan" },
  ]);
});

test("a restart between two items has no item and no step", () => {
  const restarts = restartTimeline([
    logged(0, "run.started"),
    logged(1, "item.started", { item: "sonar-1" }),
    step(2, "sonar-1", "code"),
    logged(9, "item.finished", { item: "sonar-1" }),
    logged(10, "run.resumed"),
    logged(11, "item.started", { item: "todo-9" }),
  ]);

  assert.deepEqual(restarts, [
    { lastSeen: at(9), resumed: at(10), gapMs: MINUTE, item: "none", step: "none" },
  ]);
});

test("a restart in an item the log has no step of states the step as unknown", () => {
  const restarts = restartTimeline([
    logged(0, "run.started"),
    logged(1, "item.started", { item: "dep-1" }),
    logged(2, "run.resumed"),
    // The item was started again and died once more before its first step.
    logged(3, "item.started", { item: "dep-1" }),
    logged(4, "run.resumed"),
  ]);

  assert.deepEqual(
    restarts.map(({ item, step: name }) => [item, name]),
    [
      ["dep-1", "unknown"],
      ["dep-1", "unknown"],
    ],
  );
});

test("a restart without a readable time before it has no gap, and does not throw", () => {
  const unreadable = { ...logged(1, "heartbeat"), ts: "not a time" };

  assert.deepEqual(restartTimeline([logged(5, "run.resumed")]), [
    { lastSeen: "unknown", resumed: at(5), item: "none", step: "none" },
  ]);
  assert.deepEqual(
    restartTimeline([logged(0, "run.started"), unreadable, logged(5, "run.resumed")]),
    [{ lastSeen: "not a time", resumed: at(5), item: "none", step: "none" }],
  );
});

test("a restart is one line with both times, the gap, the item and the step", () => {
  const restart: Restart = {
    lastSeen: at(10),
    resumed: at(25.5),
    gapMs: 15.5 * MINUTE,
    item: "sonar-1",
    step: "code",
  };
  const { gapMs: _gap, ...gapless } = restart;

  assert.equal(
    restartLine(restart),
    "- Last seen 2026-12-22T20:10:00.000Z, resumed 2026-12-22T20:25:30.000Z, gap 15m 30s, item `sonar-1`, step `code`",
  );
  assert.equal(
    restartLine({ ...restart, gapMs: 45_000, item: "none", step: "none" }),
    "- Last seen 2026-12-22T20:10:00.000Z, resumed 2026-12-22T20:25:30.000Z, gap 45s, item `none`, step `none`",
  );
  assert.match(
    restartLine({ ...gapless, lastSeen: "unknown" }),
    /^- Last seen unknown, .*, gap unknown, /,
  );
});

import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  HEARTBEAT_INTERVAL_MS,
  type IntervalTimers,
  RUN_EVENTS,
  RunLog,
  readRunLog,
  runIdFor,
  startHeartbeat,
} from "../src/runlog.ts";
import { fakeClock, tempDir } from "./helpers.ts";

/** Timers that fire only when the test says so. */
function fakeTimers() {
  const intervals = new Map<number, { callback: () => void; ms: number }>();
  let nextHandle = 1;
  const timers: IntervalTimers = {
    setInterval(callback, ms) {
      intervals.set(nextHandle, { callback, ms });
      return nextHandle++;
    },
    clearInterval(handle) {
      intervals.delete(handle as number);
    },
  };
  const tick = () => {
    for (const { callback } of intervals.values()) callback();
  };
  return { timers, intervals, tick };
}

test("writes one line per event in the documented shape", (t) => {
  const log = new RunLog({ dir: tempDir(t), runId: "night-1", now: fakeClock() });

  log.append("run.started");
  log.append("step.finished", { item: "todo-1", role: "coder", detail: { step: "code" } });

  const lines = readFileSync(log.path, "utf8").trimEnd().split("\n");
  assert.deepEqual(lines, [
    '{"ts":"2026-12-22T20:00:00.000Z","run":"night-1","event":"run.started"}',
    '{"ts":"2026-12-22T20:00:01.000Z","run":"night-1","event":"step.finished","item":"todo-1","role":"coder","detail":{"step":"code"}}',
  ]);
});

test("returns the entry it wrote", (t) => {
  const log = new RunLog({ dir: tempDir(t), runId: "night-1", now: fakeClock() });

  const entry = log.append("item.started", { item: "todo-1" });

  assert.deepEqual(entry, {
    ts: "2026-12-22T20:00:00.000Z",
    run: "night-1",
    event: "item.started",
    item: "todo-1",
  });
  assert.deepEqual(log.entries(), [entry]);
});

test("names the file after the run id", (t) => {
  const dir = tempDir(t);

  assert.equal(new RunLog({ dir, runId: "night-1" }).path, join(dir, "night-1.jsonl"));
});

test("a restarted process appends to the same run log", (t) => {
  const dir = tempDir(t);
  const now = fakeClock();
  new RunLog({ dir, runId: "night-1", now }).append("run.started");

  const restarted = new RunLog({ dir, runId: "night-1", now });
  restarted.append("run.resumed");

  assert.deepEqual(
    restarted.entries().map((entry) => entry.event),
    ["run.started", "run.resumed"],
  );
});

test("rejects a run id that is not a safe file name", (t) => {
  const dir = tempDir(t);

  for (const runId of ["", "../escape", "a/b", ".hidden", "with space"]) {
    assert.throws(() => new RunLog({ dir, runId }), /Invalid run id/);
  }
});

test("readRunLog skips lines that are not run log entries", (t) => {
  const log = new RunLog({ dir: tempDir(t), runId: "night-1", now: fakeClock() });
  log.append("run.started");
  appendFileSync(log.path, '{"note":"not an entry"}\n[1]\n');

  assert.deepEqual(
    readRunLog(log.path).map((entry) => entry.event),
    ["run.started"],
  );
  assert.deepEqual(readRunLog(join(tempDir(t), "missing.jsonl")), []);
});

test("runIdFor derives a file-safe id from the start time", () => {
  assert.equal(runIdFor(new Date("2026-12-22T20:00:05.123Z")), "night-20261222T200005Z");
});

test("lists every event of the specification, the supervisor's own nine, the Reporter's, the Gatekeeper's, the notifier's and the flaky check", () => {
  assert.equal(new Set(RUN_EVENTS).size, 29);
  assert.ok(RUN_EVENTS.includes("human.input.requested"));
  assert.deepEqual(RUN_EVENTS.slice(15), [
    "backlog.scanned",
    "log.publish.failed",
    "worktree.cleanup.failed",
    "run.paused",
    "run.unpaused",
    "lock.recovered",
    "budget.exhausted",
    "run.winding_down",
    "source.limit_reached",
    "quality.measured",
    "report.written",
    "pr.summary.failed",
    "notify.failed",
    "check.flaky",
  ]);
});

test("heartbeat appends a numbered event at every interval", (t) => {
  const log = new RunLog({ dir: tempDir(t), runId: "night-1", now: fakeClock() });
  const { timers, intervals, tick } = fakeTimers();

  startHeartbeat(log, { timers });
  assert.deepEqual(log.entries(), []);
  tick();
  tick();

  assert.deepEqual(
    [...intervals.values()].map((interval) => interval.ms),
    [HEARTBEAT_INTERVAL_MS],
  );
  assert.deepEqual(log.entries(), [
    {
      ts: "2026-12-22T20:00:00.000Z",
      run: "night-1",
      event: "heartbeat",
      role: "supervisor",
      detail: { beat: 1 },
    },
    {
      ts: "2026-12-22T20:00:01.000Z",
      run: "night-1",
      event: "heartbeat",
      role: "supervisor",
      detail: { beat: 2 },
    },
  ]);
});

test("heartbeat carries the caller's detail and interval", (t) => {
  const log = new RunLog({ dir: tempDir(t), runId: "night-1", now: fakeClock() });
  const { timers, intervals, tick } = fakeTimers();

  startHeartbeat(log, { timers, intervalMs: 5, detail: () => ({ item: "todo-1", step: "gate" }) });
  tick();

  assert.equal([...intervals.values()][0]?.ms, 5);
  assert.deepEqual(log.entries()[0]?.detail, { item: "todo-1", step: "gate", beat: 1 });
});

test("heartbeat stops when asked, and stopping twice is harmless", (t) => {
  const log = new RunLog({ dir: tempDir(t), runId: "night-1", now: fakeClock() });
  const { timers, intervals, tick } = fakeTimers();

  const stop = startHeartbeat(log, { timers });
  tick();
  stop();
  stop();
  tick();

  assert.equal(intervals.size, 0);
  assert.equal(log.entries().length, 1);
});

test("heartbeat runs on the system timers by default without holding the process open", (t) => {
  const log = new RunLog({ dir: tempDir(t), runId: "night-1", now: fakeClock() });

  // An hour-long interval never fires here; the test only starts and stops the real timer.
  const stop = startHeartbeat(log, { intervalMs: 3_600_000 });
  stop();

  assert.deepEqual(log.entries(), []);
});

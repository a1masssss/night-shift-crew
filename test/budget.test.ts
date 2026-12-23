import assert from "node:assert/strict";
import { test } from "node:test";
import { countTirionRuns, shiftBudget } from "../src/budget.ts";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";

/** An in-memory run log with one line for each event, in order. */
function logOf(...events: readonly RunEvent[]): RunLogEntry[] {
  return events.map((event, index) => ({
    ts: new Date(Date.UTC(2026, 11, 22, 20, 0, index)).toISOString(),
    run: "night-test",
    event,
  }));
}

/** A log of `count` Tirion runs that started. */
function runs(count: number): RunLogEntry[] {
  return logOf(...Array<RunEvent>(count).fill("tirion.started"));
}

const LIMIT = 5;

test("an empty log has no Tirion run", () => {
  assert.equal(countTirionRuns([]), 0);
  assert.deepEqual(shiftBudget([], LIMIT), { runs: 0, limit: LIMIT, spent: false, logged: false });
});

test("every Tirion run that started counts: a first run, a revise round, a retry and a failed one", () => {
  const first: RunLogEntry = {
    ts: "2026-12-22T20:00:00.000Z",
    run: "night-test",
    event: "tirion.started",
    item: "a",
    role: "coder",
    detail: { label: "round-0", attempt: 1, resumed: false },
  };
  const failed: RunLogEntry = {
    ...first,
    event: "tirion.finished",
    detail: { label: "round-0", attempt: 1, status: "failed", exitCode: 75 },
  };
  const retry: RunLogEntry = { ...first, detail: { label: "round-0", attempt: 2, resumed: true } };
  const revise: RunLogEntry = { ...first, detail: { label: "round-1", attempt: 1, resumed: true } };
  // The run of another item, and one a kill left without its `tirion.finished`.
  const other: RunLogEntry = { ...first, item: "b" };

  assert.equal(countTirionRuns([first, failed, retry, failed, revise, other]), 4);
});

test("the events that are no Tirion run are not counted", () => {
  const entries = logOf(
    "run.started",
    "backlog.scanned",
    "item.started",
    "step.started",
    "tirion.started",
    "heartbeat",
    "tirion.finished",
    "step.finished",
    "item.finished",
    "run.resumed",
    "tirion.started",
    "budget.exhausted",
    "run.finished",
  );

  assert.equal(countTirionRuns(entries), 2);
  assert.equal(countTirionRuns(logOf("run.started", "tirion.finished", "heartbeat")), 0);
});

test("the budget is spent at the limit and past it, and not one run below", () => {
  assert.equal(shiftBudget(runs(LIMIT - 1), LIMIT).spent, false);
  assert.equal(shiftBudget(runs(LIMIT), LIMIT).spent, true);
  assert.equal(shiftBudget(runs(LIMIT + 1), LIMIT).spent, true);
  assert.deepEqual(shiftBudget(runs(LIMIT + 1), LIMIT), {
    runs: LIMIT + 1,
    limit: LIMIT,
    spent: true,
    logged: false,
  });
});

test("the end of the budget counts as logged only when the log holds budget.exhausted", () => {
  const spent = runs(LIMIT);

  assert.equal(shiftBudget(spent, LIMIT).logged, false);
  assert.equal(shiftBudget([...spent, ...logOf("run.finished")], LIMIT).logged, false);
  assert.equal(shiftBudget([...spent, ...logOf("budget.exhausted")], LIMIT).logged, true);
  // Read from the log alone: the event of an earlier process is found whatever the count says.
  assert.deepEqual(shiftBudget(logOf("budget.exhausted", "run.resumed"), LIMIT), {
    runs: 0,
    limit: LIMIT,
    spent: false,
    logged: true,
  });
});

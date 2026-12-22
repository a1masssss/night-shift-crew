import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { finishRun, openRun, RunStateStore } from "../src/runstate.ts";
import { tempDir } from "./helpers.ts";

const NOW = new Date("2026-12-22T20:00:05.000Z");
const LATER = new Date("2026-12-22T23:30:00.000Z");

test("the first start opens a new run that ends at the configured time of day", (t) => {
  const store = new RunStateStore(join(tempDir(t), "state", "run.json"));

  const { state, resumed } = openRun(store, "07:00", NOW);

  assert.equal(resumed, false);
  assert.equal(state.runId, "night-20261222T200005Z");
  assert.equal(state.startedAt, NOW.toISOString());
  assert.equal(state.restarts, 0);
  const end = new Date(state.endAt);
  assert.deepEqual([end.getHours(), end.getMinutes()], [7, 0]);
  assert.ok(end.getTime() > NOW.getTime());
  assert.ok(end.getTime() - NOW.getTime() <= 24 * 3_600_000);
  assert.deepEqual(store.load(), state);
});

test("a start during an unfinished run carries on with it and counts the restart", (t) => {
  const store = new RunStateStore(join(tempDir(t), "run.json"));
  const first = openRun(store, "07:00", NOW).state;

  const second = openRun(store, "09:30", LATER);
  const third = openRun(store, "09:30", LATER);

  assert.equal(second.resumed, true);
  assert.deepEqual(second.state, { ...first, restarts: 1 });
  assert.equal(third.state.restarts, 2);
  assert.equal(store.load()?.endAt, first.endAt);
});

test("a finished run is followed by a new one", (t) => {
  const store = new RunStateStore(join(tempDir(t), "run.json"));
  const first = openRun(store, "07:00", NOW).state;

  const finished = finishRun(store, first, LATER);
  const next = openRun(store, "07:00", LATER);

  assert.equal(finished.finishedAt, LATER.toISOString());
  assert.equal(next.resumed, false);
  assert.equal(next.state.runId, "night-20261222T233000Z");
  assert.equal(next.state.finishedAt, undefined);
});

test("a state file that is not a run is ignored", (t) => {
  const dir = tempDir(t);
  const store = new RunStateStore(join(dir, "run.json"));

  for (const text of [
    "{ not json",
    '{"runId":"night-1"}',
    '{"runId":"n","startedAt":"x","endAt":"never","restarts":0}',
  ]) {
    writeFileSync(store.path, text);
    assert.equal(store.load(), undefined);
  }
  assert.equal(openRun(store, "07:00", NOW).resumed, false);
});

test("a state path that cannot be read is an error", (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "run.json"));

  assert.throws(() => new RunStateStore(join(dir, "run.json")).load(), /EISDIR/);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LedgerEntry } from "../src/ledger.ts";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";
import type { RunState } from "../src/runstate.ts";
import {
  formatStatus,
  formatStatusJson,
  readStatus,
  SILENCE_MS,
  statusJson,
} from "../src/status.ts";

const RUN: RunState = {
  runId: "night-20261222T200000Z",
  startedAt: "2026-12-22T20:00:00.000Z",
  endAt: "2026-12-23T07:00:00.000Z",
  restarts: 1,
};

function at(minute: number, second = 0): string {
  return new Date(Date.parse(RUN.startedAt) + minute * 60_000 + second * 1000).toISOString();
}

function line(minute: number, event: RunEvent, fields: Partial<RunLogEntry> = {}): RunLogEntry {
  return { ts: at(minute), run: RUN.runId, event, ...fields };
}

const ENTRIES: RunLogEntry[] = [
  line(0, "run.started"),
  line(0, "item.started", { item: "todo-1" }),
  line(1, "heartbeat"),
  line(2, "item.finished", { item: "todo-1" }),
  line(3, "run.resumed"),
  line(3, "item.started", { item: "todo-2" }),
  line(3, "step.started", { item: "todo-2", detail: { step: "plan" } }),
  line(4, "step.finished", { item: "todo-2", detail: { step: "plan" } }),
  line(4, "step.started", { item: "todo-2", detail: { step: "code" } }),
  line(5, "heartbeat"),
  line(6, "tirion.started", { item: "todo-2" }),
];

const LEDGER: LedgerEntry[] = [
  { ts: "2026-12-21T22:00:00.000Z", item: "old-1", outcome: "merged" },
  { ts: at(2), item: "todo-1", outcome: "merged" },
  { ts: at(2, 30), item: "todo-0", outcome: "needs-human" },
];

test("the status names the item in flight, its step, the counts and the last heartbeat", () => {
  const now = new Date(at(6, 20));

  const status = readStatus({
    run: RUN,
    entries: ENTRIES,
    ledger: LEDGER,
    inFlight: ["todo-2"],
    now,
  });

  assert.deepEqual(status, {
    runId: RUN.runId,
    phase: "running",
    startedAt: RUN.startedAt,
    endAt: RUN.endAt,
    restarts: 1,
    item: "todo-2",
    step: "code",
    counts: { merged: 1, failed: 0, "needs-human": 1 },
    ledgerItems: 3,
    inFlight: ["todo-2"],
    lastHeartbeat: at(5),
    lastEvent: at(6),
  });
  assert.equal(
    formatStatus(status, now),
    [
      "Run night-20261222T200000Z: running",
      "Started 2026-12-22T20:00:00.000Z, ends 2026-12-23T07:00:00.000Z, restarts survived: 1",
      "Current item: todo-2, step code",
      "This run: 1 merged, 0 failed, 1 left for a human",
      "Ledger: 3 items in all; in flight: todo-2",
      "Last heartbeat: 2026-12-22T20:05:00.000Z (80 s ago)",
    ].join("\n"),
  );
});

test("an unfinished run whose log went quiet is not running", () => {
  const input = { run: RUN, entries: ENTRIES, ledger: [], inFlight: [] };
  const last = Date.parse(at(6));

  assert.equal(readStatus({ ...input, now: new Date(last + SILENCE_MS) })?.phase, "running");
  const silent = readStatus({ ...input, now: new Date(last + SILENCE_MS + 1) });
  assert.equal(silent?.phase, "silent");
  assert.match(formatStatus(silent, new Date(last + 3 * 3_600_000)), /: not running \(/);
  assert.match(formatStatus(silent, new Date(last + 3 * 3_600_000)), /\(3 h ago\)$/);
  assert.match(formatStatus(silent, new Date(last + 10 * 60_000)), /\(11 min ago\)$/);
});

test("a finished run has no item in flight", () => {
  const now = new Date(at(700));
  const entries = [
    ...ENTRIES,
    line(8, "item.finished", { item: "todo-2" }),
    line(660, "run.finished"),
  ];

  const status = readStatus({
    run: { ...RUN, finishedAt: at(660) },
    entries,
    ledger: LEDGER,
    inFlight: [],
    now,
  });

  assert.equal(status?.phase, "finished");
  assert.equal(status?.item, undefined);
  assert.equal(status?.step, undefined);
  const text = formatStatus(status, now).split("\n");
  assert.equal(text[0], "Run night-20261222T200000Z: finished");
  assert.equal(text[2], "Current item: none");
  assert.equal(text[4], "Ledger: 3 items in all; in flight: none");
});

test("a run that has logged nothing yet is silent, with no heartbeat", () => {
  const now = new Date(at(0));

  const status = readStatus({ run: RUN, entries: [], ledger: [], inFlight: [], now });

  assert.equal(status?.phase, "silent");
  assert.equal(status?.lastHeartbeat, undefined);
  assert.equal(status?.lastEvent, undefined);
  assert.match(formatStatus(status, now), /Last heartbeat: none yet$/);
  const started = readStatus({
    run: RUN,
    entries: [line(0, "item.started", { item: "todo-1" })],
    ledger: [],
    inFlight: [],
    now,
  });
  assert.match(formatStatus(started, now), /Current item: todo-1\n/);
});

test("without a run there is nothing to report but how to start one", () => {
  const status = readStatus({
    run: undefined,
    entries: [],
    ledger: LEDGER,
    inFlight: [],
    now: new Date(at(0)),
  });

  assert.equal(status, undefined);
  assert.match(formatStatus(status, new Date(at(0))), /^No run yet\./);
});

const JSON_KEYS = ["runId", "endTime", "currentItem", "currentStep", "counts", "lastHeartbeat"];

test("the JSON status is one object with the run, its end, the item, the counts and the heartbeat", () => {
  const status = readStatus({
    run: RUN,
    entries: ENTRIES,
    ledger: LEDGER,
    inFlight: ["todo-2"],
    now: new Date(at(6, 20)),
  });

  const text = formatStatusJson(status);

  assert.ok(!text.includes("\n"));
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed), JSON_KEYS);
  assert.deepEqual(parsed, {
    runId: "night-20261222T200000Z",
    endTime: "2026-12-23T07:00:00.000Z",
    currentItem: "todo-2",
    currentStep: "code",
    counts: { merged: 1, failed: 0, "needs-human": 1 },
    lastHeartbeat: "2026-12-22T20:05:00.000Z",
  });
});

test("the JSON status of a run between items, before its first heartbeat, has nulls for them", () => {
  const status = readStatus({
    run: RUN,
    entries: [line(0, "run.started")],
    ledger: [],
    inFlight: [],
    now: new Date(at(0)),
  });

  const parsed = JSON.parse(formatStatusJson(status));

  assert.deepEqual(Object.keys(parsed), JSON_KEYS);
  assert.deepEqual(parsed, {
    runId: RUN.runId,
    endTime: RUN.endAt,
    currentItem: null,
    currentStep: null,
    counts: { merged: 0, failed: 0, "needs-human": 0 },
    lastHeartbeat: null,
  });
});

test("without a run the JSON status keeps every key, with nulls and zero counts", () => {
  const parsed = JSON.parse(formatStatusJson(undefined));

  assert.deepEqual(Object.keys(parsed), JSON_KEYS);
  assert.deepEqual(parsed, {
    runId: null,
    endTime: null,
    currentItem: null,
    currentStep: null,
    counts: { merged: 0, failed: 0, "needs-human": 0 },
    lastHeartbeat: null,
  });
});

test("the JSON status gives times in UTC, and null for a stored value that is not a time", () => {
  const run = { ...RUN, endAt: "2026-12-23T08:00:00+01:00" };
  const status = readStatus({
    run,
    entries: [{ ...line(1, "heartbeat"), ts: "a while ago" }],
    ledger: [],
    inFlight: [],
    now: new Date(at(2)),
  });

  const json = statusJson(status);

  assert.equal(json.endTime, "2026-12-23T07:00:00.000Z");
  assert.equal(json.lastHeartbeat, null);
});

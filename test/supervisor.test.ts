import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { CheckpointStore } from "../src/checkpoint.ts";
import { DEFAULT_LIMITS } from "../src/config.ts";
import { type BacklogItem, itemToJson } from "../src/item.ts";
import { Ledger, type LedgerOutcome } from "../src/ledger.ts";
import { FLAKY_TAG, type Lesson } from "../src/memory.ts";
import { createNotifier, type RunNotifier } from "../src/notify.ts";
import { PAUSE_POLL_INTERVAL_MS } from "../src/pause.ts";
import { QuarantineError } from "../src/quarantine.ts";
import { RunLog } from "../src/runlog.ts";
import type { Backlog } from "../src/scout/scout.ts";
import {
  Activity,
  ActivityRunLog,
  FAILURE_STREAK,
  HOUSEKEEPING_INTERVAL_MS,
  idleDelayMs,
  isWindingDown,
  PUBLISH_INTERVAL_MS,
  pendingItems,
  type RunItem,
  STOP_SIGNALS,
  Supervisor,
  type SupervisorOptions,
  stopOnSignals,
  wallSleepUnless,
  withoutQuarantined,
} from "../src/supervisor.ts";
import type { TaskRunResult } from "../src/workflow.ts";
import { manualTimers, tempDir } from "./helpers.ts";

const START = Date.parse("2026-12-22T20:00:00.000Z");
const SECOND = 1000;
const MINUTE = 60_000;
const IDLE_MS = 5 * MINUTE;

function item(id: string, priority = 2): BacklogItem {
  return { id, source: "todo", title: `Do ${id}`, detail: "", priority };
}

const A = item("a");
const B = item("b");

/** Where the fake Reporter says the morning report is. */
const REPORT = "reports/2026-12-23.md";

/** What the fake workflow run of an item does; `merged` when the item has no entry. */
type Play =
  LedgerOutcome | "interrupted" | Error | ((drain: AbortSignal) => LedgerOutcome | "interrupted");

interface Scenario {
  /** What each scan finds; the last entry repeats. An `Error` is a scan that throws. */
  readonly scans?: readonly (Backlog | readonly BacklogItem[] | Error)[];
  readonly plays?: Record<string, Play>;
  /** Minutes from the start to the end time. */
  readonly endsAfterMinutes?: number;
  readonly options?: Partial<SupervisorOptions>;
}

/** A supervisor on a fake Scout and fake workflow runs, with a clock only the test moves. */
function setup(t: TestContext, scenario: Scenario = {}) {
  const dir = tempDir(t);
  let time = START;
  const now = () => new Date(time);
  const advance = (ms: number) => {
    time += ms;
  };
  const log = new RunLog({ dir: join(dir, "runs"), runId: "night-test", now });
  const ledger = new Ledger({ path: join(dir, "ledger.jsonl"), now });
  const checkpoints = new CheckpointStore({ dir: join(dir, "checkpoints"), now });
  const { timers, intervals, tick } = manualTimers();
  const ran: string[] = [];
  const sleeps: number[] = [];
  const calls = { scans: 0, reports: 0, publishes: 0 };

  const scans = scenario.scans ?? [[]];
  const scout = {
    backlog: async (): Promise<Backlog> => {
      const scan = scans[Math.min(calls.scans, scans.length - 1)] ?? [];
      calls.scans += 1;
      if (scan instanceof Error) throw scan;
      return "items" in scan ? scan : { items: scan as readonly BacklogItem[], failures: [] };
    },
  };
  const runItem: RunItem = async (work, drain): Promise<TaskRunResult> => {
    ran.push(work.id);
    const play = scenario.plays?.[work.id] ?? "merged";
    if (play instanceof Error) throw play;
    const outcome = typeof play === "function" ? play(drain) : play;
    if (outcome === "interrupted") return { status: "interrupted", resumed: false };
    const entry = ledger.record({ item: work.id, outcome });
    checkpoints.remove(work.id);
    return { status: "finished", resumed: false, entry };
  };
  const supervisor = new Supervisor({
    log,
    ledger,
    checkpoints,
    scout,
    runItem,
    endAt: new Date(START + (scenario.endsAfterMinutes ?? 8) * MINUTE),
    resumed: false,
    idleSleepMs: IDLE_MS,
    // Off, so that a short run works up to its end time; the tests of the window turn it on.
    lastStartMinutes: 0,
    now,
    timers,
    sleep: async (ms) => {
      sleeps.push(ms);
      advance(ms);
    },
    report: async () => {
      calls.reports += 1;
      return REPORT;
    },
    publish: async () => {
      calls.publishes += 1;
    },
    ...scenario.options,
  });
  const events = () => log.entries().map((entry) => entry.event);
  return {
    supervisor,
    log,
    ledger,
    checkpoints,
    ran,
    sleeps,
    calls,
    events,
    advance,
    tick,
    intervals,
    dir,
  };
}

/** Saves a checkpoint of an item, as a process killed during its workflow leaves one. */
function saveCheckpoint(checkpoints: CheckpointStore, id: string, input: unknown): void {
  checkpoints.save({
    item: id,
    workflowId: "nightshift-task",
    workflowRunId: "run-1",
    input: input as never,
    checkpoint: {
      id: "c1",
      phase: "after_superstep",
      superstep: 2,
      nextNodeIds: [],
      state: {},
    } as never,
  });
}

/** How many polls of a hold find the fake pause file before it is gone. */
const POLLS = 3;

/**
 * A supervisor with a fake pause file. The test puts it there (`file.there`), and it is gone
 * after `POLLS` polls of a hold. A heartbeat is due at every sleep that finds the file.
 */
function setupPausable(t: TestContext, scenario: Scenario = {}) {
  const file = { there: false, polls: 0 };
  const fixture = setup(t, {
    ...scenario,
    options: {
      paused: () => file.there,
      sleep: async (ms) => {
        fixture.sleeps.push(ms);
        fixture.advance(ms);
        if (!file.there) return;
        fixture.tick();
        file.polls += 1;
        file.there = file.polls < POLLS;
      },
      ...scenario.options,
    },
  });
  return { ...fixture, file };
}

/** A play that logs its item the way the workflow does, with `during` between start and end. */
function worked(log: () => RunLog, id: string, during: () => void = () => {}): Play {
  return () => {
    log().append("item.started", { item: id, role: "supervisor" });
    during();
    log().append("item.finished", { item: id, role: "supervisor" });
    return "merged";
  };
}

/** The events of a hold by the fake pause file, with the heartbeat of each of its polls. */
const HOLD = ["run.paused", ...Array<string>(POLLS).fill("heartbeat"), "run.unpaused"];

const ITEM_RUN = ["item.started", "item.finished"];

test("pendingItems keeps the order of the backlog and leaves out what the ledger holds", () => {
  const urgent = item("c", 1);
  const late = item("d", 5);
  const ledger = { has: (id: string) => id === A.id };

  assert.deepEqual(pendingItems({ items: [urgent, A, B, late] }, ledger), [urgent, B, late]);
  // The order is the scan's: the items are not sorted again.
  assert.deepEqual(pendingItems({ items: [late, B, urgent] }, ledger), [late, B, urgent]);
  assert.deepEqual(pendingItems({ items: [A] }, ledger), []);
  assert.deepEqual(pendingItems({ items: [] }, ledger), []);
});

test("works through the backlog, the most urgent first, until the end time", async (t) => {
  const { supervisor, log, ledger, ran, sleeps, calls, events, intervals } = setup(t, {
    scans: [[A, B]],
  });

  const result = await supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 2 });
  assert.deepEqual(ran, ["a", "b"]);
  assert.deepEqual(
    ledger.entries().map((entry) => entry.item),
    ["a", "b"],
  );
  // The backlog is empty after that: a sleep, a rescan, and a last sleep that ends at the end time.
  assert.deepEqual(sleeps, [IDLE_MS, 3 * MINUTE]);
  assert.deepEqual(events(), [
    "run.started",
    "backlog.scanned",
    "backlog.scanned",
    "backlog.scanned",
    "backlog.scanned",
    "run.finished",
  ]);
  const [started, first, , third] = log.entries();
  assert.deepEqual(started?.detail, { endAt: "2026-12-22T20:08:00.000Z" });
  assert.equal(started?.role, "supervisor");
  assert.deepEqual(first?.detail, { items: 2, pending: 2 });
  assert.deepEqual(third?.detail, { items: 2, pending: 0 });
  assert.deepEqual(log.entries().at(-1)?.detail, { items: 2 });
  // The Reporter ran, the log was pushed, and no timer is left behind.
  assert.deepEqual(calls, { scans: 4, reports: 1, publishes: 1 });
  assert.equal(intervals.size, 0);
});

test("the start of the run is followed by its hook, before any work", async (t) => {
  const seen: string[][] = [];
  const fixture = setup(t, {
    scans: [[A]],
    options: {
      started: async () => {
        seen.push([...fixture.events(), ...fixture.ran]);
        fixture.log.append("quality.measured", { role: "reporter" });
      },
    },
  });

  await fixture.supervisor.run();

  assert.deepEqual(seen, [["run.started"]]);
  assert.deepEqual(fixture.events().slice(0, 3), [
    "run.started",
    "quality.measured",
    "backlog.scanned",
  ]);
  assert.deepEqual(fixture.ran, ["a"]);
});

test("a start hook that fails does not stop the night", async (t) => {
  const { supervisor, ran } = setup(t, {
    scans: [[A]],
    options: {
      started: async () => {
        throw new Error("SonarQube is down");
      },
    },
  });

  assert.deepEqual(await supervisor.run(), { status: "finished", items: 1 });
  assert.deepEqual(ran, ["a"]);
});

test("a restart resumes the item in flight from its checkpoint before it scans", async (t) => {
  const fixture = setup(t, { scans: [[A, B]], options: { resumed: true } });
  const { supervisor, ledger, checkpoints, ran, events } = fixture;
  const save = (id: string, input: unknown) => saveCheckpoint(checkpoints, id, input);
  save("b", itemToJson(B));
  // Left by a kill between the ledger entry and the cleanup.
  save("done", itemToJson(item("done")));
  ledger.record({ item: "done", outcome: "merged" });
  // Not the input of a task workflow, and a file that is no checkpoint at all.
  save("odd", { id: "other" });
  writeFileSync(checkpoints.pathFor("broken"), "{ not json");

  const result = await supervisor.run();

  assert.equal(result.status, "finished");
  assert.deepEqual(ran, ["b", "a"]);
  // The resumed item ran before the first scan, and every leftover checkpoint is gone.
  assert.deepEqual(events().slice(0, 2), ["run.resumed", "backlog.scanned"]);
  assert.deepEqual(checkpoints.items(), []);
});

test("a request to stop drains the item in flight and leaves the run unfinished", async (t) => {
  const stop = new AbortController();
  const { supervisor, ran, calls, events, intervals } = setup(t, {
    scans: [[A, B]],
    options: { stop: stop.signal },
    plays: {
      a: (drain) => {
        assert.equal(drain.aborted, false);
        stop.abort();
        // The step in flight finished and its checkpoint is saved: the workflow returns.
        return drain.aborted ? "interrupted" : "merged";
      },
    },
  });

  const result = await supervisor.run();

  assert.deepEqual(result, { status: "stopped", items: 0 });
  assert.deepEqual(ran, ["a"]);
  assert.deepEqual(events(), ["run.started", "backlog.scanned"]);
  assert.deepEqual(calls, { scans: 1, reports: 0, publishes: 0 });
  assert.equal(intervals.size, 0);
});

test("a stop requested before the start takes no work", async (t) => {
  const { supervisor, ran, calls } = setup(t, {
    scans: [[A]],
    options: { stop: AbortSignal.abort() },
  });

  assert.deepEqual(await supervisor.run(), { status: "stopped", items: 0 });
  assert.deepEqual(ran, []);
  assert.equal(calls.scans, 0);
});

test("a stop during an idle sleep ends the sleep", async (t) => {
  const stop = new AbortController();
  const signals: AbortSignal[] = [];
  const { supervisor } = setup(t, {
    options: {
      stop: stop.signal,
      sleep: async (_ms, signal) => {
        signals.push(signal);
        stop.abort();
      },
    },
  });

  assert.equal((await supervisor.run()).status, "stopped");
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, true);
});

test("a pause file that appears during an item holds the crew before the next one", async (t) => {
  const fixture = setupPausable(t, {
    scans: [[A, B]],
    plays: {
      a: worked(
        () => fixture.log,
        "a",
        () => {
          fixture.file.there = true;
        },
      ),
      b: worked(() => fixture.log, "b"),
    },
  });

  const result = await fixture.supervisor.run();

  // The item in flight finished; the next one started only once the file was gone.
  assert.deepEqual(result, { status: "finished", items: 2 });
  assert.deepEqual(fixture.ran, ["a", "b"]);
  const expected = [
    "run.started",
    "backlog.scanned",
    ...ITEM_RUN,
    "backlog.scanned",
    ...HOLD,
    "backlog.scanned",
    ...ITEM_RUN,
    "backlog.scanned",
  ];
  assert.deepEqual(fixture.events().slice(0, expected.length), expected);
  // One event at each end of the hold, however many polls it took.
  const holds = fixture.log.entries().filter((line) => line.event.startsWith("run."));
  assert.deepEqual(
    holds.map((line) => line.event),
    ["run.started", "run.paused", "run.unpaused", "run.finished"],
  );
  assert.deepEqual(Object.keys(holds[1] ?? {}), ["ts", "run", "event", "role"]);
  assert.equal(holds[1]?.role, "supervisor");
  assert.equal(holds[2]?.role, "supervisor");
  const polls = Array<number>(POLLS).fill(PAUSE_POLL_INTERVAL_MS);
  assert.deepEqual(fixture.sleeps.slice(0, POLLS + 1), [...polls, IDLE_MS]);
  assert.equal(fixture.intervals.size, 0);
});

test("a pause file that is there at the start holds the crew before the first item", async (t) => {
  const fixture = setupPausable(t, {
    scans: [[A]],
    plays: { a: worked(() => fixture.log, "a") },
  });
  fixture.file.there = true;

  await fixture.supervisor.run();

  assert.deepEqual(fixture.ran, ["a"]);
  const expected = ["run.started", "backlog.scanned", ...HOLD, "backlog.scanned", ...ITEM_RUN];
  assert.deepEqual(fixture.events().slice(0, expected.length), expected);
});

test("a pause file created and removed during one item holds nothing", async (t) => {
  const fixture = setupPausable(t, {
    scans: [[A, B]],
    plays: {
      a: worked(
        () => fixture.log,
        "a",
        () => {
          fixture.file.there = true;
          fixture.file.there = false;
        },
      ),
      b: worked(() => fixture.log, "b"),
    },
  });

  await fixture.supervisor.run();

  assert.deepEqual(fixture.events(), [
    "run.started",
    "backlog.scanned",
    ...ITEM_RUN,
    "backlog.scanned",
    ...ITEM_RUN,
    "backlog.scanned",
    "backlog.scanned",
    "run.finished",
  ]);
  assert.deepEqual(fixture.sleeps, [IDLE_MS, 3 * MINUTE]);
});

test("a pause file holds nothing while there is no item to start", async (t) => {
  const fixture = setupPausable(t, { endsAfterMinutes: 5 });
  fixture.file.there = true;

  await fixture.supervisor.run();

  assert.deepEqual(fixture.sleeps, [IDLE_MS]);
  assert.deepEqual(fixture.events(), [
    "run.started",
    "backlog.scanned",
    "heartbeat",
    "run.finished",
  ]);
});

test("a restart with a pause file holds the item in flight until the file is gone", async (t) => {
  const fixture = setupPausable(t, {
    options: { resumed: true },
    plays: { b: worked(() => fixture.log, "b") },
  });
  saveCheckpoint(fixture.checkpoints, "b", itemToJson(B));
  fixture.file.there = true;

  await fixture.supervisor.run();

  assert.deepEqual(fixture.ran, ["b"]);
  const expected = ["run.resumed", ...HOLD, ...ITEM_RUN, "backlog.scanned"];
  assert.deepEqual(fixture.events().slice(0, expected.length), expected);
});

test("a stop during a hold ends it, and the item in flight is left to the next start", async (t) => {
  const stop = new AbortController();
  const signals: AbortSignal[] = [];
  const { supervisor, checkpoints, ran, events } = setup(t, {
    options: {
      resumed: true,
      stop: stop.signal,
      paused: () => true,
      sleep: async (_ms, signal) => {
        signals.push(signal);
        stop.abort();
      },
    },
  });
  saveCheckpoint(checkpoints, "b", itemToJson(B));

  assert.deepEqual(await supervisor.run(), { status: "stopped", items: 0 });
  assert.deepEqual(ran, []);
  // The sleep of the hold is one a stop ends, and the file is still there: no `run.unpaused`.
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, true);
  assert.deepEqual(events(), ["run.resumed", "run.paused"]);
  assert.deepEqual(checkpoints.items(), ["b"]);
});

test("a hold does not outlast the end time: the run finishes with the pause file there", async (t) => {
  const { supervisor, ran, sleeps, calls, events } = setup(t, {
    scans: [[A]],
    endsAfterMinutes: 1,
    options: { paused: () => true },
  });

  assert.deepEqual(await supervisor.run(), { status: "finished", items: 0 });
  assert.deepEqual(ran, []);
  const polls = MINUTE / PAUSE_POLL_INTERVAL_MS;
  assert.deepEqual(sleeps, Array<number>(polls).fill(PAUSE_POLL_INTERVAL_MS));
  assert.deepEqual(events(), ["run.started", "backlog.scanned", "run.paused", "run.finished"]);
  assert.equal(calls.reports, 1);
});

test("the end time drains the item in flight, and the run finishes", async (t) => {
  const fixture = setup(t, {
    scans: [[A, B]],
    plays: {
      a: (drain) => {
        fixture.advance(9 * MINUTE);
        fixture.tick();
        return drain.aborted ? "interrupted" : "merged";
      },
    },
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 0 });
  assert.deepEqual(fixture.ran, ["a"]);
  assert.equal(fixture.events().at(-1), "run.finished");
  assert.equal(fixture.calls.reports, 1);
});

test("a run that is opened after its end time only closes", async (t) => {
  const { supervisor, ran, calls, events } = setup(t, { scans: [[A]], endsAfterMinutes: -5 });

  assert.deepEqual(await supervisor.run(), { status: "finished", items: 0 });
  assert.deepEqual(ran, []);
  assert.deepEqual(events(), ["run.started", "run.finished"]);
  assert.deepEqual(calls, { scans: 0, reports: 1, publishes: 1 });
});

test("an item whose run throws is recorded as failed, and the next one runs", async (t) => {
  const { supervisor, log, ledger, ran } = setup(t, {
    scans: [[A, B]],
    plays: { a: new Error("the checkpoint directory is gone") },
  });

  const result = await supervisor.run();

  assert.equal(result.items, 2);
  assert.deepEqual(ran, ["a", "b"]);
  const { ts: _ts, ...entry } = ledger.get("a") ?? { ts: "" };
  assert.deepEqual(entry, {
    item: "a",
    outcome: "failed",
    source: "todo",
    title: "Do a",
    reason: "The workflow run threw an error",
    lastError: "the checkpoint directory is gone",
  });
  const finished = log.entries().find((line) => line.event === "item.finished");
  assert.equal(finished?.item, "a");
  assert.deepEqual(finished?.detail, {
    outcome: "failed",
    error: "the checkpoint directory is gone",
  });
  assert.equal(ledger.get("b")?.outcome, "merged");
});

test("after failures in a row the supervisor waits before each next item", async (t) => {
  const items = ["a", "b", "c", "d", "e"].map((id) => item(id));
  const { supervisor, ran, sleeps } = setup(t, {
    scans: [items],
    endsAfterMinutes: 60,
    plays: { a: "failed", b: "failed", c: "failed", d: "failed", e: "needs-human" },
  });

  await supervisor.run();

  assert.equal(FAILURE_STREAK, 3);
  assert.deepEqual(ran, ["a", "b", "c", "d", "e"]);
  // One wait after the third failure and one after the fourth, neither of them longer than the
  // other; the fifth item ends the streak. Then the backlog is empty: the sleep doubles from scan
  // to scan, and the last one ends at the end time.
  assert.deepEqual(
    sleeps,
    [5, 5, 5, 10, 20, 15].map((minutes) => minutes * MINUTE),
  );
});

test("a scan that fails is logged and the backlog is scanned again", async (t) => {
  const partial: Backlog = { items: [A], failures: [{ source: "sonar", error: "503" }] };
  const { supervisor, log, ran, sleeps } = setup(t, {
    scans: [new Error("no workflow"), partial, []],
  });

  await supervisor.run();

  assert.deepEqual(ran, ["a"]);
  assert.equal(sleeps[0], IDLE_MS);
  const scanned = log.entries().filter((line) => line.event === "backlog.scanned");
  assert.equal(scanned[0]?.role, "scout");
  assert.deepEqual(scanned[0]?.detail, {
    items: 0,
    pending: 0,
    failures: [{ source: "scout", error: "no workflow" }],
  });
  assert.deepEqual(scanned[1]?.detail, {
    items: 1,
    pending: 1,
    failures: [{ source: "sonar", error: "503" }],
  });
});

test("withoutQuarantined keeps the order of the items and leaves out the quarantined ones", () => {
  const quarantined = new Set(["a", "not-in-the-backlog"]);

  assert.deepEqual(withoutQuarantined([B, A, item("c")], quarantined), [B, item("c")]);
  // The id is matched as it is written.
  assert.deepEqual(withoutQuarantined([item("A")], quarantined), [item("A")]);
  assert.deepEqual(withoutQuarantined([A], quarantined), []);
  assert.deepEqual(withoutQuarantined([A, B], new Set()), [A, B]);
});

test("a quarantined item is never taken, and every scan names it as skipped with its reason", async (t) => {
  const waits = { id: "a", reason: "Waits for a decision" };
  const reads = { count: 0 };
  const { supervisor, log, ledger, ran, sleeps } = setup(t, {
    scans: [[A, B, item("c"), item("done")]],
    options: {
      quarantine: () => {
        reads.count += 1;
        return [
          waits,
          { id: "done", reason: "Finished before it was listed" },
          { id: "gone", reason: "Not in the backlog" },
        ];
      },
    },
  });
  ledger.record({ item: "done", outcome: "merged" });

  assert.deepEqual(await supervisor.run(), { status: "finished", items: 2 });

  // The most urgent item is the quarantined one: the crew went on with the next.
  assert.deepEqual(ran, ["b", "c"]);
  assert.equal(ledger.has("a"), false);
  // The list was read once, as the run started.
  assert.equal(reads.count, 1);
  const scanned = log.entries().filter((line) => line.event === "backlog.scanned");
  // Only what the crew would have taken is skipped: not an item in the ledger, nor one no scan found.
  assert.deepEqual(scanned[0]?.detail, { items: 4, pending: 2, skipped: [waits] });
  assert.deepEqual(scanned[1]?.detail, { items: 4, pending: 1, skipped: [waits] });
  // With nothing but the quarantined item left the scan is an empty one: the crew sleeps.
  assert.deepEqual(scanned[2]?.detail, { items: 4, pending: 0, skipped: [waits] });
  assert.equal(sleeps[0], IDLE_MS);
});

test("a run without a quarantine list, or with an empty one, names no skipped item", async (t) => {
  for (const options of [{}, { quarantine: () => [] }]) {
    const { supervisor, log, ran } = setup(t, { scans: [[A]], options });

    await supervisor.run();

    assert.deepEqual(ran, ["a"]);
    const scanned = log.entries().filter((line) => line.event === "backlog.scanned");
    assert.deepEqual(scanned[0]?.detail, { items: 1, pending: 1 });
  }
});

test("a quarantine list that cannot be read stops the run before anything is logged or taken", async (t) => {
  const unreadable = new QuarantineError(
    "The quarantine list cannot be read: it is not valid JSON",
  );
  const { supervisor, ran, calls, events, checkpoints } = setup(t, {
    scans: [[A, B]],
    options: {
      resumed: true,
      quarantine: () => {
        throw unreadable;
      },
    },
  });
  saveCheckpoint(checkpoints, "b", itemToJson(B));

  await assert.rejects(supervisor.run(), unreadable);

  // Not the item in flight either, and neither a scan nor a report.
  assert.deepEqual(ran, []);
  assert.deepEqual(events(), []);
  assert.deepEqual(calls, { scans: 0, reports: 0, publishes: 0 });
  assert.deepEqual(checkpoints.items(), ["b"]);
});

test("a restart leaves an item in flight that was quarantined since, with its checkpoint", async (t) => {
  const { supervisor, checkpoints, ran, log } = setup(t, {
    scans: [[A, B]],
    options: { resumed: true, quarantine: () => [{ id: "b", reason: "Broke the build" }] },
  });
  saveCheckpoint(checkpoints, "b", itemToJson(B));

  assert.deepEqual(await supervisor.run(), { status: "finished", items: 1 });

  assert.deepEqual(ran, ["a"]);
  // It goes on from there once it is off the list.
  assert.deepEqual(checkpoints.items(), ["b"]);
  const scanned = log.entries().filter((line) => line.event === "backlog.scanned");
  assert.deepEqual(scanned[0]?.detail, {
    items: 2,
    pending: 1,
    skipped: [{ id: "b", reason: "Broke the build" }],
  });
});

test("idleDelayMs is the base after the first empty scan and doubles up to the maximum", () => {
  const base = 60 * SECOND;
  const max = 1800 * SECOND;
  const cases: readonly (readonly [base: number, max: number, emptyScans: number, ms: number])[] = [
    [base, max, 0, base],
    [base, max, 1, base],
    [base, max, 2, 2 * base],
    [base, max, 5, 16 * base],
    // The sixth sleep would be 1920 seconds.
    [base, max, 6, max],
    // A doubling that lands exactly on the maximum, and the one after it.
    [base, 32 * base, 6, 32 * base],
    [base, 32 * base, 7, 32 * base],
    // No count is too large: the sleep is the maximum, and a finite number.
    [base, max, 5000, max],
    [base, max, Number.MAX_SAFE_INTEGER, max],
    [0, max, 5000, 0],
    // A maximum below the base leaves the sleep flat at the base.
    [10 * base, 5 * base, 1, 10 * base],
    [10 * base, 5 * base, 9, 10 * base],
    [base, base, 3, base],
  ];

  for (const [baseMs, maxMs, emptyScans, ms] of cases) {
    assert.equal(idleDelayMs(baseMs, maxMs, emptyScans), ms, `${baseMs}, ${maxMs}, ${emptyScans}`);
  }
});

test("the idle sleep doubles after each empty scan, up to the maximum", async (t) => {
  const waits = [60, 120, 240, 480, 960, 1800, 1800];
  const { supervisor, sleeps, calls } = setup(t, {
    // The sleeps add up to these 91 minutes.
    endsAfterMinutes: 91,
    options: { idleSleepMs: 60 * SECOND, idleSleepMaxMs: 1800 * SECOND },
  });

  await supervisor.run();

  assert.deepEqual(
    sleeps,
    waits.map((seconds) => seconds * SECOND),
  );
  assert.equal(calls.scans, waits.length);
});

test("the idle sleep grows to the 30 minutes of the default limits when no maximum is given", async (t) => {
  assert.equal(DEFAULT_LIMITS.idleSleepMaxSeconds, 30 * 60);
  const { supervisor, sleeps } = setup(t, { endsAfterMinutes: 135 });

  await supervisor.run();

  assert.deepEqual(
    sleeps,
    [5, 10, 20, 30, 30, 30, 10].map((minutes) => minutes * MINUTE),
  );
});

test("a scan that finds an item puts the idle sleep back to its start", async (t) => {
  const { supervisor, ran, sleeps } = setup(t, {
    scans: [[], [], [A], []],
    endsAfterMinutes: 4,
    options: { idleSleepMs: 60 * SECOND, idleSleepMaxMs: 1800 * SECOND },
  });

  await supervisor.run();

  assert.deepEqual(ran, ["a"]);
  assert.deepEqual(sleeps, [60 * SECOND, 120 * SECOND, 60 * SECOND]);
});

test("a scan whose items are all in the ledger is an empty one: the idle sleep doubles", async (t) => {
  const { supervisor, ran, sleeps } = setup(t, {
    scans: [[A]],
    endsAfterMinutes: 7,
    options: { idleSleepMs: 60 * SECOND, idleSleepMaxMs: 1800 * SECOND },
  });

  await supervisor.run();

  assert.deepEqual(ran, ["a"]);
  assert.deepEqual(sleeps, [60 * SECOND, 120 * SECOND, 240 * SECOND]);
});

test("with a maximum below the idle sleep every empty scan is followed by the idle sleep", async (t) => {
  const { supervisor, sleeps } = setup(t, {
    endsAfterMinutes: 40,
    options: { idleSleepMs: 600 * SECOND, idleSleepMaxMs: 300 * SECOND },
  });

  await supervisor.run();

  assert.deepEqual(sleeps, Array<number>(4).fill(600 * SECOND));
});

/** The `detail` of each heartbeat in a log. */
function beats(log: RunLog) {
  return log
    .entries()
    .filter((line) => line.event === "heartbeat")
    .map((line) => line.detail);
}

/** A supervisor whose every sleep has one heartbeat, written before the clock moves to its end. */
function setupBeating(t: TestContext, scenario: Scenario = {}) {
  const fixture = setup(t, {
    ...scenario,
    options: {
      idleSleepMs: MINUTE,
      sleep: async (ms) => {
        fixture.sleeps.push(ms);
        fixture.tick();
        fixture.advance(ms);
      },
      ...scenario.options,
    },
  });
  return fixture;
}

test("the heartbeats of an idle sleep say when the next scan is", async (t) => {
  const fixture = setupBeating(t, { endsAfterMinutes: 4 });
  const at = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();

  await fixture.supervisor.run();

  // The clock read when the sleep began, plus the sleep: one minute, then two, then the one
  // minute that is left to the end time.
  assert.deepEqual(fixture.sleeps, [MINUTE, 2 * MINUTE, MINUTE]);
  assert.deepEqual(beats(fixture.log), [
    { nextScanAt: at(1), beat: 1 },
    { nextScanAt: at(3), beat: 2 },
    { nextScanAt: at(4), beat: 3 },
  ]);
});

test("a heartbeat names a next scan during the sleep before a rescan and at no other time", async (t) => {
  const activity = new Activity();
  const fixture = setupBeating(t, {
    scans: [[], [A, B]],
    endsAfterMinutes: 30,
    options: { heartbeatDetail: () => activity.detail(), lastStartMinutes: LAST_START },
    plays: {
      a: () => {
        activity.observe("item.started", { item: "a" });
        fixture.tick();
        activity.observe("item.finished", { item: "a" });
        // Into the last start minutes: the sleeps from here on are followed by no scan.
        fixture.advance(10 * MINUTE);
        return "merged";
      },
    },
  });

  await fixture.supervisor.run();

  assert.deepEqual(fixture.ran, ["a"]);
  assert.deepEqual(beats(fixture.log).slice(0, 4), [
    { nextScanAt: new Date(START + MINUTE).toISOString(), beat: 1 },
    { item: "a", beat: 2 },
    { beat: 3 },
    { beat: 4 },
  ]);
});

/** Writes the start of `count` Tirion runs on an item to the log, as the Coder does. */
function logTirionRuns(log: RunLog, count: number, id = "earlier"): void {
  for (let round = 0; round < count; round += 1) {
    log.append("tirion.started", {
      item: id,
      role: "coder",
      detail: { label: `round-${round}`, attempt: 1, resumed: round > 0 },
    });
  }
}

/** A play whose item takes `runs` Tirion runs, the fake Tirion, and is merged. */
function coded(log: () => RunLog, id: string, runs = 1): Play {
  return () => {
    logTirionRuns(log(), runs, id);
    return "merged";
  };
}

/** The `budget.exhausted` lines of a log. */
function exhausted(log: RunLog) {
  return log.entries().filter((line) => line.event === "budget.exhausted");
}

/** The Tirion runs of a shift in the budget tests. */
const BUDGET = 3;

test("a shift whose Tirion runs are used up takes no item and goes straight to the morning report", async (t) => {
  const fixture = setup(t, { scans: [[A, B]], options: { shiftTirionRuns: BUDGET } });
  logTirionRuns(fixture.log, BUDGET);

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 0 });
  assert.deepEqual(fixture.ran, []);
  // Not a Tirion run more than the log held, and no scan: the run closes at once.
  assert.deepEqual(fixture.events().slice(BUDGET), [
    "run.started",
    "budget.exhausted",
    "run.finished",
  ]);
  const [event] = exhausted(fixture.log);
  assert.equal(event?.role, "supervisor");
  assert.deepEqual(event?.detail, { runs: BUDGET, limit: BUDGET });
  assert.deepEqual(fixture.calls, { scans: 0, reports: 1, publishes: 1 });
  assert.deepEqual(fixture.sleeps, []);
  assert.deepEqual(fixture.ledger.entries(), []);
  assert.equal(fixture.intervals.size, 0);
});

test("a restart on a log that holds budget.exhausted does not log it a second time", async (t) => {
  const fixture = setup(t, {
    scans: [[A, B]],
    options: { shiftTirionRuns: BUDGET, resumed: true },
  });
  logTirionRuns(fixture.log, BUDGET);
  fixture.log.append("budget.exhausted", {
    role: "supervisor",
    detail: { runs: BUDGET, limit: BUDGET },
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 0 });
  assert.deepEqual(fixture.ran, []);
  assert.deepEqual(fixture.events().slice(BUDGET), [
    "budget.exhausted",
    "run.resumed",
    "run.finished",
  ]);
  assert.deepEqual(fixture.calls, { scans: 0, reports: 1, publishes: 1 });
});

test("the budget trips between two items, and the revise round of the item in flight is not cut short", async (t) => {
  const fixture = setup(t, {
    scans: [[A, B]],
    options: { shiftTirionRuns: BUDGET },
    // The first item takes a revise round: its second run is one past the budget.
    plays: { a: coded(() => fixture.log, "a", 2), b: coded(() => fixture.log, "b") },
  });
  logTirionRuns(fixture.log, BUDGET - 1);

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 1 });
  assert.deepEqual(fixture.ran, ["a"]);
  assert.equal(fixture.ledger.get("a")?.outcome, "merged");
  assert.equal(fixture.ledger.has("b"), false);
  assert.deepEqual(fixture.events().slice(BUDGET - 1), [
    "run.started",
    "backlog.scanned",
    "tirion.started",
    "tirion.started",
    "budget.exhausted",
    "run.finished",
  ]);
  assert.deepEqual(exhausted(fixture.log)[0]?.detail, { runs: BUDGET + 1, limit: BUDGET });
  assert.deepEqual(fixture.calls, { scans: 1, reports: 1, publishes: 1 });
});

test("a restart with the budget spent finishes the item in flight and takes no other", async (t) => {
  const fixture = setup(t, {
    scans: [[A, B]],
    options: { shiftTirionRuns: BUDGET, resumed: true },
    plays: { b: coded(() => fixture.log, "b") },
  });
  saveCheckpoint(fixture.checkpoints, "b", itemToJson(B));
  logTirionRuns(fixture.log, BUDGET);

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 1 });
  assert.deepEqual(fixture.ran, ["b"]);
  assert.deepEqual(fixture.events().slice(BUDGET), [
    "run.resumed",
    "tirion.started",
    "budget.exhausted",
    "run.finished",
  ]);
  assert.equal(fixture.calls.scans, 0);
});

test("a shift well below its budget works as before and logs no budget.exhausted", async (t) => {
  const fixture = setup(t, {
    scans: [[A, B]],
    options: { shiftTirionRuns: 50 },
    plays: { a: coded(() => fixture.log, "a", 2), b: coded(() => fixture.log, "b") },
  });
  logTirionRuns(fixture.log, BUDGET);

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 2 });
  assert.deepEqual(fixture.ran, ["a", "b"]);
  assert.deepEqual(fixture.events().slice(BUDGET), [
    "run.started",
    "backlog.scanned",
    "tirion.started",
    "tirion.started",
    "backlog.scanned",
    "tirion.started",
    "backlog.scanned",
    "backlog.scanned",
    "run.finished",
  ]);
  assert.deepEqual(exhausted(fixture.log), []);
  assert.deepEqual(fixture.sleeps, [IDLE_MS, 3 * MINUTE]);
  assert.deepEqual(fixture.calls, { scans: 4, reports: 1, publishes: 1 });
});

test("a shift that is given no budget has the 200 Tirion runs of the default limits", async (t) => {
  const limit = DEFAULT_LIMITS.shiftTirionRuns;
  const fixture = setup(t, {
    scans: [[A, B]],
    plays: { a: coded(() => fixture.log, "a"), b: coded(() => fixture.log, "b") },
  });
  logTirionRuns(fixture.log, limit - 1);

  await fixture.supervisor.run();

  assert.equal(limit, 200);
  assert.deepEqual(fixture.ran, ["a"]);
  assert.deepEqual(
    exhausted(fixture.log).map((line) => line.detail),
    [{ runs: limit, limit }],
  );
});

/** An item of a source, for the tests of the source limits. */
function from(source: string, id: string): BacklogItem {
  return { ...item(id), source };
}

const ISSUES = "github-issues";
const I1 = from(ISSUES, "i1");
const I2 = from(ISSUES, "i2");
const T1 = from("todo", "t1");
const T2 = from("todo", "t2");

/** Writes the start of an item to the log with its source, as the workflow does. */
function logTaken(log: RunLog, work: BacklogItem): void {
  log.append("item.started", {
    item: work.id,
    role: "supervisor",
    detail: { source: work.source, title: work.title, resumed: false },
  });
}

/** The plays of items that log their start, the fake workflow, and are merged. */
function takes(log: () => RunLog, ...items: readonly BacklogItem[]): Record<string, Play> {
  const play = (work: BacklogItem): Play => {
    return () => {
      logTaken(log(), work);
      return "merged";
    };
  };
  return Object.fromEntries(items.map((work) => [work.id, play(work)]));
}

/** The `detail` of the `source.limit_reached` lines of a log. */
function limitsReached(log: RunLog) {
  return log
    .entries()
    .filter((line) => line.event === "source.limit_reached")
    .map((line) => line.detail);
}

test("a source at its limit is skipped for the rest of the shift, and the other sources are served", async (t) => {
  const fixture = setup(t, {
    scans: [[I1, I2, T1, T2]],
    options: { sourceLimits: { [ISSUES]: 1 } },
    plays: takes(() => fixture.log, I1, I2, T1, T2),
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 3 });
  assert.deepEqual(fixture.ran, ["i1", "t1", "t2"]);
  assert.equal(fixture.ledger.has("i2"), false);
  // The second issue is held back by four scans, and the log says so once.
  assert.deepEqual(fixture.events(), [
    "run.started",
    "backlog.scanned",
    "item.started",
    "backlog.scanned",
    "source.limit_reached",
    "item.started",
    "backlog.scanned",
    "item.started",
    "backlog.scanned",
    "backlog.scanned",
    "run.finished",
  ]);
  const reached = fixture.log.entries().find((line) => line.event === "source.limit_reached");
  assert.equal(reached?.role, "supervisor");
  assert.equal(reached?.item, undefined);
  assert.deepEqual(reached?.detail, { source: ISSUES, limit: 1, taken: 1 });
  // An item its source's limit holds back is not pending: a scan with nothing else is an empty one.
  const scanned = fixture.log.entries().filter((line) => line.event === "backlog.scanned");
  assert.deepEqual(
    scanned.map((line) => line.detail),
    [
      { items: 4, pending: 4 },
      { items: 4, pending: 2 },
      { items: 4, pending: 1 },
      { items: 4, pending: 0 },
      { items: 4, pending: 0 },
    ],
  );
  assert.deepEqual(fixture.sleeps, [IDLE_MS, 3 * MINUTE]);
  assert.deepEqual(fixture.calls, { scans: 5, reports: 1, publishes: 1 });
});

test("a restart counts the items taken before it: a source at its limit takes nothing more", async (t) => {
  const fixture = setup(t, {
    scans: [[I1, I2, T1]],
    options: { sourceLimits: { [ISSUES]: 2 }, resumed: true },
    plays: takes(() => fixture.log, I1, I2, T1),
  });
  // What the process before this one took: two issues, finished or not.
  logTaken(fixture.log, from(ISSUES, "earlier-1"));
  logTaken(fixture.log, from(ISSUES, "earlier-2"));

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 1 });
  assert.deepEqual(fixture.ran, ["t1"]);
  assert.deepEqual(limitsReached(fixture.log), [{ source: ISSUES, limit: 2, taken: 2 }]);
  assert.ok(fixture.calls.scans > 2);
});

test("a restart below the limit takes what is left of it and no more", async (t) => {
  const fixture = setup(t, {
    scans: [[I1, I2, T1]],
    options: { sourceLimits: { [ISSUES]: 2 }, resumed: true },
    plays: takes(() => fixture.log, I1, I2, T1),
  });
  logTaken(fixture.log, from(ISSUES, "earlier-1"));
  // The same item started twice, as after a kill, is one item taken.
  logTaken(fixture.log, from(ISSUES, "earlier-1"));

  await fixture.supervisor.run();

  assert.deepEqual(fixture.ran, ["i1", "t1"]);
  assert.deepEqual(limitsReached(fixture.log), [{ source: ISSUES, limit: 2, taken: 2 }]);
});

test("a restart on a log that holds source.limit_reached does not log it a second time", async (t) => {
  const fixture = setup(t, {
    scans: [[I1, T1]],
    options: { sourceLimits: { [ISSUES]: 1 }, resumed: true },
    plays: takes(() => fixture.log, I1, T1),
  });
  const detail = { source: ISSUES, limit: 1, taken: 1 };
  logTaken(fixture.log, from(ISSUES, "earlier-1"));
  fixture.log.append("source.limit_reached", { role: "supervisor", detail });

  await fixture.supervisor.run();

  assert.deepEqual(fixture.ran, ["t1"]);
  assert.deepEqual(limitsReached(fixture.log), [detail]);
  assert.deepEqual(fixture.events().slice(0, 3), [
    "item.started",
    "source.limit_reached",
    "run.resumed",
  ]);
});

test("a source limit of 0 takes nothing from the source and is logged once", async (t) => {
  const fixture = setup(t, {
    scans: [[I1, T1, I2]],
    options: { sourceLimits: { [ISSUES]: 0 } },
    plays: takes(() => fixture.log, I1, I2, T1),
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 1 });
  assert.deepEqual(fixture.ran, ["t1"]);
  assert.deepEqual(limitsReached(fixture.log), [{ source: ISSUES, limit: 0, taken: 0 }]);
  assert.deepEqual(fixture.ledger.entries().length, 1);
});

test("every source at its limit leaves an empty scan: the crew sleeps and the shift goes on to its end", async (t) => {
  const fixture = setup(t, {
    scans: [[I1, T1]],
    options: { sourceLimits: { [ISSUES]: 0, todo: 0 } },
    plays: takes(() => fixture.log, I1, T1),
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 0 });
  assert.deepEqual(fixture.ran, []);
  assert.deepEqual(limitsReached(fixture.log), [
    { source: ISSUES, limit: 0, taken: 0 },
    { source: "todo", limit: 0, taken: 0 },
  ]);
  assert.deepEqual(fixture.sleeps, [IDLE_MS, 3 * MINUTE]);
  assert.deepEqual(fixture.calls, { scans: 2, reports: 1, publishes: 1 });
});

test("a shift without source limits takes every item and logs no source.limit_reached", async (t) => {
  const fixture = setup(t, {
    scans: [[I1, I2, T1]],
    plays: takes(() => fixture.log, I1, I2, T1),
  });
  // A limit for a name that is no source of the backlog limits nothing.
  const named = setup(t, {
    scans: [[I1, I2, T1]],
    options: { sourceLimits: { jira: 0 } },
    plays: takes(() => named.log, I1, I2, T1),
  });

  await fixture.supervisor.run();
  await named.supervisor.run();

  for (const shift of [fixture, named]) {
    assert.deepEqual(shift.ran, ["i1", "i2", "t1"]);
    assert.deepEqual(limitsReached(shift.log), []);
    assert.deepEqual(shift.calls, { scans: 5, reports: 1, publishes: 1 });
  }
});

test("an item a restart finds in flight is finished whatever the limit of its source", async (t) => {
  const fixture = setup(t, {
    scans: [[I2, T1]],
    options: { sourceLimits: { [ISSUES]: 1 }, resumed: true },
    plays: takes(() => fixture.log, I1, I2, T1),
  });
  saveCheckpoint(fixture.checkpoints, "i1", itemToJson(I1));
  logTaken(fixture.log, I1);

  await fixture.supervisor.run();

  // Taken before the kill and counted once: it goes on, and no other issue follows it.
  assert.deepEqual(fixture.ran, ["i1", "t1"]);
  assert.deepEqual(limitsReached(fixture.log), [{ source: ISSUES, limit: 1, taken: 1 }]);
});

/** The `run.winding_down` lines of a log. */
function windingDown(log: RunLog) {
  return log.entries().filter((line) => line.event === "run.winding_down");
}

/** The last start minutes of the tests of the window. */
const LAST_START = 20;

test("isWindingDown is true from the last start minutes before the end time on", () => {
  const end = new Date(START + 60 * MINUTE);
  const at = (ms: number) => new Date(START + ms);

  assert.equal(isWindingDown(at(0), end, LAST_START), false);
  assert.equal(isWindingDown(at(40 * MINUTE - 1), end, LAST_START), false);
  assert.equal(isWindingDown(at(40 * MINUTE), end, LAST_START), true);
  assert.equal(isWindingDown(at(50 * MINUTE), end, LAST_START), true);
  assert.equal(isWindingDown(end, end, LAST_START), true);
});

test("isWindingDown is never true with 0 minutes or without an end time", () => {
  const end = new Date(START + 60 * MINUTE);

  assert.equal(isWindingDown(new Date(end.getTime() - 1), end, 0), false);
  assert.equal(isWindingDown(end, end, 0), false);
  assert.equal(isWindingDown(new Date(START), undefined, LAST_START), false);
});

test("an item is taken before the last start minutes, and none once they have begun", async (t) => {
  const { supervisor, log, ran, sleeps, calls, events, intervals } = setup(t, {
    // A second item is there from the fourth scan on, which the window leaves no time for.
    scans: [[A], [A], [A], [A, B]],
    endsAfterMinutes: 30,
    options: { lastStartMinutes: LAST_START },
  });

  const result = await supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 1 });
  assert.deepEqual(ran, ["a"]);
  // Two empty scans, the sleep after the second twice as long and five minutes into the window,
  // then three sleeps in it and no scan.
  assert.deepEqual(sleeps, [IDLE_MS, 2 * IDLE_MS, IDLE_MS, IDLE_MS, IDLE_MS]);
  assert.deepEqual(events(), [
    "run.started",
    "backlog.scanned",
    "backlog.scanned",
    "backlog.scanned",
    "run.winding_down",
    "run.finished",
  ]);
  const [event] = windingDown(log);
  assert.equal(event?.role, "supervisor");
  assert.deepEqual(event?.detail, { lastStartMinutes: LAST_START });
  // The window is looked at before a scan: the one that follows the second sleep.
  assert.equal(event?.ts, new Date(START + 15 * MINUTE).toISOString());
  // The run ended as it always does: the Reporter, the log pushed, no timer left behind.
  assert.deepEqual(calls, { scans: 3, reports: 1, publishes: 1 });
  assert.equal(intervals.size, 0);
});

test("a run that starts in its last start minutes takes no item and idles to the end time", async (t) => {
  const { supervisor, log, ledger, ran, sleeps, calls, events } = setup(t, {
    scans: [[A, B]],
    options: { lastStartMinutes: LAST_START },
  });

  const result = await supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 0 });
  assert.deepEqual(ran, []);
  assert.deepEqual(ledger.entries(), []);
  assert.deepEqual(events(), ["run.started", "run.winding_down", "run.finished"]);
  assert.equal(windingDown(log).length, 1);
  assert.deepEqual(sleeps, [IDLE_MS, 3 * MINUTE]);
  assert.deepEqual(calls, { scans: 0, reports: 1, publishes: 1 });
});

test("the window begins exactly the last start minutes before the end time", async (t) => {
  const options = { lastStartMinutes: LAST_START };
  const onTheMinute = setup(t, { scans: [[A]], endsAfterMinutes: LAST_START, options });
  const aMinuteEarly = setup(t, { scans: [[A]], endsAfterMinutes: LAST_START + 1, options });

  await onTheMinute.supervisor.run();
  await aMinuteEarly.supervisor.run();

  assert.deepEqual(onTheMinute.ran, []);
  assert.deepEqual(aMinuteEarly.ran, ["a"]);
  assert.equal(windingDown(onTheMinute.log).length, 1);
  assert.equal(windingDown(aMinuteEarly.log).length, 1);
});

test("the item in flight when the window begins is not stopped, and no other follows it", async (t) => {
  const fixture = setup(t, {
    scans: [[A, B]],
    endsAfterMinutes: 30,
    options: { lastStartMinutes: LAST_START },
    plays: {
      a: (drain) => {
        // The window begins ten minutes in, while the item is worked on.
        fixture.advance(12 * MINUTE);
        return drain.aborted ? "interrupted" : "merged";
      },
    },
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 1 });
  assert.deepEqual(fixture.ran, ["a"]);
  assert.equal(fixture.ledger.get("a")?.outcome, "merged");
  assert.equal(fixture.ledger.has("b"), false);
  assert.deepEqual(fixture.events(), [
    "run.started",
    "backlog.scanned",
    "run.winding_down",
    "run.finished",
  ]);
  assert.deepEqual(fixture.sleeps, [IDLE_MS, IDLE_MS, IDLE_MS, 3 * MINUTE]);
});

test("with 0 last start minutes an item is taken right up to the end time", async (t) => {
  const fixture = setup(t, {
    scans: [[A, B]],
    options: { lastStartMinutes: 0 },
    plays: {
      a: () => {
        // A millisecond is left of the run.
        fixture.advance(8 * MINUTE - 1);
        return "merged";
      },
    },
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 2 });
  assert.deepEqual(fixture.ran, ["a", "b"]);
  assert.deepEqual(windingDown(fixture.log), []);
  assert.deepEqual(fixture.sleeps, [1]);
  assert.equal(fixture.events().at(-1), "run.finished");
});

test("a restart in the window finishes the item in flight and does not log run.winding_down again", async (t) => {
  const fixture = setup(t, {
    scans: [[A, B]],
    options: { lastStartMinutes: LAST_START, resumed: true },
  });
  saveCheckpoint(fixture.checkpoints, "b", itemToJson(B));
  fixture.log.append("run.winding_down", {
    role: "supervisor",
    detail: { lastStartMinutes: LAST_START },
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 1 });
  assert.deepEqual(fixture.ran, ["b"]);
  assert.deepEqual(fixture.events(), ["run.winding_down", "run.resumed", "run.finished"]);
  assert.equal(fixture.calls.scans, 0);
});

test("a shift out of Tirion runs closes at once in the window too, as it does before it", async (t) => {
  const fixture = setup(t, {
    scans: [[A, B]],
    options: { lastStartMinutes: LAST_START, shiftTirionRuns: BUDGET },
  });
  logTirionRuns(fixture.log, BUDGET);

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 0 });
  assert.deepEqual(fixture.events().slice(BUDGET), [
    "run.started",
    "budget.exhausted",
    "run.finished",
  ]);
  assert.deepEqual(fixture.sleeps, []);
});

test("a stop in the window ends its sleep and leaves the run to the next start", async (t) => {
  const stop = new AbortController();
  const { supervisor, ran, calls, events } = setup(t, {
    scans: [[A]],
    options: {
      lastStartMinutes: LAST_START,
      stop: stop.signal,
      sleep: async () => stop.abort(),
    },
  });

  assert.deepEqual(await supervisor.run(), { status: "stopped", items: 0 });
  assert.deepEqual(ran, []);
  assert.deepEqual(events(), ["run.started", "run.winding_down"]);
  assert.equal(calls.reports, 0);
});

test("the run log is pushed every 30 minutes, one push at a time, and at the end", async (t) => {
  let release = () => {};
  const published: string[] = [];
  const fixture = setup(t, {
    scans: [[A]],
    endsAfterMinutes: 45,
    options: {
      publish: () => {
        published.push(fixture.events().at(-1) ?? "");
        if (published.length > 1) return Promise.resolve();
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    },
    plays: {
      a: () => {
        fixture.advance(PUBLISH_INTERVAL_MS - 1);
        fixture.tick();
        assert.equal(published.length, 0);
        fixture.advance(1);
        fixture.tick();
        // Still pushing: the next tick starts no second push.
        fixture.advance(PUBLISH_INTERVAL_MS);
        fixture.tick();
        assert.equal(published.length, 1);
        return "merged";
      },
    },
  });

  const running = fixture.supervisor.run();
  // The run is past its end time and waits for the push under way before the last one.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(published.length, 1);
  release();
  await running;

  assert.deepEqual(published, ["heartbeat", "run.finished"]);
  assert.equal(HOUSEKEEPING_INTERVAL_MS < MINUTE, true);
});

test("a push or a report that fails is logged and does not stop the run", async (t) => {
  const { supervisor, log } = setup(t, {
    endsAfterMinutes: 1,
    options: {
      publish: () => Promise.reject(new Error("git push failed: no route")),
      report: () => Promise.reject(new Error("the model is down")),
    },
  });

  assert.equal((await supervisor.run()).status, "finished");

  const [finished, failed] = log.entries().slice(-2);
  assert.equal(finished?.event, "run.finished");
  assert.deepEqual(finished?.detail, { items: 0, reportError: "the model is down" });
  assert.equal(failed?.event, "log.publish.failed");
  assert.deepEqual(failed?.detail, { error: "git push failed: no route" });
});

/** A notifier that keeps what it is told and then does what `after` does, such as failing. */
function fakeNotifier(after: () => Promise<void> = async () => {}) {
  const told: unknown[][] = [];
  const tell = (...message: unknown[]) => {
    told.push(message);
    return after();
  };
  const notifier: RunNotifier = {
    started: (endAt) => tell("start", endAt),
    givenUp: (given) => tell("given-up", given),
    finished: (report) => tell("end", report),
  };
  return { notifier, told };
}

/** A night of three items: one is left for a human, one is merged and one throws. */
const MIXED_NIGHT: Scenario = {
  scans: [[A, B, item("c")]],
  plays: { a: "needs-human", c: new Error("the model is down") },
};

test("the notifier is told of the start, of each item left for a human and of the end, in that order", async (t) => {
  const { notifier, told } = fakeNotifier();
  const seen: string[][] = [];
  const fixture = setup(t, {
    ...MIXED_NIGHT,
    options: {
      notifier: {
        ...notifier,
        // The last message follows the report and comes before the line that ends the log.
        finished: (report) => {
          seen.push(fixture.events().slice(-1), [String(fixture.calls.reports)]);
          return notifier.finished(report);
        },
      },
    },
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 3 });
  assert.deepEqual(told, [
    ["start", "2026-12-22T20:08:00.000Z"],
    ["given-up", { id: "a", title: "Do a", reason: undefined }],
    ["end", REPORT],
  ]);
  assert.deepEqual(seen, [["backlog.scanned"], ["1"]]);
  assert.equal(fixture.events().at(-1), "run.finished");
});

test("the notifier is given the reason the ledger holds for an item left for a human", async (t) => {
  const { notifier, told } = fakeNotifier();
  const fixture = setup(t, {
    scans: [[A]],
    options: {
      notifier,
      runItem: async (work) => ({
        status: "finished",
        resumed: false,
        entry: fixture.ledger.record({
          item: work.id,
          outcome: "needs-human",
          reason: "time budget exceeded",
        }),
      }),
    },
  });

  await fixture.supervisor.run();

  assert.deepEqual(told[1], [
    "given-up",
    { id: "a", title: "Do a", reason: "time budget exceeded" },
  ]);
});

test("a process that takes a run up again does not announce its start a second time", async (t) => {
  const { notifier, told } = fakeNotifier();
  const { supervisor } = setup(t, {
    endsAfterMinutes: 1,
    options: {
      notifier,
      resumed: true,
      report: () => Promise.reject(new Error("the model is down")),
    },
  });

  await supervisor.run();

  // And a report that could not be written is no report to name.
  assert.deepEqual(told, [["end", undefined]]);
});

test("a run that is stopped posts no end message", async (t) => {
  const { notifier, told } = fakeNotifier();
  const stop = new AbortController();
  const { supervisor } = setup(t, {
    scans: [[A]],
    plays: {
      a: () => {
        stop.abort();
        return "interrupted";
      },
    },
    options: { notifier, stop: stop.signal },
  });

  assert.equal((await supervisor.run()).status, "stopped");

  assert.deepEqual(told, [["start", "2026-12-22T20:08:00.000Z"]]);
});

test("a notifier that always fails changes nothing for the run", async (t) => {
  const quiet = setup(t, MIXED_NIGHT);
  const expected = await quiet.supervisor.run();
  const outcomes = (ledger: Ledger) => ledger.entries().map((entry) => entry.outcome);

  // One that throws, which the real one never does.
  const { notifier, told } = fakeNotifier(() => Promise.reject(new Error("the webhook is down")));
  const thrown = setup(t, { ...MIXED_NIGHT, options: { notifier } });

  assert.deepEqual(await thrown.supervisor.run(), expected);
  assert.equal(told.length, 3);
  assert.deepEqual(outcomes(thrown.ledger), outcomes(quiet.ledger));
  assert.deepEqual(thrown.events(), quiet.events());
  assert.deepEqual(thrown.calls, quiet.calls);

  // And the real one on a webhook that refuses every post: each is logged, none is sent again.
  let posts = 0;
  const down = setup(t, {
    ...MIXED_NIGHT,
    options: {
      notifier: createNotifier({
        url: "https://hooks.example/secret-token",
        runId: "night-test",
        counts: () => ({ merged: 1, failed: 1, "needs-human": 1 }),
        log: (event, fields) => void down.log.append(event, fields),
        fetch: () => {
          posts += 1;
          return Promise.reject(new Error("connect ECONNREFUSED"));
        },
      }),
    },
  });

  assert.deepEqual(await down.supervisor.run(), expected);
  assert.equal(posts, 3);
  assert.deepEqual(outcomes(down.ledger), outcomes(quiet.ledger));
  const failed = down.log.entries().filter((entry) => entry.event === "notify.failed");
  assert.deepEqual(
    failed.map((entry) => [entry.detail?.kind, entry.detail?.error]),
    ["start", "given-up", "end"].map((kind) => [kind, "connect ECONNREFUSED"]),
  );
  assert.deepEqual(
    down.events().filter((event) => event !== "notify.failed"),
    quiet.events(),
  );
  assert.equal(down.events().at(-1), "run.finished");
});

test("the issue of an item left for a human is commented on after the message, with what the ledger holds", async (t) => {
  const { notifier, told } = fakeNotifier();
  const commented: unknown[][] = [];
  const givenUp = {
    outcome: "needs-human",
    reason: "Not green after 3 revise rounds: the quality gate did not pass",
    pr: "https://github.com/acme/app/pull/7",
    reviseRounds: 3,
    lastError: "finding 3",
  } as const;
  const fixture = setup(t, {
    scans: [[A, B]],
    options: {
      notifier,
      // The messages told so far say where in the run the comment is asked for.
      issueComment: async (work, end) => void commented.push([work, told.length, end]),
      runItem: async (work) => ({
        status: "finished",
        resumed: false,
        entry: fixture.ledger.record(
          work.id === "a" ? { item: "a", ...givenUp } : { item: work.id, outcome: "merged" },
        ),
      }),
    },
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 2 });
  // Once, for the item that was given up alone, after its start and given-up messages.
  assert.deepEqual(commented, [[A, 2, fixture.ledger.get("a")]]);
  assert.deepEqual(fixture.ledger.get("a"), {
    ts: "2026-12-22T20:00:00.000Z",
    item: "a",
    ...givenUp,
  });
});

test("a comment on the issue that throws changes nothing for the run", async (t) => {
  const quiet = setup(t, MIXED_NIGHT);
  const expected = await quiet.supervisor.run();
  const outcomes = (ledger: Ledger) => ledger.entries().map((entry) => entry.outcome);
  const asked: string[] = [];

  // One that throws, which the real one never does.
  const thrown = setup(t, {
    ...MIXED_NIGHT,
    options: {
      issueComment: (work) => {
        asked.push(work.id);
        return Promise.reject(new Error("GitHub is down"));
      },
    },
  });

  assert.deepEqual(await thrown.supervisor.run(), expected);
  // The item that was merged and the one that threw have no comment asked for.
  assert.deepEqual(asked, ["a"]);
  assert.deepEqual(outcomes(thrown.ledger), outcomes(quiet.ledger));
  assert.deepEqual(thrown.events(), quiet.events());
  assert.deepEqual(thrown.calls, quiet.calls);
});

test("the remote branch of an item that is merged or left for a human is deleted last, and no other", async (t) => {
  const { notifier, told } = fakeNotifier();
  const order: string[] = [];
  const fixture = setup(t, {
    ...MIXED_NIGHT,
    options: {
      notifier,
      issueComment: async (work) => void order.push(`comment ${work.id}`),
      // What the ledger and the messages hold by then says where in the run the delete is asked for.
      deleteBranch: async (work) =>
        void order.push(
          `delete ${work.id}: ${fixture.ledger.get(work.id)?.outcome}, ${told.length} told`,
        ),
    },
  });

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 3 });
  // After the ledger entry, the message and the comment; the item that failed keeps its branch.
  assert.deepEqual(order, [
    "comment a",
    "delete a: needs-human, 2 told",
    "delete b: merged, 2 told",
  ]);
  assert.equal(fixture.ledger.get("c")?.outcome, "failed");
});

test("a branch delete that throws changes nothing for the run", async (t) => {
  const quiet = setup(t, MIXED_NIGHT);
  const expected = await quiet.supervisor.run();
  const outcomes = (ledger: Ledger) => ledger.entries().map((entry) => entry.outcome);
  const asked: string[] = [];

  // One that throws, which the real one never does.
  const thrown = setup(t, {
    ...MIXED_NIGHT,
    options: {
      deleteBranch: (work) => {
        asked.push(work.id);
        return Promise.reject(new Error("GitHub is down"));
      },
    },
  });

  assert.deepEqual(await thrown.supervisor.run(), expected);
  assert.deepEqual(asked, ["a", "b"]);
  assert.deepEqual(outcomes(thrown.ledger), outcomes(quiet.ledger));
  assert.deepEqual(thrown.events(), quiet.events());
  assert.deepEqual(thrown.calls, quiet.calls);
});

const SHA = "abc1234def5678";

/** The `step.finished` of a `verify` step of an item, as the workflow logs it. */
function logVerify(log: RunLog, id: string, passed: boolean, sha?: string): void {
  log.append("step.finished", {
    item: id,
    role: "gatekeeper",
    detail: { step: "verify", status: "succeeded", passed, ...(sha === undefined ? {} : { sha }) },
  });
}

/** A verdict of the gate on an item whose one GitHub check, `lint`, was in that state on `SHA`. */
function logGate(log: RunLog, id: string, state: "passed" | "failed"): void {
  log.append(state === "passed" ? "gate.passed" : "gate.failed", {
    item: id,
    role: "gatekeeper",
    detail: { pr: 7, summary: state, sha: SHA, checks: [{ name: "lint", state, sha: SHA }] },
  });
}

/** The `check.flaky` lines of a log, without their time. */
function flakyLogged(log: RunLog) {
  return log
    .entries()
    .filter((line) => line.event === "check.flaky")
    .map(({ item: id, role, detail }) => ({ item: id, role, detail }));
}

/** A supervisor that works on item `a` alone, whose workflow run logs what `during` does. */
function setupChecked(
  t: TestContext,
  during: (log: RunLog) => void,
  options: Partial<SupervisorOptions> = {},
) {
  const lessons: Lesson[] = [];
  const fixture = setup(t, {
    scans: [[A], []],
    plays: {
      a: worked(
        () => fixture.log,
        "a",
        () => during(fixture.log),
      ),
    },
    options: { remember: async (lesson) => void lessons.push(lesson), ...options },
  });
  return { ...fixture, lessons };
}

/** The local checks of item `a` fail and then pass on `SHA`. */
function flakyVerify(log: RunLog): void {
  logVerify(log, "a", false, SHA);
  logVerify(log, "a", true, SHA);
}

const FLAKY_VERIFY = {
  item: "a",
  role: "supervisor",
  detail: { check: "verify", source: "local", sha: SHA },
};

test("local checks that fail and then pass on the same commit are logged as flaky once, with one lesson", async (t) => {
  const fixture = setupChecked(t, flakyVerify);

  const result = await fixture.supervisor.run();

  assert.deepEqual(result, { status: "finished", items: 1 });
  assert.deepEqual(flakyLogged(fixture.log), [FLAKY_VERIFY]);
  assert.equal(fixture.lessons.length, 1);
  const [lesson] = fixture.lessons;
  assert.equal(FLAKY_TAG, "flaky-check");
  assert.ok(lesson?.tags.includes(FLAKY_TAG));
  assert.match(
    String(lesson?.content),
    /^The local check "verify" is flaky: .* on commit abc1234 /,
  );
  assert.equal(fixture.ledger.get("a")?.outcome, "merged");
});

test("a GitHub check that fails and then passes on the same commit is logged as flaky under its own name", async (t) => {
  const fixture = setupChecked(t, (log) => {
    logGate(log, "a", "failed");
    logGate(log, "a", "passed");
  });

  await fixture.supervisor.run();

  assert.deepEqual(flakyLogged(fixture.log), [
    { ...FLAKY_VERIFY, detail: { check: "lint", source: "github", sha: SHA } },
  ]);
  assert.deepEqual(
    fixture.lessons.map((lesson) => lesson.tags),
    [["lesson", "flaky-check", "github"]],
  );
  assert.match(String(fixture.lessons[0]?.content), /^The GitHub check "lint" is flaky: /);
});

test("checks that changed with the commit, ran on a worktree with changes or went from pass to fail are not flaky", async (t) => {
  const plays: Record<string, (log: RunLog) => void> = {
    "another commit": (log) => {
      logVerify(log, "a", false, SHA);
      logVerify(log, "a", true, "9999999");
    },
    "a worktree with changes": (log) => {
      logVerify(log, "a", false, SHA);
      logVerify(log, "a", true);
    },
    "pass then fail": (log) => {
      logVerify(log, "a", true, SHA);
      logVerify(log, "a", false, SHA);
    },
    // A local check and a GitHub check are never matched with each other.
    "another source": (log) => {
      logVerify(log, "a", false, SHA);
      logGate(log, "a", "passed");
    },
    "a log without check results": () => {},
  };

  for (const [name, during] of Object.entries(plays)) {
    const fixture = setupChecked(t, during);

    await fixture.supervisor.run();

    assert.deepEqual(flakyLogged(fixture.log), [], name);
    assert.deepEqual(fixture.lessons, [], name);
    assert.equal(fixture.events().includes("notify.failed"), false, name);
  }
});

test("a lesson store that throws is logged and changes nothing for the item or the run", async (t) => {
  const quiet = setupChecked(t, flakyVerify);
  const expected = await quiet.supervisor.run();
  const thrown = setupChecked(t, flakyVerify, {
    remember: () => Promise.reject(new Error("the memory is read-only")),
  });

  assert.deepEqual(await thrown.supervisor.run(), expected);
  assert.deepEqual(thrown.ledger.get("a")?.outcome, quiet.ledger.get("a")?.outcome);
  assert.deepEqual(thrown.calls, quiet.calls);
  // The check is flaky whether its lesson was kept or not.
  assert.deepEqual(flakyLogged(thrown.log), [FLAKY_VERIFY]);
  const failures = thrown.log.entries().filter((line) => line.event === "notify.failed");
  assert.deepEqual(
    failures.map(({ item: id, role, detail }) => ({ item: id, role, detail })),
    [
      {
        item: "a",
        role: "supervisor",
        detail: {
          kind: "flaky-lesson",
          error: "The lesson of the flaky local check verify was not kept: the memory is read-only",
        },
      },
    ],
  );
  assert.equal(quiet.events().includes("notify.failed"), false);
});

test("without a lesson store a flaky check is logged all the same", async (t) => {
  const fixture = setup(t, {
    scans: [[A], []],
    plays: {
      a: worked(
        () => fixture.log,
        "a",
        () => flakyVerify(fixture.log),
      ),
    },
  });

  await fixture.supervisor.run();

  assert.deepEqual(flakyLogged(fixture.log), [FLAKY_VERIFY]);
});

test("a check that failed before a restart and passes after it is flaky, and is not recorded a second time", async (t) => {
  // The process before logged the fail and was killed; this one resumes the item, which passes.
  const first = setupChecked(t, (log) => logVerify(log, "a", true, SHA), { resumed: true });
  logVerify(first.log, "a", false, SHA);
  saveCheckpoint(first.checkpoints, "a", itemToJson(A));

  await first.supervisor.run();

  assert.deepEqual(flakyLogged(first.log), [FLAKY_VERIFY]);
  assert.equal(first.lessons.length, 1);

  // A log that holds the `check.flaky` of the item already: nothing is written or kept again.
  const second = setupChecked(t, flakyVerify);
  second.log.append("check.flaky", FLAKY_VERIFY as never);

  await second.supervisor.run();

  assert.deepEqual(flakyLogged(second.log), [FLAKY_VERIFY]);
  assert.deepEqual(second.lessons, []);
});

test("the flaky checks of an item that is drained or whose run throws are recorded too", async (t) => {
  const lessons: Lesson[] = [];
  const fixture = setup(t, {
    // The run of `b` throws; `a` is drained, and taken up once more before the backlog is empty.
    scans: [[B, A], [A], [A], []],
    plays: {
      a: () => {
        flakyVerify(fixture.log);
        return "interrupted";
      },
      b: () => {
        logGate(fixture.log, "b", "failed");
        logGate(fixture.log, "b", "passed");
        throw new Error("the workflow broke");
      },
    },
    options: { remember: async (lesson) => void lessons.push(lesson) },
  });

  await fixture.supervisor.run();

  assert.deepEqual(fixture.ran, ["b", "a", "a"]);
  // The check of the drained item stays recorded once, however often its run comes back.
  assert.deepEqual(flakyLogged(fixture.log), [
    { item: "b", role: "supervisor", detail: { check: "lint", source: "github", sha: SHA } },
    FLAKY_VERIFY,
  ]);
  assert.equal(lessons.length, 2);
  assert.equal(fixture.ledger.has("a"), false);
  assert.equal(fixture.ledger.get("b")?.outcome, "failed");
});

test("a run without a publisher or a Reporter still finishes", async (t) => {
  const dir = tempDir(t);
  const now = () => new Date(START);
  const log = new RunLog({ dir, runId: "night-test", now });
  const supervisor = new Supervisor({
    log,
    ledger: new Ledger({ path: join(dir, "ledger.jsonl") }),
    checkpoints: new CheckpointStore({ dir: join(dir, "checkpoints") }),
    scout: { backlog: async () => ({ items: [], failures: [] }) },
    runItem: async () => ({ status: "interrupted", resumed: false }),
    endAt: new Date(START),
    resumed: false,
    idleSleepMs: IDLE_MS,
    lastStartMinutes: DEFAULT_LIMITS.lastStartMinutes,
    now,
    timers: manualTimers().timers,
  });

  assert.deepEqual(await supervisor.run(), { status: "finished", items: 0 });
  assert.equal(existsSync(log.path), true);
});

test("heartbeats say what the crew is doing", async (t) => {
  const activity = new Activity();
  const fixture = setup(t, {
    scans: [[A]],
    options: { heartbeatDetail: () => activity.detail() },
    plays: {
      a: () => {
        activity.observe("item.started", { item: "a" });
        fixture.tick();
        activity.observe("step.started", { item: "a", detail: { step: "code" } });
        activity.observe("tirion.started", { item: "a" });
        fixture.tick();
        activity.observe("item.finished", { item: "a" });
        fixture.tick();
        return "merged";
      },
    },
  });

  await fixture.supervisor.run();

  const beats = fixture.log.entries().filter((line) => line.event === "heartbeat");
  assert.deepEqual(
    beats.map((line) => line.detail),
    [{ item: "a", beat: 1 }, { item: "a", step: "code", beat: 2 }, { beat: 3 }],
  );
});

test("a new item forgets the step of the one before it", () => {
  const activity = new Activity();

  activity.observe("step.started", { item: "a", detail: { step: "gate" } });
  activity.observe("item.started", { item: "b" });
  activity.observe("step.started", { item: "b" });

  assert.deepEqual(activity.detail(), { item: "b" });
});

test("a run log can keep the activity from what is written to it", (t) => {
  const log = new ActivityRunLog({ dir: tempDir(t), runId: "night-test" });

  log.append("run.started");
  log.append("item.started", { item: "a" });
  const entry = log.append("step.started", { item: "a", detail: { step: "verify" } });

  assert.equal(entry.event, "step.started");
  assert.deepEqual(log.activity.detail(), { item: "a", step: "verify" });
  assert.equal(log.entries().length, 3);
});

test("the wall sleep ends early when its signal fires", async () => {
  const controller = new AbortController();
  let woke = false;

  const sleeping = wallSleepUnless(3_600_000, controller.signal).then(() => {
    woke = true;
  });
  await Promise.resolve();
  assert.equal(woke, false);
  controller.abort();
  await sleeping;
  assert.equal(woke, true);
  await wallSleepUnless(3_600_000, controller.signal);
  await wallSleepUnless(0, new AbortController().signal);
});

test("the first signal asks the supervisor to stop and a second one forces the exit", () => {
  const source = new EventEmitter();
  let forced = 0;

  const stop = stopOnSignals(source, () => {
    forced += 1;
  });

  assert.deepEqual(STOP_SIGNALS, ["SIGTERM", "SIGINT"]);
  assert.equal(stop.signal.aborted, false);
  source.emit("SIGTERM");
  assert.equal(stop.signal.aborted, true);
  assert.equal(forced, 0);
  source.emit("SIGINT");
  assert.equal(forced, 1);
  stop.dispose();
  assert.equal(source.listenerCount("SIGTERM") + source.listenerCount("SIGINT"), 0);
});

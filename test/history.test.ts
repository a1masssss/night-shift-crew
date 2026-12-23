import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT_CODES } from "../src/exit-codes.ts";
import {
  CorruptLogError,
  formatRun,
  listRunLogs,
  NO_RUNS,
  parseRunLog,
  type RunSummary,
  readHistory,
  runHistory,
  summariseRun,
} from "../src/history.ts";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";
import { tempDir } from "./helpers.ts";

/** A complete run, a run whose last line a kill cut short, an empty log and a file that is no log. */
const LOGS = fileURLToPath(new URL("./fixtures/history/logs", import.meta.url));
/** One log with a line in the middle that is not JSON. */
const CORRUPT = fileURLToPath(new URL("./fixtures/history/corrupt", import.meta.url));

const COMPLETE: RunSummary = {
  runId: "night-20261220T220000Z",
  startedAt: "2026-12-20T22:00:00.000Z",
  endedAt: "2026-12-21T07:15:00.000Z",
  hoursAlive: 9.25,
  restarts: 1,
  merged: 2,
  failed: 1,
  needsHuman: 1,
};

const TRUNCATED: RunSummary = {
  runId: "night-20261221T220000Z",
  startedAt: "2026-12-21T22:00:00.000Z",
  endedAt: "2026-12-21T22:45:00.000Z",
  hoursAlive: 0.75,
  restarts: 0,
  merged: 1,
  failed: 0,
  needsHuman: 0,
};

const EMPTY: RunSummary = {
  runId: "night-20261222T220000Z",
  startedAt: null,
  endedAt: null,
  hoursAlive: 0,
  restarts: 0,
  merged: 0,
  failed: 0,
  needsHuman: 0,
};

/** Runs `history` on a directory and keeps what it printed. */
function history(runsDir: string, json?: boolean) {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = runHistory({
    runsDir,
    ...(json === undefined ? {} : { json }),
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
  });
  return { exitCode, out, err };
}

function entry(ts: string, event: RunEvent, fields: Partial<RunLogEntry> = {}): RunLogEntry {
  return { ts, run: "night-1", event, ...fields };
}

function finished(ts: string, item: string, outcome: string): RunLogEntry {
  return entry(ts, "item.finished", { item, detail: { outcome } });
}

/** A directory with one log, `night-1.jsonl`, of the given text. */
function oneLog(t: TestContext, text: string): string {
  const dir = tempDir(t);
  writeFileSync(join(dir, "night-1.jsonl"), text);
  return dir;
}

test("a complete run is one line: id, start, end, hours alive, restarts and the three counts", () => {
  const { exitCode, out, err } = history(LOGS);

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(
    out[0],
    "night-20261220T220000Z  started 2026-12-20T22:00:00.000Z  ended 2026-12-21T07:15:00.000Z" +
      "  alive 9.25 h  restarts 1  merged 2  failed 1  left for a human 1",
  );
  assert.deepEqual(err, []);
});

test("a run whose last line was cut short is summed up from its complete lines", () => {
  const { exitCode, out, err } = history(LOGS);

  assert.equal(exitCode, EXIT_CODES.OK);
  // The item whose `item.finished` was cut short is not counted, and no restart is 0 restarts.
  assert.equal(
    out[1],
    "night-20261221T220000Z  started 2026-12-21T22:00:00.000Z  ended 2026-12-21T22:45:00.000Z" +
      "  alive 0.75 h  restarts 0  merged 1  failed 0  left for a human 0",
  );
  assert.deepEqual(err, []);
});

test("a log without a line is listed with no times and zero counts", () => {
  assert.equal(
    history(LOGS).out[2],
    "night-20261222T220000Z  started -  ended -  alive 0.00 h  restarts 0  merged 0  failed 0" +
      "  left for a human 0",
  );
  assert.equal(JSON.parse(String(history(LOGS, true).out[0]))[2].startedAt, null);
  assert.deepEqual(readHistory(LOGS)[2], EMPTY);
});

test("the runs come in the order of their file names, and only .jsonl files are logs", (t) => {
  const { out } = history(LOGS);

  assert.deepEqual(
    out.map((line) => line.split("  ")[0]),
    [COMPLETE.runId, TRUNCATED.runId, EMPTY.runId],
  );
  assert.deepEqual(listRunLogs(LOGS), [
    "night-20261220T220000Z.jsonl",
    "night-20261221T220000Z.jsonl",
    "night-20261222T220000Z.jsonl",
  ]);

  // Written out of order, beside a directory that only has the name of a log.
  const dir = tempDir(t);
  for (const name of ["night-3.jsonl", "night-1.jsonl", "night-2.jsonl", "night-4.json"]) {
    writeFileSync(join(dir, name), "");
  }
  mkdirSync(join(dir, "night-0.jsonl"));
  assert.deepEqual(listRunLogs(dir), ["night-1.jsonl", "night-2.jsonl", "night-3.jsonl"]);
});

test("--json prints one array with the eight keys of each run and nothing else", () => {
  const { exitCode, out, err } = history(LOGS, true);

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(out.length, 1);
  assert.deepEqual(err, []);
  const runs: unknown[] = JSON.parse(String(out[0]));
  assert.deepEqual(runs, [COMPLETE, TRUNCATED, EMPTY]);
  for (const run of runs) {
    assert.deepEqual(Object.keys(run as object), [
      "runId",
      "startedAt",
      "endedAt",
      "hoursAlive",
      "restarts",
      "merged",
      "failed",
      "needsHuman",
    ]);
  }
});

test("a line in the middle that is not JSON is an error naming the file and the line", () => {
  for (const json of [false, true]) {
    const { exitCode, out, err } = history(CORRUPT, json);

    assert.equal(exitCode, EXIT_CODES.FAILURE);
    assert.deepEqual(err, ["Run log night-20261219T220000Z.jsonl is corrupt: line 3 is not JSON."]);
    assert.deepEqual(out, []);
  }
  assert.throws(() => readHistory(CORRUPT), CorruptLogError);
});

test("a missing or empty directory has no runs", (t) => {
  const empty = tempDir(t);

  for (const dir of [empty, join(empty, "missing")]) {
    assert.deepEqual(history(dir), { exitCode: EXIT_CODES.OK, out: [NO_RUNS], err: [] });
    assert.deepEqual(history(dir, true), { exitCode: EXIT_CODES.OK, out: ["[]"], err: [] });
  }
});

test("a directory that cannot be listed is not an empty one", (t) => {
  const file = join(tempDir(t), "runs");
  writeFileSync(file, "");

  assert.throws(() => listRunLogs(file), /ENOTDIR/);
  assert.throws(() => history(file), /ENOTDIR/);
});

test("a line cut short by a kill is tolerated before the restart that followed it", (t) => {
  const started = JSON.stringify(entry("2026-12-22T22:00:00.000Z", "run.started"));
  const resumed = JSON.stringify(entry("2026-12-22T22:30:00.000Z", "run.resumed"));
  // The writer ends a torn line with a newline before the restarted process logs its first line.
  const dir = oneLog(t, `${started}\n{"ts":"2026-12-22T22:10\n${resumed}\n`);

  assert.deepEqual(readHistory(dir), [
    {
      runId: "night-1",
      startedAt: "2026-12-22T22:00:00.000Z",
      endedAt: "2026-12-22T22:30:00.000Z",
      hoursAlive: 0.5,
      restarts: 1,
      merged: 0,
      failed: 0,
      needsHuman: 0,
    },
  ]);
});

test("the line number of a corrupt line counts the blank lines before it", () => {
  const started = JSON.stringify(entry("2026-12-22T22:00:00.000Z", "run.started"));
  const beat = JSON.stringify(entry("2026-12-22T22:01:00.000Z", "heartbeat"));

  assert.throws(
    () => parseRunLog(`${started}\n\n  \nnot json\n${beat}\n`, "night-1.jsonl"),
    new CorruptLogError("Run log night-1.jsonl is corrupt: line 4 is not JSON."),
  );
  // Two torn lines in a row: only the last one can be the work of a kill.
  assert.throws(() => parseRunLog(`${started}\n{"ts"\n{"ts"`, "night-1.jsonl"), /line 2 is not/);
  // JSON that is not a run log entry is left out, as `readRunLog` leaves it out.
  assert.deepEqual(parseRunLog(`${started}\n{"note":"x"}\n[1]\n\n${beat}`, "night-1.jsonl"), [
    JSON.parse(started),
    JSON.parse(beat),
  ]);
});

test("each item counts once, by the outcome its last item.finished states", () => {
  const run = summariseRun("night-1", [
    entry("2026-12-22T22:00:00.000Z", "run.started"),
    finished("2026-12-22T22:10:00.000Z", "todo-1", "failed"),
    finished("2026-12-22T22:20:00.000Z", "todo-1", "merged"),
    finished("2026-12-22T22:30:00.000Z", "todo-2", "needs-human"),
    finished("2026-12-22T22:40:00.000Z", "todo-3", "postponed"),
    entry("2026-12-22T22:50:00.000Z", "item.finished", { item: "todo-4" }),
    entry("2026-12-22T22:55:00.000Z", "item.finished", { detail: { outcome: "merged" } }),
    entry("2026-12-22T23:00:00.000Z", "pr.merged", {
      item: "todo-5",
      detail: { outcome: "merged" },
    }),
  ]);

  assert.deepEqual(run, {
    runId: "night-1",
    startedAt: "2026-12-22T22:00:00.000Z",
    endedAt: "2026-12-22T23:00:00.000Z",
    hoursAlive: 1,
    restarts: 0,
    merged: 1,
    failed: 0,
    needsHuman: 1,
  });
});

test("the hours alive are rounded to two decimals, and 0 without two times in order", () => {
  const hours = (start: string, end: string) =>
    summariseRun("night-1", [entry(start, "run.started"), entry(end, "heartbeat")]).hoursAlive;

  assert.equal(hours("2026-12-22T22:00:00.000Z", "2026-12-22T22:20:00.000Z"), 0.33);
  assert.equal(hours("2026-12-22T22:00:00.000Z", "2026-12-22T22:00:10.000Z"), 0);
  assert.equal(hours("2026-12-22T22:00:00.000Z", "2026-12-22T21:00:00.000Z"), 0);
  assert.equal(hours("yesterday", "2026-12-22T22:00:00.000Z"), 0);
  // The times are printed as the log stores them.
  const odd = summariseRun("night-1", [entry("yesterday", "run.started")]);
  assert.match(
    formatRun(odd),
    /^night-1 {2}started yesterday {2}ended yesterday {2}alive 0\.00 h /,
  );
});

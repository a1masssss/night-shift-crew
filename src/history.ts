import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_CODES, type ExitCode } from "./exit-codes.ts";
import { isMissingFile } from "./jsonl.ts";
import { LEDGER_OUTCOMES, type LedgerOutcome } from "./ledger.ts";
import { isRestart } from "./restarts.ts";
import { isRunLogEntry, type RunLogEntry } from "./runlog.ts";

/** How the file name of a run log ends; what comes before it is the run id. */
export const RUN_LOG_SUFFIX = ".jsonl";
/** What `history` prints when there is no run log. */
export const NO_RUNS = "No runs found.";
/** What a line shows for a time the log does not tell. */
export const NO_TIME = "-";

const HOUR_MS = 3_600_000;

/** One past run, as its log alone tells it. */
export interface RunSummary {
  /** The name of the log file without `.jsonl`. */
  readonly runId: string;
  /** The timestamp of the first line, as stored; null when the log has no line. */
  readonly startedAt: string | null;
  /** The timestamp of the last line, as stored: the last sign of life of a run still going. */
  readonly endedAt: string | null;
  /** From the first line to the last, in hours, to two decimals. */
  readonly hoursAlive: number;
  /** `run.resumed` events: the restarts the run survived. */
  readonly restarts: number;
  /** Items by the outcome their last `item.finished` states; each item counts once. */
  readonly merged: number;
  readonly failed: number;
  readonly needsHuman: number;
}

/** A run log with a line that is not JSON where no kill can have cut it short. */
export class CorruptLogError extends Error {}

/** The file names of the run logs in the directory, in order; [] when it does not exist. */
export function listRunLogs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(RUN_LOG_SUFFIX))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
}

/** What a line that is not JSON parses to. */
const TORN = Symbol("torn");

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return TORN;
  }
}

/**
 * True for what follows the last line a process wrote: nothing, or the first line of the process
 * that carried on. Only there can a kill in the middle of a write have left a line cut short.
 */
function followsKill(next: unknown): boolean {
  return next === undefined || (isRunLogEntry(next) && isRestart(next));
}

/**
 * The entries of a run log, oldest first. A line cut short by a kill is left out; any other line
 * that is not JSON is corruption, and throws a `CorruptLogError` naming the file and the line.
 */
export function parseRunLog(text: string, file: string): RunLogEntry[] {
  const lines = text
    .split("\n")
    .map((line, index) => ({ number: index + 1, line }))
    .filter(({ line }) => line.trim() !== "")
    .map(({ number, line }) => ({ number, value: parseLine(line) }));
  const corrupt = lines.find(
    (line, index) => line.value === TORN && !followsKill(lines[index + 1]?.value),
  );
  if (corrupt) {
    throw new CorruptLogError(`Run log ${file} is corrupt: line ${corrupt.number} is not JSON.`);
  }
  return lines.map((line) => line.value).filter(isRunLogEntry);
}

function isOutcome(value: unknown): value is LedgerOutcome {
  return LEDGER_OUTCOMES.includes(value as LedgerOutcome);
}

/** The outcome each item ended with, by its id: the one its last `item.finished` states. */
function finalOutcomes(entries: readonly RunLogEntry[]): Map<string, LedgerOutcome> {
  const outcomes = new Map<string, LedgerOutcome>();
  for (const { event, item, detail } of entries) {
    const outcome = detail?.outcome;
    if (event === "item.finished" && typeof item === "string" && isOutcome(outcome)) {
      outcomes.set(item, outcome);
    }
  }
  return outcomes;
}

/** The hours from one stored time to the other, to two decimals; 0 when one is not a time. */
function hoursBetween(start: string | undefined, end: string | undefined): number {
  const ms = Date.parse(end ?? "") - Date.parse(start ?? "");
  return Number.isNaN(ms) ? 0 : Math.round((Math.max(0, ms) / HOUR_MS) * 100) / 100;
}

/** Sums a run up from the entries of its log. */
export function summariseRun(runId: string, entries: readonly RunLogEntry[]): RunSummary {
  const start = entries[0]?.ts;
  const end = entries.at(-1)?.ts;
  const outcomes = [...finalOutcomes(entries).values()];
  const ended = (outcome: LedgerOutcome) => outcomes.filter((each) => each === outcome).length;
  return {
    runId,
    startedAt: start ?? null,
    endedAt: end ?? null,
    hoursAlive: hoursBetween(start, end),
    restarts: entries.filter(isRestart).length,
    merged: ended("merged"),
    failed: ended("failed"),
    needsHuman: ended("needs-human"),
  };
}

/** A run as the one line `nightshift history` prints for it. */
export function formatRun(run: RunSummary): string {
  return [
    run.runId,
    `started ${run.startedAt ?? NO_TIME}`,
    `ended ${run.endedAt ?? NO_TIME}`,
    `alive ${run.hoursAlive.toFixed(2)} h`,
    `restarts ${run.restarts}`,
    `merged ${run.merged}`,
    `failed ${run.failed}`,
    `left for a human ${run.needsHuman}`,
  ].join("  ");
}

/** One run log: a night of the crew, as its file tells it. */
export interface RunLogFile {
  /** The name of the log file without `.jsonl`. */
  readonly runId: string;
  /** The lines of the log, oldest first. */
  readonly entries: readonly RunLogEntry[];
}

/**
 * Every run log of the directory with its entries, in the order of the file names. A corrupt log
 * throws a `CorruptLogError`.
 */
export function readRunLogs(runsDir: string): RunLogFile[] {
  return listRunLogs(runsDir).map((file) => ({
    runId: file.slice(0, -RUN_LOG_SUFFIX.length),
    entries: parseRunLog(readFileSync(join(runsDir, file), "utf8"), file),
  }));
}

/**
 * The run logs of the directory, or undefined when one of them is corrupt: that log is named on
 * standard error, and the command that asked has nothing to read.
 */
export function loadRunLogs(
  runsDir: string,
  err: (line: string) => void,
): RunLogFile[] | undefined {
  try {
    return readRunLogs(runsDir);
  } catch (error) {
    if (!(error instanceof CorruptLogError)) throw error;
    err(error.message);
    return undefined;
  }
}

function summarise(log: RunLogFile): RunSummary {
  return summariseRun(log.runId, log.entries);
}

/** Every run that has a log in the directory, in the order of the file names. */
export function readHistory(runsDir: string): RunSummary[] {
  return readRunLogs(runsDir).map(summarise);
}

export interface HistoryOptions {
  /** The directory of the run logs, `runs` in production. */
  readonly runsDir: string;
  /** Prints one JSON array in place of the lines. @default false */
  readonly json?: boolean;
  /** Prints one line to standard output. */
  readonly out: (line: string) => void;
  /** Prints one line to standard error. */
  readonly err: (line: string) => void;
}

function historyLines(runs: readonly RunSummary[], json: boolean): string[] {
  if (json) return [JSON.stringify(runs)];
  return runs.length === 0 ? [NO_RUNS] : runs.map(formatRun);
}

/**
 * Lists the past runs from their logs, changing nothing, and returns the exit code. A corrupt log
 * is named on standard error and nothing is listed: `FAILURE`.
 */
export function runHistory(options: HistoryOptions): ExitCode {
  const logs = loadRunLogs(options.runsDir, options.err);
  if (!logs) return EXIT_CODES.FAILURE;
  const runs = logs.map(summarise);
  for (const line of historyLines(runs, options.json ?? false)) options.out(line);
  return EXIT_CODES.OK;
}

import { activeClock, formatDuration, type Tick } from "./duration.ts";
import type { RunLogEntry } from "./runlog.ts";

/** A step is slow when its p95 is more than this many times its median. */
export const SLOW_FACTOR = 3;

/** The percentile the table states beside the median: the 95th, by nearest rank. */
export const TAIL_PERCENTILE = 95;

/** What the last column of the table says of a slow step; the column is empty otherwise. */
export const SLOW_MARK = "slow";

const TABLE_HEAD = ["| Step | Runs | Median | p95 | Slow |", "| --- | --- | --- | --- | --- |"];

/** How long the finished runs of one step of the shift took. */
export interface StepStats {
  /** The name of the step, as the run log has it. */
  readonly step: string;
  /** The runs that were measured: the ones with a `step.started` and a `step.finished`. */
  readonly runs: number;
  /** The middle duration in milliseconds, or the mean of the two middle ones. */
  readonly medianMs: number;
  /** The 95th percentile of the durations in milliseconds, by nearest rank. */
  readonly p95Ms: number;
  /** True when the p95 is more than `SLOW_FACTOR` times the median. */
  readonly slow: boolean;
}

/** The step an item has running: its name and its start on the active clock. */
interface Running {
  readonly step: string;
  readonly start: number;
}

/** The durations of each step, by its name, in the order the names first appear in the log. */
type Samples = Map<string, number[]>;

function stepOf(entry: RunLogEntry): string | undefined {
  const step = entry.detail?.step;
  return typeof step === "string" ? step : undefined;
}

function durationsOf(samples: Samples, step: string): number[] {
  let durations = samples.get(step);
  if (!durations) {
    durations = [];
    samples.set(step, durations);
  }
  return durations;
}

/**
 * The milliseconds each finished run of a step took, by the name of the step as the log has it,
 * in the order the names first appear. A run is one `step.started` of an item and the next
 * `step.finished` of that item with the same step: its duration is the time between the two lines
 * without the time the process was down in between, from the last line before a `run.resumed` to
 * that `run.resumed`. A step that was started and never finished is no run, and neither is one
 * that a kill cut off and the restart started again: only the run that finished is measured. A
 * step that was started and has no finished run has an empty list.
 */
export function stepSamples(entries: readonly RunLogEntry[]): Samples {
  const running = new Map<string, Running>();
  const samples: Samples = new Map();
  const observe = (item: string, step: string, { entry, at }: Tick): void => {
    const durations = durationsOf(samples, step);
    if (entry.event === "step.started") {
      // A step still running was never finished: the new one takes its place.
      running.set(item, { step, start: at });
      return;
    }
    const open = running.get(item);
    if (open?.step !== step) return;
    running.delete(item);
    durations.push(Math.max(0, at - open.start));
  };
  for (const tick of activeClock(entries)) {
    const { item, event } = tick.entry;
    const step = stepOf(tick.entry);
    if (item === undefined || step === undefined) continue;
    if (event === "step.started" || event === "step.finished") observe(item, step, tick);
  }
  return samples;
}

/** The middle value of the sorted durations, or the mean of the two middle ones; 0 for none. */
function median(sorted: readonly number[]): number {
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  if (sorted.length % 2 === 1) return upper;
  return (upper + (sorted[middle - 1] ?? upper)) / 2;
}

/**
 * The percentile of the sorted durations by nearest rank: the value at position
 * `ceil(percent / 100 × n)`, counted from 1. The rank is computed on whole numbers, so no rounding
 * of a fraction moves it. 0 for no durations.
 */
function nearestRank(sorted: readonly number[], percent: number): number {
  const rank = Math.ceil((percent * sorted.length) / 100);
  return sorted[Math.max(1, rank) - 1] ?? 0;
}

/**
 * The statistics of the durations of one step, given in milliseconds and in any order. The step is
 * slow when its p95 is more than `SLOW_FACTOR` times its median: exactly that many times is not.
 */
export function summarize(step: string, durations: readonly number[]): StepStats {
  const sorted = [...durations].sort((a, b) => a - b);
  const medianMs = median(sorted);
  const p95Ms = nearestRank(sorted, TAIL_PERCENTILE);
  return { step, runs: sorted.length, medianMs, p95Ms, slow: p95Ms > SLOW_FACTOR * medianMs };
}

/**
 * The statistics of every step of the shift that has a finished run, in the order the step names
 * first appear in the log. It reads the entries alone, no clock and no file.
 */
export function stepStats(entries: readonly RunLogEntry[]): StepStats[] {
  return [...stepSamples(entries)]
    .filter(([, durations]) => durations.length > 0)
    .map(([step, durations]) => summarize(step, durations));
}

/** A step name as the cell of a table: on one line, with no `|` that would end the cell. */
function nameCell(step: string): string {
  return step.replace(/\s+/g, " ").trim().replaceAll("|", "\\|");
}

/** A step as one row of the table: its name, its runs, its median, its p95 and the slow mark. */
export function stepRow(stats: StepStats): string {
  const cells = [
    nameCell(stats.step),
    String(stats.runs),
    formatDuration(stats.medianMs),
    formatDuration(stats.p95Ms),
    stats.slow ? SLOW_MARK : "",
  ];
  return `| ${cells.join(" | ")} |`;
}

/** The table of the report as Markdown, one row per step in the order given; "" for no step. */
export function stepTable(steps: readonly StepStats[]): string {
  return steps.length === 0 ? "" : [...TABLE_HEAD, ...steps.map(stepRow)].join("\n");
}

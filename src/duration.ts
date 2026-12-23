import type { RunLogEntry } from "./runlog.ts";

const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
const MINUTE_S = 60;
const HOUR_S = 3600;

/** A run log entry with its time on the active clock, in milliseconds. */
export interface Tick {
  readonly entry: RunLogEntry;
  readonly at: number;
}

/**
 * The entries with their time on a clock that stands still while no process of the run is alive.
 * Only a `run.resumed` marks a restart: the time from the line before it to it is the downtime.
 * A long gap between any other two lines is counted, and a line whose timestamp cannot be read is
 * left out.
 */
export function activeClock(entries: readonly RunLogEntry[]): Tick[] {
  const ticks: Tick[] = [];
  let down = 0;
  let last: number | undefined;
  for (const entry of entries) {
    const at = Date.parse(entry.ts);
    if (Number.isNaN(at)) continue;
    if (entry.event === "run.resumed" && last !== undefined) down += Math.max(0, at - last);
    last = at;
    ticks.push({ entry, at: at - down });
  }
  return ticks;
}

/**
 * The milliseconds each item took, by its id: from its `item.started` to its `item.finished`,
 * without the time the process was down between a kill and the restart. An item that was started
 * again after a restart is counted from its first start, an item with several finished attempts
 * has their sum, and an item without an `item.finished` has no duration.
 */
export function itemDurations(entries: readonly RunLogEntry[]): Map<string, number> {
  const open = new Map<string, number>();
  const durations = new Map<string, number>();
  for (const { entry, at } of activeClock(entries)) {
    const { item, event } = entry;
    if (item === undefined) continue;
    const start = open.get(item);
    if (event === "item.started" && start === undefined) open.set(item, at);
    if (event === "item.finished" && start !== undefined) {
      open.delete(item);
      durations.set(item, (durations.get(item) ?? 0) + Math.max(0, at - start));
    }
  }
  return durations;
}

/** The milliseconds a finished step took, as its `step.finished` line says; 0 when it does not. */
function stepMs(entry: RunLogEntry): number {
  const ms = entry.detail?.durationMs;
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * The minutes an item was worked on: the sum of the durations of its finished steps, over every
 * round. It is read from the `step.finished` lines alone, never from the time between two lines,
 * so the time between steps and the time the process was down count for nothing. A step that was
 * started and never finished, and a line of an older log that has no duration, count as zero.
 */
export function activeMinutes(entries: readonly RunLogEntry[], item: string): number {
  let ms = 0;
  for (const entry of entries) {
    if (entry.item === item && entry.event === "step.finished") ms += stepMs(entry);
  }
  return ms / MINUTE_MS;
}

/** The durations of the given items alone, in their order; an item without one is left out. */
export function durationsOf(
  durations: ReadonlyMap<string, number>,
  items: readonly string[],
): Map<string, number> {
  const picked = new Map<string, number>();
  for (const item of items) {
    const ms = durations.get(item);
    if (ms !== undefined) picked.set(item, ms);
  }
  return picked;
}

/** The sum of the durations, in milliseconds. */
export function totalDuration(durations: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const ms of durations.values()) total += ms;
  return total;
}

/** A duration in whole seconds, rounded down: `45s`, `3m 07s`, `1h 02m 05s`. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / SECOND_MS));
  const two = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(total / HOUR_S);
  const minutes = Math.floor((total % HOUR_S) / MINUTE_S);
  const seconds = total % MINUTE_S;
  if (hours > 0) return `${hours}h ${two(minutes)}m ${two(seconds)}s`;
  if (minutes > 0) return `${minutes}m ${two(seconds)}s`;
  return `${seconds}s`;
}

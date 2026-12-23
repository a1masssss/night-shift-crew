import type { RunLogEntry } from "./runlog.ts";

/** The lines of a run log, as far as the budget reads them. */
type LoggedEvents = readonly Pick<RunLogEntry, "event">[];

/**
 * The Tirion runs in a run log: one for each `tirion.started`, which every invocation writes
 * before it starts. A first attempt, a revise round and a retry after a lost connection count
 * alike, and so does a run that failed or was killed before it finished.
 */
export function countTirionRuns(entries: LoggedEvents): number {
  return entries.filter((entry) => entry.event === "tirion.started").length;
}

/** Where a shift stands on its budget of Tirion runs (`limits.shiftTirionRuns`). */
export interface ShiftBudget {
  /** The Tirion runs the run log holds. */
  readonly runs: number;
  readonly limit: number;
  /** True once the runs have reached the limit: no new item starts. */
  readonly spent: boolean;
  /** True when the log already holds `budget.exhausted`: it is not written a second time. */
  readonly logged: boolean;
}

/**
 * The budget of a shift, read from its run log alone. Nothing is kept in memory, so a process
 * that takes the run up again finds the same count and knows whether the end was logged.
 */
export function shiftBudget(entries: LoggedEvents, limit: number): ShiftBudget {
  const runs = countTirionRuns(entries);
  return {
    runs,
    limit,
    spent: runs >= limit,
    logged: entries.some((entry) => entry.event === "budget.exhausted"),
  };
}

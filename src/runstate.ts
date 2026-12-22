import { readFileSync } from "node:fs";
import { writeFileAtomic } from "./atomic.ts";
import { resolveEndTime } from "./config.ts";
import { isMissingFile, isRecord } from "./jsonl.ts";
import { runIdFor } from "./runlog.ts";

/**
 * The content of `.nightshift/run.json`: the run the supervisor is on. A process that starts
 * while it is unfinished carries on with the same run, in the same run log, to the same end time.
 */
export interface RunState {
  readonly runId: string;
  /** When the run started, ISO 8601 UTC. */
  readonly startedAt: string;
  /** When the run stops taking work, ISO 8601 UTC. */
  readonly endAt: string;
  /** How often a process took the run up again. */
  readonly restarts: number;
  /** Set once the run is over; the next start opens a new run. */
  readonly finishedAt?: string;
}

function isRunState(value: unknown): value is RunState {
  return (
    isRecord(value) &&
    typeof value.runId === "string" &&
    typeof value.startedAt === "string" &&
    typeof value.endAt === "string" &&
    !Number.isNaN(Date.parse(value.endAt)) &&
    typeof value.restarts === "number"
  );
}

/** Keeps the run state on disk, replaced atomically. */
export class RunStateStore {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** The stored run, or undefined when there is none or the file cannot be read as one. */
  load(): RunState | undefined {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
    try {
      const value: unknown = JSON.parse(text);
      return isRunState(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  save(state: RunState): RunState {
    writeFileAtomic(this.path, `${JSON.stringify(state)}\n`);
    return state;
  }
}

export interface OpenedRun {
  readonly state: RunState;
  /** True when an unfinished run was taken up again: a restart, logged as `run.resumed`. */
  readonly resumed: boolean;
}

/**
 * Opens the run a process works on: the unfinished one when there is one, with its restart
 * counted, or else a new run that ends when the local clock next reads `endTime` (`HH:MM`).
 */
export function openRun(store: RunStateStore, endTime: string, now: Date): OpenedRun {
  const stored = store.load();
  if (stored && stored.finishedAt === undefined) {
    return { state: store.save({ ...stored, restarts: stored.restarts + 1 }), resumed: true };
  }
  const state: RunState = {
    runId: runIdFor(now),
    startedAt: now.toISOString(),
    endAt: resolveEndTime(endTime, now).toISOString(),
    restarts: 0,
  };
  return { state: store.save(state), resumed: false };
}

/** Marks the run as over, so the next start opens a new one. */
export function finishRun(store: RunStateStore, state: RunState, now: Date): RunState {
  return store.save({ ...state, finishedAt: now.toISOString() });
}

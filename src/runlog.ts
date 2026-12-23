import { join } from "node:path";
import type { JsonObject } from "@future-agi/omega-core";
import { isRecord, JsonlFile } from "./jsonl.ts";

/** Every event the crew writes to the run log. */
export const RUN_EVENTS = [
  "run.started",
  "run.resumed",
  "heartbeat",
  "item.started",
  "step.started",
  "step.finished",
  "tirion.started",
  "tirion.finished",
  "pr.opened",
  "gate.passed",
  "gate.failed",
  "pr.merged",
  "item.finished",
  "human.input.requested",
  "run.finished",
  // Beyond the events the specification lists: what the supervisor itself did.
  "backlog.scanned",
  "log.publish.failed",
  "worktree.cleanup.failed",
  // A hold by the pause file, from its start to the removal of the file.
  "run.paused",
  "run.unpaused",
  // The lock of a supervisor that is gone, taken over at the start of this one.
  "lock.recovered",
  // The Tirion runs of the shift are used up: no new item starts, and the run closes.
  "budget.exhausted",
  // The last minutes before the end time: no new item starts, and the crew idles to the end.
  "run.winding_down",
  // A source has had as many items taken as `sourceLimits` allows it in one shift.
  "source.limit_reached",
  // And the Reporter: a reading of the project's quality, and the morning report.
  "quality.measured",
  "report.written",
  // And the Gatekeeper: the summary comment of a pull request that could not be written.
  "pr.summary.failed",
  // And the notifier: a message the webhook did not take.
  "notify.failed",
  // A check that failed and then passed on the same commit, with nothing changed in between.
  "check.flaky",
] as const;

export type RunEvent = (typeof RUN_EVENTS)[number];

export const ROLES = ["supervisor", "scout", "planner", "coder", "gatekeeper", "reporter"] as const;

export type Role = (typeof ROLES)[number];

/** One line of `runs/<run-id>.jsonl`. */
export interface RunLogEntry {
  /** ISO 8601 UTC. */
  readonly ts: string;
  readonly run: string;
  readonly event: RunEvent;
  readonly item?: string;
  readonly role?: Role;
  readonly detail?: JsonObject;
}

/** The optional fields of an entry. */
export type RunLogFields = Pick<RunLogEntry, "item" | "role" | "detail">;

export interface RunLogOptions {
  /** Directory of the log file, `runs` in production. */
  readonly dir: string;
  readonly runId: string;
  /** The clock. @default the wall clock */
  readonly now?: () => Date;
}

export const HEARTBEAT_INTERVAL_MS = 60_000;

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A run id for a run that starts at `start`, for example `night-20261222T200000Z`. */
export function runIdFor(start: Date): string {
  const stamp = start
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
  return `night-${stamp}`;
}

/** True for a JSON value with the three fields every line of a run log has. */
export function isRunLogEntry(value: unknown): value is RunLogEntry {
  return (
    isRecord(value) &&
    typeof value.ts === "string" &&
    typeof value.run === "string" &&
    typeof value.event === "string"
  );
}

/** The entries of a run log file, oldest first; [] when the file does not exist. */
export function readRunLog(path: string): RunLogEntry[] {
  return new JsonlFile(path).read().filter(isRunLogEntry);
}

/** The append-only JSON Lines log of one run. A restarted process appends to the same file. */
export class RunLog {
  readonly runId: string;
  readonly path: string;
  readonly #file: JsonlFile;
  readonly #now: () => Date;

  constructor(options: RunLogOptions) {
    if (!RUN_ID_PATTERN.test(options.runId)) {
      throw new Error(`Invalid run id ${JSON.stringify(options.runId)}`);
    }
    this.runId = options.runId;
    this.path = join(options.dir, `${options.runId}.jsonl`);
    this.#file = new JsonlFile(this.path);
    this.#now = options.now ?? (() => new Date());
  }

  /** Appends one event and returns the entry as written. */
  append(event: RunEvent, fields: RunLogFields = {}): RunLogEntry {
    const entry: RunLogEntry = {
      ts: this.#now().toISOString(),
      run: this.runId,
      event,
      ...(fields.item === undefined ? {} : { item: fields.item }),
      ...(fields.role === undefined ? {} : { role: fields.role }),
      ...(fields.detail === undefined ? {} : { detail: fields.detail }),
    };
    this.#file.append(entry);
    return entry;
  }

  entries(): RunLogEntry[] {
    return readRunLog(this.path);
  }
}

/** The interval timer the heartbeat runs on; tests pass a fake. */
export interface IntervalTimers {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const systemTimers: IntervalTimers = {
  setInterval(callback, ms) {
    // Not a reason to keep the process alive: the supervisor loop is.
    return setInterval(callback, ms).unref();
  },
  clearInterval(handle) {
    clearInterval(handle as NodeJS.Timeout);
  },
};

export interface HeartbeatOptions {
  /** @default 60000 */
  readonly intervalMs?: number;
  /** @default the system timers */
  readonly timers?: IntervalTimers;
  /** Extra detail for each heartbeat, such as the current item and step. */
  readonly detail?: () => JsonObject;
}

/**
 * Appends a `heartbeat` event at every interval, numbered from 1, until the returned function is
 * called. The heartbeats are the proof that the process was alive between the other events.
 */
export function startHeartbeat(log: RunLog, options: HeartbeatOptions = {}): () => void {
  const timers = options.timers ?? systemTimers;
  let beat = 0;
  const handle = timers.setInterval(() => {
    beat += 1;
    log.append("heartbeat", { role: "supervisor", detail: { ...options.detail?.(), beat } });
  }, options.intervalMs ?? HEARTBEAT_INTERVAL_MS);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    timers.clearInterval(handle);
  };
}

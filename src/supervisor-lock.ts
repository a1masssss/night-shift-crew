import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { isRecord } from "./jsonl.ts";

/** The name of the lock file in the state directory: `.nightshift/supervisor.lock` in production. */
export const LOCK_FILE = "supervisor.lock";

/** The supervisor a lock file names: `{"pid": <number>, "startedAt": "<ISO 8601 UTC>"}`. */
export interface LockHolder {
  readonly pid: number;
  /** When that supervisor started. It is recorded and reported, and never compared with the OS. */
  readonly startedAt: string;
}

/** True while the process of a pid is alive; tests pass a fake. */
export type ProcessCheck = (pid: number) => boolean;

/** The part of `process.kill` the check uses: signal 0 sends nothing and only looks for the pid. */
export type KillProbe = (pid: number, signal: 0) => unknown;

export interface LockOptions {
  /** The lock file. */
  readonly path: string;
  /** The pid of this supervisor. */
  readonly pid: number;
  /** The clock the start time is read on. */
  readonly now: () => Date;
  readonly isAlive: ProcessCheck;
}

/**
 * What became of a start. `acquired`: there was no lock, and this supervisor has it now.
 * `recovered`: the lock was the one of a supervisor that is gone, `previous`, and was taken over.
 * `held`: another supervisor has the lock, or the file cannot be read, and nothing was changed;
 * `message` says so in words for the operator.
 */
export type LockResult =
  | { readonly status: "acquired"; readonly holder: LockHolder }
  | { readonly status: "recovered"; readonly holder: LockHolder; readonly previous: LockHolder }
  | { readonly status: "held"; readonly message: string; readonly holder?: LockHolder };

/**
 * A `ProcessCheck` on signal 0. Only "no such process" (`ESRCH`) proves a pid dead: any other
 * answer, such as `EPERM` for the process of another user, counts as alive, and a start is refused
 * rather than risked.
 */
export function processCheck(
  kill: KillProbe = (pid, signal) => process.kill(pid, signal),
): ProcessCheck {
  return (pid) => {
    try {
      kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
}

/** True for what a lock file holds: the pid of one process, never a process group, and a time. */
function isHolder(value: unknown): value is LockHolder {
  return (
    isRecord(value) &&
    typeof value.pid === "number" &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.startedAt === "string" &&
    !Number.isNaN(Date.parse(value.startedAt))
  );
}

/** The holder a lock file names, or undefined when the file is missing or is not a lock. */
function readHolder(path: string): LockHolder | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isHolder(value) ? { pid: value.pid, startedAt: value.startedAt } : undefined;
  } catch {
    return undefined;
  }
}

function lockText(holder: LockHolder): string {
  return `${JSON.stringify({ pid: holder.pid, startedAt: holder.startedAt })}\n`;
}

/**
 * Creates the lock file, and its directory, unless the file is already there: an exclusive write,
 * so of two supervisors that start together only one gets it. False when the file exists.
 */
function createLock(path: string, holder: LockHolder): boolean {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, lockText(holder), { flag: "wx", flush: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function heldMessage(path: string, holder: LockHolder): string {
  return (
    `Another supervisor is running on this checkout: pid ${holder.pid}, ` +
    `started at ${holder.startedAt}, holds ${path}. This one does not start.`
  );
}

function unreadableMessage(path: string): string {
  return (
    `${path} cannot be read as a supervisor lock, so its holder cannot be shown to be gone. ` +
    "Make sure no supervisor is running, delete the file by hand and start again."
  );
}

/**
 * Takes the supervisor lock of a checkout, so that two supervisors never write one ledger. A lock
 * whose process is alive is left as it is, and so is a file that cannot be read: what cannot be
 * proven dead is not taken over. A lock whose process is gone is replaced, and so is one with the
 * pid of this very process, which cannot be another live one (a container that starts again with
 * the same pid). Liveness is decided by the pid alone, so a pid the system gave to another process
 * counts as alive. It never ends the process: the caller acts on the result.
 */
export function acquireLock(options: LockOptions): LockResult {
  const { path, pid } = options;
  const holder: LockHolder = { pid, startedAt: options.now().toISOString() };
  if (createLock(path, holder)) return { status: "acquired", holder };
  const previous = readHolder(path);
  if (previous === undefined) return { status: "held", message: unreadableMessage(path) };
  if (previous.pid !== pid && options.isAlive(previous.pid)) {
    return { status: "held", holder: previous, message: heldMessage(path, previous) };
  }
  writeFileAtomic(path, lockText(holder));
  return { status: "recovered", holder, previous };
}

/**
 * Removes the lock at a clean exit, only while it still names this supervisor: a lock of another
 * pid is not this one's to delete, and a file that is already gone is no error. True when the
 * file was removed.
 */
export function releaseLock(options: Pick<LockOptions, "path" | "pid">): boolean {
  if (readHolder(options.path)?.pid !== options.pid) return false;
  rmSync(options.path, { force: true });
  return true;
}

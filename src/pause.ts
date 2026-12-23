import { existsSync } from "node:fs";
import { join } from "node:path";

/** The name of the pause file in the state directory: `.nightshift/PAUSE` in production. */
export const PAUSE_FILE = "PAUSE";

/** How often a held crew looks whether the pause file is gone. */
export const PAUSE_POLL_INTERVAL_MS = 5_000;

/** The two events of a hold: each is logged once. */
export type PauseEvent = "run.paused" | "run.unpaused";

/** True while the pause file is there; tests pass a fake. */
export type PauseCheck = () => boolean;

/**
 * A `PauseCheck` on the pause file of a state directory. Only its existence counts, whatever is
 * in it, and it is only looked at: creating and deleting it is the operator's part.
 */
export function pauseFileCheck(stateDir: string): PauseCheck {
  const path = join(stateDir, PAUSE_FILE);
  return () => existsSync(path);
}

export interface HoldOptions {
  readonly paused: PauseCheck;
  /** True while work may start. A hold ends when it may not: the end time, a request to stop. */
  readonly open: () => boolean;
  /** Waits between two looks at the pause file; it may end early on a request to stop. */
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (event: PauseEvent) => void;
  /** @default 5 seconds */
  readonly pollIntervalMs?: number;
}

/**
 * Holds the crew while the pause file is there: logs `run.paused` once, looks again at every
 * interval, and logs `run.unpaused` once when the file is gone. Without the file it returns at
 * once and logs nothing. A hold that ends because work may no longer start logs no
 * `run.unpaused`: the file is still there. Returns true when the crew was held.
 */
export async function holdWhilePaused(options: HoldOptions): Promise<boolean> {
  const { paused, open, sleep, log } = options;
  if (!paused()) return false;
  log("run.paused");
  const ms = options.pollIntervalMs ?? PAUSE_POLL_INTERVAL_MS;
  let held = true;
  while (held && open()) {
    await sleep(ms);
    held = paused();
  }
  if (!held) log("run.unpaused");
  return true;
}

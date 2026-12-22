import { formatDuration } from "./duration.ts";
import type { RunLogEntry } from "./runlog.ts";
import { Activity } from "./supervisor.ts";

/** What a restart states as its item, and as its step, when no item was in flight. */
export const NO_ITEM = "none";

/** What a restart states for anything the run log does not tell. */
export const UNKNOWN = "unknown";

/** One restart the run survived, as its log tells it. */
export interface Restart {
  /**
   * When the process before was last seen alive: the timestamp of the last line it logged.
   * `unknown` when the log starts with the restart.
   */
  readonly lastSeen: string;
  /** When the run resumed: the timestamp of the first line of the new process. */
  readonly resumed: string;
  /** `resumed` minus `lastSeen`, in milliseconds; none when one of them is not a time. */
  readonly gapMs?: number;
  /** The id of the item in flight, or `none`. */
  readonly item: string;
  /** The step that item last started: `unknown` when the log has none, `none` without an item. */
  readonly step: string;
}

/** True for the first line a restarted process logs: the one mark of a restart in a run log. */
export function isRestart(entry: RunLogEntry): boolean {
  return entry.event === "run.resumed";
}

function gapBetween(lastSeen: string, resumed: string): Pick<Restart, "gapMs"> {
  const gapMs = Date.parse(resumed) - Date.parse(lastSeen);
  return Number.isNaN(gapMs) ? {} : { gapMs };
}

/** The item and the step the log had in flight, the way a heartbeat and the status tell them. */
function inFlight(activity: Activity): Pick<Restart, "item" | "step"> {
  const { item, step } = activity.detail();
  if (typeof item !== "string") return { item: NO_ITEM, step: NO_ITEM };
  return { item, step: typeof step === "string" ? step : UNKNOWN };
}

/**
 * The restarts of a run, oldest first, from its log alone: one for each line `isRestart` marks.
 * The line before it is the last sign of life of the process before, and the item and step in
 * flight are the ones the lines up to it started and did not finish.
 */
export function restartTimeline(entries: readonly RunLogEntry[]): Restart[] {
  const restarts: Restart[] = [];
  const activity = new Activity();
  let lastSeen = UNKNOWN;
  for (const entry of entries) {
    if (isRestart(entry)) {
      const gap = gapBetween(lastSeen, entry.ts);
      restarts.push({ lastSeen, resumed: entry.ts, ...gap, ...inFlight(activity) });
    }
    activity.observe(entry.event, entry);
    lastSeen = entry.ts;
  }
  return restarts;
}

/** A restart as one line of the report's list. */
export function restartLine(restart: Restart): string {
  const gap = restart.gapMs === undefined ? UNKNOWN : formatDuration(restart.gapMs);
  return [
    `- Last seen ${restart.lastSeen}`,
    `resumed ${restart.resumed}`,
    `gap ${gap}`,
    `item \`${restart.item}\``,
    `step \`${restart.step}\``,
  ].join(", ");
}

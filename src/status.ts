import { LEDGER_OUTCOMES, type LedgerEntry, type LedgerOutcome } from "./ledger.ts";
import { HEARTBEAT_INTERVAL_MS, type RunLogEntry } from "./runlog.ts";
import type { RunState } from "./runstate.ts";
import { Activity } from "./supervisor.ts";

/** A run with no line in its log for this long has no live process behind it. */
export const SILENCE_MS = 2.5 * HEARTBEAT_INTERVAL_MS;

export interface StatusInput {
  /** The run on disk (`.nightshift/run.json`), when there is one. */
  readonly run: RunState | undefined;
  /** The lines of that run's log. */
  readonly entries: readonly RunLogEntry[];
  readonly ledger: readonly LedgerEntry[];
  /** Ids of the items that have a checkpoint. */
  readonly inFlight: readonly string[];
  readonly now: Date;
}

export type RunPhase = "running" | "silent" | "finished";

export interface CrewStatus {
  readonly runId: string;
  /**
   * `running`: the log has a recent line. `silent`: the run is unfinished and nothing was logged
   * for a while, so the process is down or stopped. `finished`: the run is over.
   */
  readonly phase: RunPhase;
  readonly startedAt: string;
  readonly endAt: string;
  /** `run.resumed` events: the restarts the run survived. */
  readonly restarts: number;
  /** The item in flight and the step it last started. */
  readonly item?: string;
  readonly step?: string;
  /** Items finished since the run started, by outcome. */
  readonly counts: Readonly<Record<LedgerOutcome, number>>;
  /** Items in the ledger, from every night. */
  readonly ledgerItems: number;
  readonly inFlight: readonly string[];
  readonly lastHeartbeat?: string;
  /** When the log was last written. */
  readonly lastEvent?: string;
}

function phaseOf(run: RunState, lastEvent: string | undefined, now: Date): RunPhase {
  if (run.finishedAt !== undefined) return "finished";
  const last = lastEvent === undefined ? Number.NaN : Date.parse(lastEvent);
  return now.getTime() - last <= SILENCE_MS ? "running" : "silent";
}

/** How many of the entries ended in each outcome; an outcome none ended in counts 0. */
export function countOutcomes(entries: readonly LedgerEntry[]): Record<LedgerOutcome, number> {
  const counts = Object.fromEntries(LEDGER_OUTCOMES.map((outcome) => [outcome, 0]));
  for (const entry of entries) counts[entry.outcome] = (counts[entry.outcome] ?? 0) + 1;
  return counts as Record<LedgerOutcome, number>;
}

/** The status of the run on disk, or undefined when there was never a run. */
export function readStatus(input: StatusInput): CrewStatus | undefined {
  const { run, entries, ledger } = input;
  if (!run) return undefined;
  const activity = new Activity();
  for (const entry of entries) activity.observe(entry.event, entry);
  const current = activity.detail();
  const lastHeartbeat = entries.findLast((entry) => entry.event === "heartbeat")?.ts;
  const lastEvent = entries.at(-1)?.ts;
  return {
    runId: run.runId,
    phase: phaseOf(run, lastEvent, input.now),
    startedAt: run.startedAt,
    endAt: run.endAt,
    restarts: entries.filter((entry) => entry.event === "run.resumed").length,
    ...(typeof current.item === "string" ? { item: current.item } : {}),
    ...(typeof current.step === "string" ? { step: current.step } : {}),
    // ISO 8601 UTC timestamps sort as text.
    counts: countOutcomes(ledger.filter((entry) => entry.ts >= run.startedAt)),
    ledgerItems: ledger.length,
    inFlight: input.inFlight,
    ...(lastHeartbeat === undefined ? {} : { lastHeartbeat }),
    ...(lastEvent === undefined ? {} : { lastEvent }),
  };
}

function ago(ts: string, now: Date): string {
  const seconds = Math.max(0, Math.round((now.getTime() - Date.parse(ts)) / 1000));
  if (seconds < 120) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

const PHASE_TEXT: Record<RunPhase, string> = {
  running: "running",
  silent: "not running (nothing logged lately; the next start carries on)",
  finished: "finished",
};

function currentLine(status: CrewStatus): string {
  if (status.item === undefined) return "Current item: none";
  const step = status.step === undefined ? "" : `, step ${status.step}`;
  return `Current item: ${status.item}${step}`;
}

/** The status as the lines `nightshift status` prints. */
export function formatStatus(status: CrewStatus | undefined, now: Date): string {
  if (!status) return "No run yet. Start one with: npm run nightshift -- start";
  const { counts } = status;
  const heartbeat =
    status.lastHeartbeat === undefined
      ? "none yet"
      : `${status.lastHeartbeat} (${ago(status.lastHeartbeat, now)})`;
  return [
    `Run ${status.runId}: ${PHASE_TEXT[status.phase]}`,
    `Started ${status.startedAt}, ends ${status.endAt}, restarts survived: ${status.restarts}`,
    currentLine(status),
    `This run: ${counts.merged} merged, ${counts.failed} failed, ${counts["needs-human"]} left for a human`,
    `Ledger: ${status.ledgerItems} items in all; in flight: ${status.inFlight.join(", ") || "none"}`,
    `Last heartbeat: ${heartbeat}`,
  ].join("\n");
}

/** The status as other tools read it: every key is always there, and what is unknown is null. */
export interface StatusJson {
  readonly runId: string | null;
  /** When the run ends, ISO 8601 UTC. */
  readonly endTime: string | null;
  readonly currentItem: string | null;
  readonly currentStep: string | null;
  /** Items finished since the run started, by outcome. */
  readonly counts: Readonly<Record<LedgerOutcome, number>>;
  /** ISO 8601 UTC. */
  readonly lastHeartbeat: string | null;
}

/** A stored time as ISO 8601 UTC, or null when there is none or it is not a time. */
function isoTime(ts: string | undefined): string | null {
  const time = ts === undefined ? Number.NaN : Date.parse(ts);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** The fields of the status `nightshift status --json` prints. */
export function statusJson(status: CrewStatus | undefined): StatusJson {
  return {
    runId: status?.runId ?? null,
    endTime: isoTime(status?.endAt),
    currentItem: status?.item ?? null,
    currentStep: status?.step ?? null,
    counts: status?.counts ?? countOutcomes([]),
    lastHeartbeat: isoTime(status?.lastHeartbeat),
  };
}

/** The status as the one line `nightshift status --json` prints: a JSON object. */
export function formatStatusJson(status: CrewStatus | undefined): string {
  return JSON.stringify(statusJson(status));
}

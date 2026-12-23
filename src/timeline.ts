import { isRestart } from "./restarts.ts";
import type { RunLogEntry } from "./runlog.ts";
import type { TaskStep } from "./workflow.ts";

/** One phase of the work on an item, as a row of the timeline shows it. */
export interface Phase {
  /** The step of the task workflow the phase is: what `step.started` and `step.finished` name. */
  readonly id: TaskStep;
  /** The name in the legend. */
  readonly label: string;
  /** The colour of its segments. */
  readonly colour: string;
}

/**
 * The five phases of the timeline, in the order of a run: the one table of their names, labels
 * and colours. A step of the run log that is not here (`open_pr`, `revise`, `record`) is not shown.
 */
export const PHASES = [
  { id: "plan", label: "Plan", colour: "#8250df" },
  { id: "code", label: "Code", colour: "#0969da" },
  { id: "verify", label: "Verify", colour: "#bf8700" },
  { id: "gate", label: "Gate", colour: "#1b7c83" },
  { id: "merge", label: "Merge", colour: "#1a7f37" },
] as const satisfies readonly Phase[];

export type PhaseId = (typeof PHASES)[number]["id"];

/** The phase of each step name of the run log that has one. */
const PHASE_OF_STEP: ReadonlyMap<string, PhaseId> = new Map(PHASES.map(({ id }) => [id, id]));

/** One run of a phase. Times are milliseconds since the epoch, as the log lines state them. */
export interface Segment {
  readonly phase: PhaseId;
  /** The time of the `step.started` line. */
  readonly start: number;
  /** The time of the `step.finished` line, or where the log leaves a phase it never finished. */
  readonly end: number;
  /**
   * True for a phase without a `step.finished`. It ends at the last line before the restart that
   * cut it, at the start of the phase that took its place, or at the last line of the log.
   */
  readonly open: boolean;
}

/** One item of the run with its phases, oldest first. */
export interface TimelineRow {
  readonly item: string;
  /** The title its first `item.started` states; undefined when the log has none. */
  readonly title: string | undefined;
  readonly segments: readonly Segment[];
}

/** A restart the run survived: the time of its `run.resumed` line. */
export interface RestartMarker {
  readonly at: number;
}

/** The one time axis of every row: the earliest and the latest time of the log. */
export interface Axis {
  readonly start: number;
  readonly end: number;
}

/** What the timeline page shows, derived from the run log alone. */
export interface Timeline {
  /** The run of the first line; undefined for a log without a line. */
  readonly runId: string | undefined;
  /** Undefined for a log without a line. */
  readonly axis: Axis | undefined;
  /** One row per item, in the order the items first appear. */
  readonly rows: readonly TimelineRow[];
  /** Oldest first. */
  readonly restarts: readonly RestartMarker[];
}

/** A run log entry with its time in milliseconds. */
interface Tick {
  readonly entry: RunLogEntry;
  readonly at: number;
}

/** A row while the log is read: `running` is the phase that was started and has not ended. */
interface DraftRow {
  readonly item: string;
  title: string | undefined;
  readonly segments: Segment[];
  running: Pick<Segment, "phase" | "start"> | undefined;
}

type Rows = Map<string, DraftRow>;

/** The entries with their times; a line whose timestamp cannot be read is left out. */
function timed(entries: readonly RunLogEntry[]): Tick[] {
  return entries
    .map((entry) => ({ entry, at: Date.parse(entry.ts) }))
    .filter(({ at }) => !Number.isNaN(at));
}

function axisOf(first: Tick, ticks: readonly Tick[]): Axis {
  let start = first.at;
  let end = first.at;
  for (const { at } of ticks) {
    start = Math.min(start, at);
    end = Math.max(end, at);
  }
  return { start, end };
}

function phaseOf(entry: RunLogEntry): PhaseId | undefined {
  const step = entry.detail?.step;
  return typeof step === "string" ? PHASE_OF_STEP.get(step) : undefined;
}

/** Ends the phase the row has running, when it has one. A segment never ends before it starts. */
function close(row: DraftRow, at: number, open: boolean): void {
  const { running } = row;
  if (!running) return;
  row.segments.push({ ...running, end: Math.max(running.start, at), open });
  row.running = undefined;
}

/** Ends every running phase as one the log never finished. */
function cutAll(rows: Rows, at: number): void {
  for (const row of rows.values()) close(row, at, true);
}

type Observe = (row: DraftRow, tick: Tick) => void;

const nameRow: Observe = (row, { entry }) => {
  const title = entry.detail?.title;
  row.title ??= typeof title === "string" ? title : undefined;
};

const startPhase: Observe = (row, tick) => {
  const phase = phaseOf(tick.entry);
  if (!phase) return;
  // A phase still running was never finished: the new one takes its place.
  close(row, tick.at, true);
  row.running = { phase, start: tick.at };
};

const finishPhase: Observe = (row, tick) => {
  if (row.running?.phase === phaseOf(tick.entry)) close(row, tick.at, false);
};

/** What each event of an item does to its row; any other event only makes the row appear. */
const ITEM_EVENTS: ReadonlyMap<string, Observe> = new Map([
  ["item.started", nameRow],
  ["step.started", startPhase],
  ["step.finished", finishPhase],
]);

function rowOf(rows: Rows, item: string): DraftRow {
  let row = rows.get(item);
  if (!row) {
    row = { item, title: undefined, segments: [], running: undefined };
    rows.set(item, row);
  }
  return row;
}

function observeItem(rows: Rows, tick: Tick): void {
  const { item, event } = tick.entry;
  if (typeof item !== "string") return;
  ITEM_EVENTS.get(event)?.(rowOf(rows, item), tick);
}

const EMPTY_TIMELINE: Timeline = { runId: undefined, axis: undefined, rows: [], restarts: [] };

/**
 * The timeline of a run, from the entries of its log alone: one row per item with a segment for
 * each run of a phase, from its `step.started` to its `step.finished`, and one marker for each
 * restart (`isRestart`). A restart ends the phases that were running at the last line before it,
 * and the end of the log ends the rest at its last line: both kinds are marked open. Steps that
 * are no phase are ignored. It reads no clock and no file, so the same log gives the same timeline.
 */
export function buildTimeline(entries: readonly RunLogEntry[]): Timeline {
  const ticks = timed(entries);
  const [first] = ticks;
  if (!first) return EMPTY_TIMELINE;
  const axis = axisOf(first, ticks);
  const rows: Rows = new Map();
  const restarts: RestartMarker[] = [];
  let lastSeen = first.at;
  for (const tick of ticks) {
    if (isRestart(tick.entry)) {
      cutAll(rows, lastSeen);
      restarts.push({ at: tick.at });
    }
    observeItem(rows, tick);
    lastSeen = tick.at;
  }
  cutAll(rows, axis.end);
  return {
    runId: first.entry.run,
    axis,
    rows: [...rows.values()].map(({ item, title, segments }) => ({ item, title, segments })),
    restarts,
  };
}

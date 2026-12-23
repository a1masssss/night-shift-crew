import type { SourceLimits } from "./config.ts";
import type { BacklogItem } from "./item.ts";
import type { RunEvent, RunLogEntry } from "./runlog.ts";

/** The lines of a run log, as far as the limits of the sources read them. */
type LoggedEntries = readonly Pick<RunLogEntry, "run" | "event" | "item" | "detail">[];

/** One line of a run log that names a source in its `detail`. */
interface SourceLine {
  readonly source: string;
  readonly item: string | undefined;
}

/** The ids of the items taken in a shift, by the source of each. */
export type TakenItems = ReadonlyMap<string, ReadonlySet<string>>;

/** A source that is at its limit: what `source.limit_reached` says of it. */
export interface LimitReached {
  readonly source: string;
  /** The `sourceLimits` entry of the source. */
  readonly limit: number;
  /** The distinct items of the source the shift has taken. */
  readonly taken: number;
}

/** What the limits of the sources leave of the items of a scan. */
export interface LimitedItems {
  /** The items that may be taken, in the order they were given. */
  readonly open: BacklogItem[];
  /** The sources that held an item back and have no `source.limit_reached` in the log yet. */
  readonly reached: LimitReached[];
}

/**
 * The lines of one event in the log of the shift `runId`, each with the source its `detail`
 * names. The run log of a shift is the file of its run id, and every line carries that id: a line
 * of another run is left out, and so is one without a source.
 */
function sourceLines(entries: LoggedEntries, runId: string, event: RunEvent): SourceLine[] {
  return entries.flatMap((entry) => {
    const source = entry.detail?.source;
    if (entry.run !== runId || entry.event !== event || typeof source !== "string") return [];
    return [{ source, item: entry.item }];
  });
}

/**
 * The items the shift has taken, by source: one for each item id an `item.started` of the run
 * names, however the item ended. An item that was started twice, as after a restart, is one item.
 * Read from the run log alone, so a process that takes the run up again finds the same items.
 */
export function takenItems(entries: LoggedEntries, runId: string): TakenItems {
  const taken = new Map<string, Set<string>>();
  for (const { source, item } of sourceLines(entries, runId, "item.started")) {
    if (item === undefined) continue;
    taken.set(source, (taken.get(source) ?? new Set<string>()).add(item));
  }
  return taken;
}

/** How many distinct items of the source the shift has taken. */
export function takenCount(taken: TakenItems, source: string): number {
  return taken.get(source)?.size ?? 0;
}

/** The limit of the source, or undefined for a source `sourceLimits` does not name. */
function limitOf(limits: SourceLimits, source: string): number | undefined {
  return Object.hasOwn(limits, source) ? limits[source] : undefined;
}

/**
 * True once the shift has taken as many items of the source as its limit allows. A source without
 * a limit is never at one, and a limit of 0 is reached before the first item.
 */
export function atLimit(limits: SourceLimits, taken: TakenItems, source: string): boolean {
  const limit = limitOf(limits, source);
  return limit !== undefined && takenCount(taken, source) >= limit;
}

/** True when the log of the shift already holds `source.limit_reached` for the source. */
export function limitLogged(entries: LoggedEntries, runId: string, source: string): boolean {
  return sourceLines(entries, runId, "source.limit_reached").some((line) => line.source === source);
}

/**
 * True for an item the limit of its source holds back. An item the shift has taken before is not
 * held back: taking it up again adds no item to the count.
 */
function heldBack(item: BacklogItem, limits: SourceLimits, taken: TakenItems): boolean {
  if (taken.get(item.source)?.has(item.id)) return false;
  return atLimit(limits, taken, item.source);
}

/**
 * Applies `sourceLimits` to the items of a scan: the items of a source at its limit are left out,
 * and each such source whose `source.limit_reached` is not in the log yet is named, in the order
 * of its first item. Everything is read from the entries of the shift's run log.
 */
export function applySourceLimits(
  items: readonly BacklogItem[],
  limits: SourceLimits,
  entries: LoggedEntries,
  runId: string,
): LimitedItems {
  const taken = takenItems(entries, runId);
  const held = new Set<string>();
  const open = items.filter((item) => {
    if (!heldBack(item, limits, taken)) return true;
    held.add(item.source);
    return false;
  });
  const reached = [...held]
    .filter((source) => !limitLogged(entries, runId, source))
    .map((source) => ({
      source,
      limit: limits[source] as number,
      taken: takenCount(taken, source),
    }));
  return { open, reached };
}

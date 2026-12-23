import type { BacklogItem } from "./item.ts";
import type { Ledger } from "./ledger.ts";
import type { SourceFailure } from "./scout/scout.ts";
import { type BacklogSource, pendingItems, withoutQuarantined } from "./supervisor.ts";

/** What a dry run prints when the crew would take no item. */
export const NOTHING_TO_TAKE = "Nothing to take: no backlog item is left for the crew.";

/**
 * One line for each item, numbered from 1 in the order given, with its id, source, priority and
 * title. Without an item, the one line that says so.
 */
export function formatDryRun(items: readonly BacklogItem[]): string[] {
  if (items.length === 0) return [NOTHING_TO_TAKE];
  return items.map(
    (item, index) =>
      `${index + 1}. ${item.id}  [${item.source}, priority ${item.priority}]  ${item.title}`,
  );
}

/** What a dry run found: the lines to print and the sources that could not be scanned. */
export interface DryRun {
  readonly lines: readonly string[];
  readonly failures: readonly SourceFailure[];
}

/**
 * Scans the backlog once and lists what `start` would take, in its order: the items that are
 * neither in the ledger nor among the quarantined ids. It only reads: the ledger is asked what is
 * finished, and nothing is run, logged or recorded.
 */
export async function dryRun(
  scout: BacklogSource,
  ledger: Pick<Ledger, "has">,
  quarantined: Pick<ReadonlySet<string>, "has"> = new Set(),
): Promise<DryRun> {
  const backlog = await scout.backlog();
  const taken = withoutQuarantined(pendingItems(backlog, ledger), quarantined);
  return { lines: formatDryRun(taken), failures: backlog.failures };
}

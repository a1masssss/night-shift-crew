import type { BacklogItem } from "./item.ts";
import type { LedgerEntry } from "./ledger.ts";

/** How many earlier items one brief is written with, at most. */
export const SIMILAR_ITEMS_LIMIT = 3;

/** A word of a title counts from this many characters on. */
export const MIN_WORD_CHARS = 4;

const SECTION_INTRO = "Similar items merged earlier, with the files each one changed:";

/** The words two titles can share: lower case, letters and digits only, each one once. */
export function titleWords(title: string): string[] {
  const words = title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= MIN_WORD_CHARS);
  return [...new Set(words)];
}

/** A merged entry that has a file history to offer; an older line has none. */
function hasHistory(entry: LedgerEntry): boolean {
  return (
    entry.outcome === "merged" && Array.isArray(entry.changedFiles) && entry.changedFiles.length > 0
  );
}

/** How many of the words the title of an entry has. */
function sharedWords(words: ReadonlySet<string>, entry: LedgerEntry): number {
  return titleWords(entry.title ?? "").filter((word) => words.has(word)).length;
}

/**
 * The merged entries whose titles share a word with the item's, at most three: the most shared
 * words first, and of two with as many the one merged last. The item's own entry is left out, and
 * so is an entry without changed files.
 */
export function similarItems(
  item: Pick<BacklogItem, "id" | "title">,
  entries: readonly LedgerEntry[],
): LedgerEntry[] {
  const words = new Set(titleWords(item.title));
  // The ledger is oldest first: reversed, the later of two lines with one timestamp leads.
  return entries
    .filter((entry) => entry.item !== item.id && hasHistory(entry))
    .map((entry) => ({ entry, shared: sharedWords(words, entry) }))
    .filter((ranked) => ranked.shared > 0)
    .toReversed()
    .toSorted((a, b) => b.shared - a.shared || b.entry.ts.localeCompare(a.entry.ts))
    .slice(0, SIMILAR_ITEMS_LIMIT)
    .map((ranked) => ranked.entry);
}

/** A title on one line, as the first line of its list. */
function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * The entries as one section of the Planner's prompt: each title, then its files in full. Empty
 * when there is no entry.
 */
export function formatSimilarItems(entries: readonly LedgerEntry[]): string {
  if (entries.length === 0) return "";
  const lines = entries.flatMap((entry) => [
    `- ${oneLine(entry.title ?? entry.item)}`,
    ...(entry.changedFiles ?? []).map((file) => `  - ${file}`),
  ]);
  return [SECTION_INTRO, ...lines].join("\n");
}

/** The section on the earlier items like this one, or an empty string when the ledger has none. */
export function similarItemsSection(
  item: Pick<BacklogItem, "id" | "title">,
  entries: readonly LedgerEntry[],
): string {
  return formatSimilarItems(similarItems(item, entries));
}

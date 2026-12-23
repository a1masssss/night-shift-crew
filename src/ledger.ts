import type { JsonObject } from "@future-agi/omega-core";
import { isRecord, JsonlFile } from "./jsonl.ts";

export const LEDGER_OUTCOMES = ["merged", "failed", "needs-human"] as const;

export type LedgerOutcome = (typeof LEDGER_OUTCOMES)[number];

/** One line of `.nightshift/ledger.jsonl`: how a backlog item ended. */
export interface LedgerEntry {
  /** When the item finished, ISO 8601 UTC. */
  readonly ts: string;
  /** The backlog item's stable id. */
  readonly item: string;
  readonly outcome: LedgerOutcome;
  /** The work source the item came from. */
  readonly source?: string;
  readonly title?: string;
  /** URL of the pull request, when one was opened. */
  readonly pr?: string;
  /** What changed, for the morning report. */
  readonly summary?: string;
  /** Why the item failed or needs a human. */
  readonly reason?: string;
  /** The last error seen before giving up. */
  readonly lastError?: string;
  /** Revise rounds used. */
  readonly reviseRounds?: number;
  /** Anything else worth keeping, such as the quality gate result. */
  readonly detail?: JsonObject;
  /**
   * The files a merged item changed, as git names them from the root of the repository. Lines
   * written before the field existed do not have it.
   */
  readonly changedFiles?: readonly string[];
}

/** What a caller records; the ledger adds the timestamp. */
export type LedgerRecord = Omit<LedgerEntry, "ts">;

export interface LedgerOptions {
  /** Path of the ledger file, `.nightshift/ledger.jsonl` in production. */
  readonly path: string;
  /** The clock. @default the wall clock */
  readonly now?: () => Date;
}

function isLedgerEntry(value: unknown): value is LedgerEntry {
  return (
    isRecord(value) &&
    typeof value.ts === "string" &&
    typeof value.item === "string" &&
    LEDGER_OUTCOMES.includes(value.outcome as LedgerOutcome)
  );
}

/**
 * The append-only record of finished items. An item in the ledger is never run again, so
 * `record` is idempotent by item id: the step that writes it can run twice after a crash and
 * the ledger still holds exactly one entry per item.
 *
 * One process writes the ledger; the entries are read from disk once, on first use.
 */
export class Ledger {
  readonly path: string;
  readonly #file: JsonlFile;
  readonly #now: () => Date;
  #byItem: Map<string, LedgerEntry> | undefined;

  constructor(options: LedgerOptions) {
    this.path = options.path;
    this.#file = new JsonlFile(options.path);
    this.#now = options.now ?? (() => new Date());
  }

  has(item: string): boolean {
    return this.#load().has(item);
  }

  get(item: string): LedgerEntry | undefined {
    return this.#load().get(item);
  }

  /** Every entry, oldest first. */
  entries(): LedgerEntry[] {
    return [...this.#load().values()];
  }

  /**
   * Appends the outcome of an item and returns its entry. When the item is already in the
   * ledger nothing is written and the existing entry is returned.
   */
  record(record: LedgerRecord): LedgerEntry {
    if (record.item === "") throw new Error("A ledger entry needs an item id");
    const byItem = this.#load();
    const existing = byItem.get(record.item);
    if (existing) return existing;
    const entry: LedgerEntry = { ts: this.#now().toISOString(), ...record };
    this.#file.append(entry);
    byItem.set(entry.item, entry);
    return entry;
  }

  #load(): Map<string, LedgerEntry> {
    if (this.#byItem) return this.#byItem;
    const byItem = new Map<string, LedgerEntry>();
    for (const entry of this.#file.read().filter(isLedgerEntry)) {
      // The first entry wins, as it would have when `record` refused the second.
      if (!byItem.has(entry.item)) byItem.set(entry.item, entry);
    }
    this.#byItem = byItem;
    return byItem;
  }
}

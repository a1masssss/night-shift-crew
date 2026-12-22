import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "./jsonl.ts";

/**
 * The end of a result file's name. `TirionWorker.run` writes `<label>-<attempt>.result.json` for
 * each run, next to a session export, `<label>-<attempt>.session.json`, that is not read here.
 */
export const RESULT_FILE_SUFFIX = ".result.json";

/** The tokens one Tirion run used. */
export interface TokenCount {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** What Tirion used for one item, or for a whole shift. */
export interface TirionUsage extends TokenCount {
  /** Runs with a result file that could be read. */
  readonly runs: number;
  /** Result files that could not be read: their runs and tokens are missing from the sums. */
  readonly skipped: number;
}

/** Reads the usage of an item, by its id. It never throws. */
export type UsageReader = (item: string) => TirionUsage;

export const NO_USAGE: TirionUsage = { runs: 0, inputTokens: 0, outputTokens: 0, skipped: 0 };

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The tokens of the run a `result-json` document is of: its `usage.turn`. The `usage.session`
 * beside it counts the whole session, which a later run of the item continues, so a sum of those
 * would count a run twice. Undefined when the text is not such a document.
 */
export function parseTirionUsage(text: string): TokenCount | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const turn = isRecord(value) && isRecord(value.usage) ? value.usage.turn : undefined;
  if (!isRecord(turn)) return undefined;
  const inputTokens = tokenCount(turn.input_tokens);
  const outputTokens = tokenCount(turn.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  return { inputTokens, outputTokens };
}

/** The sum of the usages; no usage at all for none. */
export function sumUsage(usages: Iterable<TirionUsage>): TirionUsage {
  let total = NO_USAGE;
  for (const usage of usages) {
    total = {
      runs: total.runs + usage.runs,
      inputTokens: total.inputTokens + usage.inputTokens,
      outputTokens: total.outputTokens + usage.outputTokens,
      skipped: total.skipped + usage.skipped,
    };
  }
  return total;
}

/** The evidence directory of an item, as `TirionWorker.evidencePath` names it. */
export function itemEvidenceDir(evidenceDir: string, item: string): string {
  return join(evidenceDir, encodeURIComponent(item));
}

/** The names of the result files in a directory; none when it is missing or cannot be listed. */
function resultFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(RESULT_FILE_SUFFIX));
  } catch {
    return [];
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** One run from a result file that states its tokens, one skipped file from any other. */
function fileUsage(path: string): TirionUsage {
  const tokens = parseTirionUsage(readText(path) ?? "");
  return tokens ? { ...NO_USAGE, ...tokens, runs: 1 } : { ...NO_USAGE, skipped: 1 };
}

/**
 * What Tirion used for an item: the sum over the result files under `<evidenceDir>/<item-id>/`.
 * An item without that directory, or without a result file in it, used nothing.
 */
export function readItemUsage(evidenceDir: string, item: string): TirionUsage {
  const dir = itemEvidenceDir(evidenceDir, item);
  return sumUsage(resultFiles(dir).map((name) => fileUsage(join(dir, name))));
}

/** The usage of each of the items, by its id, in their order. */
export function usageOf(items: readonly string[], read: UsageReader): Map<string, TirionUsage> {
  return new Map(items.map((item) => [item, read(item)]));
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** A usage as text: `2 runs, 1200 input tokens, 340 output tokens`, with a note on skipped files. */
export function formatUsage(usage: TirionUsage): string {
  const note = usage.skipped === 0 ? "" : ` (${counted(usage.skipped, "result file")} unreadable)`;
  return `${counted(usage.runs, "run")}, ${usage.inputTokens} input tokens, ${usage.outputTokens} output tokens${note}`;
}

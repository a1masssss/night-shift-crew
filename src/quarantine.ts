import { readFileSync } from "node:fs";
import { writeFileAtomic } from "./atomic.ts";
import { EXIT_CODES, type ExitCode } from "./exit-codes.ts";
import { isMissingFile, isRecord } from "./jsonl.ts";
import type { RunEvent, RunLogEntry } from "./runlog.ts";

/** The name of the quarantine list in the state directory: `.nightshift/quarantine.json`. */
export const QUARANTINE_FILE = "quarantine.json";

/** The flag of `quarantine add` that states why the crew must not take the item. */
export const REASON_FLAG = "--reason";

export const QUARANTINE_USAGE = [
  `Usage: npm run nightshift -- quarantine add <item-id> ${REASON_FLAG} <text>`,
  "       npm run nightshift -- quarantine remove <item-id>",
  "       npm run nightshift -- quarantine list",
].join("\n");

/** What `quarantine list` prints for a list without an entry. */
export const NO_QUARANTINED = "No quarantined items.";

/** The run log event whose detail names the quarantined items a scan left out. */
export const SKIPPED_EVENT: RunEvent = "backlog.scanned";

/** An item the crew must not take, and why. */
export interface QuarantineEntry {
  /** The id of the work item, exactly as the backlog has it, such as `github-issue-73`. */
  readonly id: string;
  readonly reason: string;
}

/** The quarantine list is there and cannot be used: it is not JSON, or not a list of entries. */
export class QuarantineError extends Error {}

function isEntry(value: unknown): value is QuarantineEntry {
  return isRecord(value) && typeof value.id === "string" && typeof value.reason === "string";
}

/** The entries in the order of their ids, each with its two fields and no other. */
function sorted(entries: readonly QuarantineEntry[]): QuarantineEntry[] {
  return entries.map(({ id, reason }) => ({ id, reason })).sort((a, b) => a.id.localeCompare(b.id));
}

/** The entries a text of the file states; it throws the reason when the text states none. */
function parseQuarantine(text: string): QuarantineEntry[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("it is not valid JSON");
  }
  if (!Array.isArray(value)) throw new Error("it is not a JSON array");
  const bad = value.findIndex((entry) => !isEntry(entry));
  if (bad >= 0) throw new Error(`entry ${bad + 1} is not { "id": string, "reason": string }`);
  return sorted(value);
}

/**
 * The quarantine list of a file, in the order of the ids; none when the file does not exist. A
 * file that is there and is not a list of entries is a `QuarantineError` that names it: a list
 * that cannot be read is never taken for an empty one.
 */
export function readQuarantine(path: string): QuarantineEntry[] {
  try {
    return parseQuarantine(readFileSync(path, "utf8"));
  } catch (error) {
    if (isMissingFile(error)) return [];
    const why = error instanceof Error ? error.message : String(error);
    throw new QuarantineError(`The quarantine list ${path} cannot be read: ${why}`);
  }
}

/** Replaces the list in one step, sorted by id: two spaces of indent and a newline at the end. */
export function writeQuarantine(path: string, entries: readonly QuarantineEntry[]): void {
  writeFileAtomic(path, `${JSON.stringify(sorted(entries), null, 2)}\n`);
}

/** The reason of each quarantined item, by its id. */
export function quarantineReasons(entries: readonly QuarantineEntry[]): Map<string, string> {
  return new Map(entries.map((entry) => [entry.id, entry.reason]));
}

/** The quarantined items among the ones given, each with its reason, in the order given. */
export function quarantinedAmong(
  items: readonly { readonly id: string }[],
  reasons: ReadonlyMap<string, string>,
): QuarantineEntry[] {
  return items.flatMap(({ id }) => {
    const reason = reasons.get(id);
    return reason === undefined ? [] : [{ id, reason }];
  });
}

/** The quarantined items one scan left out, as its line of the run log names them. */
function skippedBy(entry: RunLogEntry): QuarantineEntry[] {
  const skipped: unknown = entry.event === SKIPPED_EVENT ? entry.detail?.skipped : undefined;
  return Array.isArray(skipped) ? skipped.filter(isEntry) : [];
}

/**
 * The quarantined items the scans of a run log left out: each once, with the reason of the last
 * scan that named it, in the order of the ids.
 */
export function skippedItems(entries: readonly RunLogEntry[]): QuarantineEntry[] {
  return sorted([...quarantineReasons(entries.flatMap(skippedBy))].map(toEntry));
}

function toEntry([id, reason]: readonly [string, string]): QuarantineEntry {
  return { id, reason };
}

export interface QuarantineCommandOptions {
  /** What followed the command: `add`, `remove` or `list`, then its arguments. */
  readonly args: readonly string[];
  /** The file of the list, `.nightshift/quarantine.json` in production. */
  readonly path: string;
  /** Prints one line to standard output. */
  readonly out: (line: string) => void;
  /** Prints one line to standard error. */
  readonly err: (line: string) => void;
}

/** What a subcommand was asked: the item and the reason, each "" when the line has none. */
interface Request {
  readonly id: string;
  readonly reason: string;
}

/** A subcommand and what must follow its name. */
interface Subcommand {
  readonly run: (
    options: QuarantineCommandOptions,
    entries: readonly QuarantineEntry[],
    request: Request,
  ) => ExitCode;
  /** True when one item id must follow, false when none may. */
  readonly takesId: boolean;
  /** True when `--reason` must be given, false when it may not. */
  readonly takesReason: boolean;
}

/** The words after a subcommand: the ones that are no flag, and the value of `--reason`. */
interface Words {
  readonly ids: readonly string[];
  readonly reason: string | undefined;
}

/** Undefined for a flag that is not `--reason`, and for `--reason` twice or without a value. */
function wordsOf(args: readonly string[]): Words | undefined {
  const ids: string[] = [];
  let reason: string | undefined;
  const rest = [...args];
  for (let word = rest.shift(); word !== undefined; word = rest.shift()) {
    if (word === REASON_FLAG) {
      const value = rest.shift();
      if (reason !== undefined || value === undefined) return undefined;
      reason = value;
    } else if (word.startsWith("-")) {
      return undefined;
    } else {
      ids.push(word);
    }
  }
  return { ids, reason };
}

/** A text on one line, as the list keeps a reason and prints it. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** What the line asks of the subcommand, or undefined when it is not a line of that subcommand. */
function requestOf(args: readonly string[], subcommand: Subcommand): Request | undefined {
  const words = wordsOf(args);
  if (!words) return undefined;
  const [id = "", ...extra] = words.ids;
  const reason = oneLine(words.reason ?? "");
  const idFits = subcommand.takesId
    ? id.trim() !== "" && extra.length === 0
    : words.ids.length === 0;
  const reasonFits = subcommand.takesReason ? reason !== "" : words.reason === undefined;
  return idFits && reasonFits ? { id, reason } : undefined;
}

function failure(options: QuarantineCommandOptions, message: string): ExitCode {
  options.err(message);
  return EXIT_CODES.FAILURE;
}

/** `quarantine add`: adds the item with its reason. An item the list holds keeps its reason. */
function add(
  options: QuarantineCommandOptions,
  entries: readonly QuarantineEntry[],
  request: Request,
): ExitCode {
  if (entries.some((entry) => entry.id === request.id)) {
    return failure(options, `${request.id} is already quarantined; nothing was changed.`);
  }
  writeQuarantine(options.path, [...entries, request]);
  options.out(`Quarantined ${request.id}.`);
  return EXIT_CODES.OK;
}

/** `quarantine remove`: takes the item off the list. */
function remove(
  options: QuarantineCommandOptions,
  entries: readonly QuarantineEntry[],
  request: Request,
): ExitCode {
  const kept = entries.filter((entry) => entry.id !== request.id);
  if (kept.length === entries.length) {
    return failure(options, `${request.id} is not quarantined; nothing was changed.`);
  }
  writeQuarantine(options.path, kept);
  options.out(`Removed ${request.id} from the quarantine list.`);
  return EXIT_CODES.OK;
}

/** `quarantine list`: one line per entry, the id, a tab and the reason. It only reads. */
function list(options: QuarantineCommandOptions, entries: readonly QuarantineEntry[]): ExitCode {
  if (entries.length === 0) options.out(NO_QUARANTINED);
  for (const entry of entries) options.out(`${entry.id}\t${oneLine(entry.reason)}`);
  return EXIT_CODES.OK;
}

const SUBCOMMANDS = new Map<string, Subcommand>([
  ["add", { run: add, takesId: true, takesReason: true }],
  ["remove", { run: remove, takesId: true, takesReason: false }],
  ["list", { run: list, takesId: false, takesReason: false }],
]);

/**
 * `quarantine add`, `quarantine remove` and `quarantine list`: changes or prints the list of the
 * items the crew must not take, and returns the exit code. Every failure is `FAILURE` with the
 * file as it was: the usage on standard error for a missing or unknown subcommand, a missing item
 * id, a missing or blank `--reason` and any other argument; one line that says why for an item
 * that is already on the list, one that is not on it, and a list that cannot be read.
 */
export function runQuarantineCommand(options: QuarantineCommandOptions): ExitCode {
  const [name = "", ...rest] = options.args;
  const chosen = SUBCOMMANDS.get(name);
  const request = chosen && requestOf(rest, chosen);
  if (!chosen || !request) return failure(options, QUARANTINE_USAGE);
  try {
    return chosen.run(options, readQuarantine(options.path), request);
  } catch (error) {
    if (!(error instanceof QuarantineError)) throw error;
    return failure(options, error.message);
  }
}

import type { MemoryRecord } from "@future-agi/omega-memory";
import { DRY_RUN_FLAG, JSON_FLAG } from "./cli-flags.ts";
import { EXIT_CODES, type ExitCode } from "./exit-codes.ts";

/** The flag of `memory list` that keeps the lessons carrying one tag. */
export const TAG_FLAG = "--tag";

/** The flag of `memory prune` that states the age, in days, past which a lesson is removed. */
export const OLDER_THAN_FLAG = "--older-than";

export const MEMORY_USAGE = [
  `Usage: npm run nightshift -- memory list [${TAG_FLAG} <t>] [${JSON_FLAG}]`,
  `       npm run nightshift -- memory prune ${OLDER_THAN_FLAG} <days> [${DRY_RUN_FLAG}]`,
].join("\n");

/** What a line shows for a lesson whose stored date cannot be read as one. */
export const UNDATED = "undated";

const DAY_MS = 86_400_000;

/** A lesson, as far as this command reads it. */
export type StoredLesson = Pick<MemoryRecord, "id" | "createdAt" | "tags" | "content">;

/** The crew's memory, as far as this command uses it (`CrewMemory`). */
export interface LessonStore {
  /** Every lesson kept, oldest first. */
  lessons(): Promise<readonly StoredLesson[]>;
  /** Removes one lesson by its id. True when it is gone. */
  forget(id: string): Promise<boolean>;
}

export interface MemoryCommandOptions {
  /** What followed the command: `list` or `prune`, then its flags. */
  readonly args: readonly string[];
  readonly memory: LessonStore;
  /** The time the age of a lesson is measured from. */
  readonly now: () => Date;
  /** Prints one line to standard output. */
  readonly out: (line: string) => void;
  /** Prints one line to standard error. */
  readonly err: (line: string) => void;
}

/** One lesson of `memory list`: the keys of its JSON, in this order. */
export interface LessonRow {
  readonly id: string;
  /** When the lesson was written, as stored. */
  readonly date: string;
  readonly tags: readonly string[];
  /** The first line of the lesson's text, whole. */
  readonly firstLine: string;
}

/** The flags a subcommand was given: the ones that stand alone, and the values of the others. */
interface Flags {
  readonly switches: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, string>;
}

/** A subcommand and the flags that may follow its name. */
interface Subcommand {
  readonly run: (options: MemoryCommandOptions, flags: Flags) => Promise<ExitCode>;
  /** The flags that stand alone. */
  readonly switches: readonly string[];
  /** The flags a value follows. */
  readonly valued: readonly string[];
}

/**
 * The flags among the arguments, or undefined when an argument is no flag of the subcommand, a
 * flag is given twice or a value is missing.
 */
function parseFlags(args: readonly string[], allowed: Subcommand): Flags | undefined {
  const switches = new Set<string>();
  const values = new Map<string, string>();
  const rest = [...args];
  for (let flag = rest.shift(); flag !== undefined; flag = rest.shift()) {
    if (switches.has(flag) || values.has(flag)) return undefined;
    if (allowed.switches.includes(flag)) {
      switches.add(flag);
      continue;
    }
    const value = allowed.valued.includes(flag) ? rest.shift() : undefined;
    if (value === undefined) return undefined;
    values.set(flag, value);
  }
  return { switches, values };
}

function firstLineOf(content: string): string {
  const end = content.search(/\r?\n/);
  return end < 0 ? content : content.slice(0, end);
}

function rowOf(lesson: StoredLesson): LessonRow {
  return {
    id: lesson.id,
    date: lesson.createdAt,
    tags: lesson.tags,
    firstLine: firstLineOf(lesson.content),
  };
}

/** The day of a stored date as `YYYY-MM-DD`, in UTC. */
function dayOf(date: string): string {
  const time = Date.parse(date);
  return Number.isNaN(time) ? UNDATED : new Date(time).toISOString().slice(0, 10);
}

/** A lesson on one line: id, day, tags and first line. */
export function formatLesson(row: LessonRow): string {
  return `${row.id}  ${dayOf(row.date)}  ${row.tags.join(",")}  ${row.firstLine}`;
}

/** `memory list`: the lessons, oldest first, as lines or as one JSON array. It only reads. */
async function list(options: MemoryCommandOptions, flags: Flags): Promise<ExitCode> {
  const tag = flags.values.get(TAG_FLAG);
  const kept = await options.memory.lessons();
  const rows = kept.filter((lesson) => tag === undefined || lesson.tags.includes(tag)).map(rowOf);
  if (flags.switches.has(JSON_FLAG)) options.out(JSON.stringify(rows));
  else for (const row of rows) options.out(formatLesson(row));
  return EXIT_CODES.OK;
}

/** The days `--older-than` states, or undefined when it is not a whole number above zero. */
function daysOf(text: string | undefined): number | undefined {
  const days = /^\d+$/.test(text ?? "") ? Number(text) : 0;
  return Number.isSafeInteger(days) && days > 0 ? days : undefined;
}

/**
 * The lessons written more than `days` times 24 hours before `now`. One written exactly that long
 * ago is not among them, and neither is one whose date cannot be read: it compares as not older.
 */
export function olderThan(
  lessons: readonly StoredLesson[],
  days: number,
  now: Date,
): StoredLesson[] {
  const cutoff = now.getTime() - days * DAY_MS;
  return lessons.filter((lesson) => Date.parse(lesson.createdAt) < cutoff);
}

function pruneSummary(count: number, days: number, dryRun: boolean): string {
  const what = `${count} lesson${count === 1 ? "" : "s"} older than ${days} day${days === 1 ? "" : "s"}`;
  return dryRun ? `Dry run: would remove ${what}; nothing was removed.` : `Removed ${what}.`;
}

/**
 * `memory prune`: removes the lessons older than `--older-than` days and prints each one, then
 * how many. With `--dry-run` it prints the same lessons as ones it would remove and removes none.
 * A lesson the memory did not remove, such as one already gone, is not printed or counted.
 */
async function prune(options: MemoryCommandOptions, flags: Flags): Promise<ExitCode> {
  const days = daysOf(flags.values.get(OLDER_THAN_FLAG));
  if (days === undefined) return usageError(options);
  const dryRun = flags.switches.has(DRY_RUN_FLAG);
  let count = 0;
  for (const lesson of olderThan(await options.memory.lessons(), days, options.now())) {
    if (!dryRun && !(await options.memory.forget(lesson.id))) continue;
    count += 1;
    const row = rowOf(lesson);
    const verb = dryRun ? "Would remove" : "Removed";
    options.out(`${verb}  ${row.id}  ${dayOf(row.date)}  ${row.firstLine}`);
  }
  options.out(pruneSummary(count, days, dryRun));
  return EXIT_CODES.OK;
}

function usageError(options: MemoryCommandOptions): ExitCode {
  options.err(MEMORY_USAGE);
  return EXIT_CODES.USAGE;
}

const SUBCOMMANDS = new Map<string, Subcommand>([
  ["list", { run: list, switches: [JSON_FLAG], valued: [TAG_FLAG] }],
  ["prune", { run: prune, switches: [DRY_RUN_FLAG], valued: [OLDER_THAN_FLAG] }],
]);

/** Every flag of the subcommands, each once: what a completion script offers after `memory`. */
export const MEMORY_FLAGS: readonly string[] = [
  ...new Set([...SUBCOMMANDS.values()].flatMap((sub) => [...sub.switches, ...sub.valued])),
];

/**
 * `memory list` and `memory prune`: lists the lessons the crew keeps, or removes the old ones,
 * and returns the exit code. An unknown or missing subcommand, a flag that is not one of the
 * subcommand's and a bad `--older-than` are the usage on standard error and `USAGE`, with nothing
 * removed.
 */
export async function runMemoryCommand(options: MemoryCommandOptions): Promise<ExitCode> {
  const [name = "", ...rest] = options.args;
  const chosen = SUBCOMMANDS.get(name);
  const flags = chosen && parseFlags(rest, chosen);
  if (!chosen || !flags) return usageError(options);
  return chosen.run(options, flags);
}

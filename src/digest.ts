import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { formatDuration } from "./duration.ts";
import { EXIT_CODES, type ExitCode } from "./exit-codes.ts";
import { loadRunLogs, type RunLogFile, type RunSummary, summariseRun } from "./history.ts";
import { Ledger, type LedgerEntry } from "./ledger.ts";
import type { RunLogEntry } from "./runlog.ts";
import { countOutcomes } from "./status.ts";

/** The flag that states how many days back the digest looks. */
export const DAYS_FLAG = "--days";

/** The days of a digest without the flag: a week. */
export const DEFAULT_DAYS = 7;

/** The most days a digest looks back: ten years. */
export const MAX_DAYS = 3650;

export const DIGEST_USAGE = `Usage: npm run nightshift -- digest [${DAYS_FLAG} <n>]`;

/** The most steps the digest lists as the slowest. */
export const SLOWEST_STEPS = 10;

/** What a group is called when its items state no reason. */
export const NO_REASON = "no reason recorded";

/** What the source of an item is called when its ledger line states none. */
export const UNKNOWN_SOURCE = "unknown";

/** What each section says when the window has nothing for it. */
export const NO_NIGHTS = "No run logged a line in these days.";
export const NO_REASONS = "No item was given up.";
export const NO_STEPS = "No finished step states how long it took.";
export const NO_SOURCES = "No item reached the ledger.";

const DAY_MS = 86_400_000;

/** The days a digest covers: the `days` times 24 hours that end at `now`. */
export interface DigestWindow {
  /** A whole number above zero. */
  readonly days: number;
  readonly now: Date;
}

/** The items one night ended, by outcome, as the lines of its log in the window state them. */
export type NightCounts = Pick<RunSummary, "runId" | "merged" | "failed" | "needsHuman">;

/** The items that did not merge for one reason. */
export interface ReasonGroup {
  /** The reason of their ledger lines, on one line. */
  readonly reason: string;
  /** Their ids, in the order of the ledger. */
  readonly items: readonly string[];
}

/** One finished run of a step and the time it took. */
export interface SlowStep {
  readonly step: string;
  readonly item: string;
  /** The run whose log has the step. */
  readonly runId: string;
  readonly durationMs: number;
}

/** What one work source produced: the items of it that reached the ledger, by outcome. */
export interface SourceWork {
  readonly source: string;
  readonly items: number;
  readonly merged: number;
  readonly failed: number;
  readonly needsHuman: number;
}

/** The facts of a digest: what the run logs and the ledger state for the window, and no more. */
export interface Digest {
  /** The day of `now` in UTC, `YYYY-MM-DD`: the date in the name of the file. */
  readonly date: string;
  readonly days: number;
  /** The two ends of the window, ISO 8601 UTC. */
  readonly from: string;
  readonly to: string;
  /** The runs with a line in the window, in the order given. */
  readonly nights: readonly NightCounts[];
  /** The largest group first, and of two as large the one whose reason sorts first. */
  readonly reasons: readonly ReasonGroup[];
  /** The slowest first, `SLOWEST_STEPS` at most. */
  readonly slowestSteps: readonly SlowStep[];
  /** The source with the most items first, then the most merged, then by name. */
  readonly sources: readonly SourceWork[];
}

/** Says whether a stored time is in the window. */
type InWindow = (ts: string) => boolean;

/** The window with both ends in it; a time that cannot be read is in no window. */
function windowOf(from: number, to: number): InWindow {
  return (ts) => {
    const at = Date.parse(ts);
    return at >= from && at <= to;
  };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The order of two texts by their code units: the same on every machine, unlike a locale's. */
function byText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** The values by their key, the keys in the order their first value came. */
function groupBy<T>(values: readonly T[], keyOf: (value: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const key = keyOf(value);
    groups.set(key, [...(groups.get(key) ?? []), value]);
  }
  return groups;
}

/** One line for each run that logged in the window, counted on its lines of the window alone. */
function nightsOf(runs: readonly RunLogFile[], inWindow: InWindow): NightCounts[] {
  const nights: NightCounts[] = [];
  for (const run of runs) {
    const entries = run.entries.filter((entry) => inWindow(entry.ts));
    if (entries.length === 0) continue;
    const { runId, merged, failed, needsHuman } = summariseRun(run.runId, entries);
    nights.push({ runId, merged, failed, needsHuman });
  }
  return nights;
}

function reasonsOf(unmerged: readonly LedgerEntry[]): ReasonGroup[] {
  const groups = groupBy(unmerged, (entry) => oneLine(entry.reason ?? "") || NO_REASON);
  return [...groups]
    .map(([reason, entries]) => ({ reason, items: entries.map((entry) => entry.item) }))
    .sort((a, b) => b.items.length - a.items.length || byText(a.reason, b.reason));
}

/** The step a `step.finished` line states with a duration above zero; nothing for any other line. */
function timedStep(runId: string, entry: RunLogEntry): SlowStep[] {
  const { item, detail } = entry;
  const step = detail?.step;
  const durationMs = detail?.durationMs;
  if (entry.event !== "step.finished" || typeof item !== "string" || typeof step !== "string") {
    return [];
  }
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) return [];
  return [{ step, item, runId, durationMs }];
}

/** The slowest steps of the window; of two as slow, the one that comes first in the logs. */
function slowestOf(runs: readonly RunLogFile[], inWindow: InWindow): SlowStep[] {
  return runs
    .flatMap((run) =>
      run.entries
        .filter((entry) => inWindow(entry.ts))
        .flatMap((entry) => timedStep(run.runId, entry)),
    )
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, SLOWEST_STEPS);
}

function sourcesOf(finished: readonly LedgerEntry[]): SourceWork[] {
  const groups = groupBy(finished, (entry) => oneLine(entry.source ?? "") || UNKNOWN_SOURCE);
  return [...groups]
    .map(([source, entries]) => {
      const counts = countOutcomes(entries);
      return {
        source,
        items: entries.length,
        merged: counts.merged,
        failed: counts.failed,
        needsHuman: counts["needs-human"],
      };
    })
    .sort((a, b) => b.items - a.items || b.merged - a.merged || byText(a.source, b.source));
}

/**
 * The digest of the last `days` days: a pure function of the run logs, the ledger entries and
 * `now`. The window is the `days` times 24 hours that end at `now`, both ends included, and only
 * what is dated in it counts: a line of a run log by its `ts`, a ledger entry by its `ts`. The
 * nights and the slowest steps are read from the run logs, the reasons and the sources from the
 * ledger.
 */
export function buildDigest(
  runs: readonly RunLogFile[],
  ledger: readonly LedgerEntry[],
  window: DigestWindow,
): Digest {
  const to = window.now.getTime();
  const from = to - window.days * DAY_MS;
  const inWindow = windowOf(from, to);
  const finished = ledger.filter((entry) => inWindow(entry.ts));
  return {
    date: window.now.toISOString().slice(0, 10),
    days: window.days,
    from: new Date(from).toISOString(),
    to: window.now.toISOString(),
    nights: nightsOf(runs, inWindow),
    reasons: reasonsOf(finished.filter((entry) => entry.outcome !== "merged")),
    slowestSteps: slowestOf(runs, inWindow),
    sources: sourcesOf(finished),
  };
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** A text as the cell of a table: on one line, and with no bar that would end the cell. */
function cell(value: string | number): string {
  return oneLine(String(value)).replaceAll("|", String.raw`\|`);
}

function row(cells: readonly (string | number)[]): string {
  return `| ${cells.map((value) => cell(value)).join(" | ")} |`;
}

/** A table of at least one row; no line at all without one, so the section says there is none. */
function table(head: readonly string[], rows: readonly (readonly (string | number)[])[]): string[] {
  if (rows.length === 0) return [];
  return [row(head), row(head.map(() => "---")), ...rows.map((cells) => row(cells))];
}

function section(title: string, body: readonly string[], none: string): string {
  return [`## ${title}`, "", ...(body.length === 0 ? [none] : body)].join("\n");
}

/** The nights as the rows of their table, with the sum of each column as the last row. */
function nightRows(nights: readonly NightCounts[]): (string | number)[][] {
  if (nights.length === 0) return [];
  const sum = (count: (night: NightCounts) => number) =>
    nights.reduce((total, night) => total + count(night), 0);
  return [
    ...nights.map((night) => [night.runId, night.merged, night.failed, night.needsHuman]),
    [
      "Total",
      sum((night) => night.merged),
      sum((night) => night.failed),
      sum((night) => night.needsHuman),
    ],
  ];
}

function reasonLine(group: ReasonGroup): string {
  const items = group.items.map((item) => `\`${item}\``).join(", ");
  return `- ${group.items.length} × ${group.reason} (${items})`;
}

/** A step as one line of the numbered list; `rank` is its place in it, from 1. */
function stepLine(step: SlowStep, rank: number): string {
  const took = formatDuration(step.durationMs);
  return `${rank}. \`${step.step}\` of \`${step.item}\` in ${step.runId}: ${took}`;
}

/** The digest as Markdown. The same digest gives the same text, which ends with a newline. */
export function renderDigest(digest: Digest): string {
  const outcomes = ["Merged", "Failed", "Left for a human"];
  const sources = digest.sources.map((work) => [
    work.source,
    work.items,
    work.merged,
    work.failed,
    work.needsHuman,
  ]);
  const reasons = digest.reasons.map((group) => reasonLine(group));
  const steps = digest.slowestSteps.map((step, index) => stepLine(step, index + 1));
  const parts = [
    `# Night shift digest ${digest.date}`,
    `The last ${plural(digest.days, "day")}, from ${digest.from} to ${digest.to}.`,
    section("Merges per night", table(["Night", ...outcomes], nightRows(digest.nights)), NO_NIGHTS),
    section("Give-up reasons", reasons, NO_REASONS),
    section("Slowest steps", steps, NO_STEPS),
    section(
      "Sources that produced the most work",
      table(["Source", "Items", ...outcomes], sources),
      NO_SOURCES,
    ),
  ];
  return `${parts.join("\n\n")}\n`;
}

/** The name of the file of a digest in the directory of the reports. */
export function digestFileName(date: string): string {
  return `digest-${date}.md`;
}

/**
 * The days the arguments ask for: `DEFAULT_DAYS` without an argument, the whole number from 1 to
 * `MAX_DAYS` after `--days`, and undefined for anything else.
 */
export function parseDigestArgs(args: readonly string[]): number | undefined {
  if (args.length === 0) return DEFAULT_DAYS;
  const [flag, value = "", ...extra] = args;
  if (flag !== DAYS_FLAG || extra.length > 0 || !/^\d+$/.test(value)) return undefined;
  const days = Number(value);
  return days >= 1 && days <= MAX_DAYS ? days : undefined;
}

export interface DigestOptions {
  /** What followed the command: nothing, or `--days <n>`. */
  readonly args: readonly string[];
  /** The directory of the run logs, `runs` in production. */
  readonly runsDir: string;
  /** Path of the ledger file, `.nightshift/ledger.jsonl` in production. */
  readonly ledgerPath: string;
  /** The directory the digest is written to, `reports` in production. */
  readonly reportsDir: string;
  /** The time the window ends at, and the day in the name of the file. */
  readonly now: () => Date;
  /** Prints one line to standard output. */
  readonly out: (line: string) => void;
  /** Prints one line to standard error. */
  readonly err: (line: string) => void;
}

/**
 * Writes the digest of the last days to `digest-<date>.md` in the directory of the reports, over
 * the one of the same day, and returns the exit code. It reads the run logs and the ledger and
 * changes neither. Arguments that are not `--days` and a whole number from 1 to `MAX_DAYS` are the
 * usage on standard error and `USAGE`; a corrupt run log is named on standard error and nothing is
 * written: `FAILURE`.
 */
export function runDigest(options: DigestOptions): ExitCode {
  const days = parseDigestArgs(options.args);
  if (days === undefined) {
    options.err(DIGEST_USAGE);
    return EXIT_CODES.USAGE;
  }
  const runs = loadRunLogs(options.runsDir, options.err);
  if (!runs) return EXIT_CODES.FAILURE;
  const ledger = new Ledger({ path: options.ledgerPath }).entries();
  const digest = buildDigest(runs, ledger, { days, now: options.now() });
  const file = join(options.reportsDir, digestFileName(digest.date));
  writeFileAtomic(file, renderDigest(digest));
  options.out(`Wrote ${file}`);
  return EXIT_CODES.OK;
}

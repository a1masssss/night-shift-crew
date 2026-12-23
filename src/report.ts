import type { JsonObject } from "@future-agi/omega-core";
import { durationsOf, formatDuration, itemDurations, totalDuration } from "./duration.ts";
import { flakyOf, shortSha } from "./flaky.ts";
import type { BacklogItem } from "./item.ts";
import type { LedgerEntry, LedgerOutcome } from "./ledger.ts";
import { type QuarantineEntry, skippedItems } from "./quarantine.ts";
import { isRestart, type Restart, restartLine, restartTimeline } from "./restarts.ts";
import type { RunEvent, RunLogEntry } from "./runlog.ts";
import type { RunState } from "./runstate.ts";
import { type StepStats, stepStats, stepTable } from "./step-durations.ts";
import {
  formatUsage,
  NO_USAGE,
  sumUsage,
  type TirionUsage,
  type UsageReader,
  usageOf,
} from "./tirion-usage.ts";

/** The run log event that carries a reading of the project's quality. */
export const QUALITY_EVENT: RunEvent = "quality.measured";

/** When a reading was taken: as the shift started, or for a report. */
export type QualityMoment = "start" | "end";

/** The quality of the target project at one moment, as far as SonarQube told. */
export interface Quality {
  /** Open SonarQube issues. */
  readonly issues?: number;
  /** Test coverage, in percent. */
  readonly coverage?: number;
}

/** How many items waiting in the backlog a report names. */
export const PENDING_LISTED = 10;

/**
 * The version of the shape of `reports/<date>.json`. A reader checks it first: it goes up when a
 * key is renamed, removed or changes its meaning, and stays when a key is added.
 */
export const REPORT_SCHEMA_VERSION = 1;

const QUOTE_CHARS = 1200;
const HOUR_MS = 3_600_000;

/** What a report is made from: the state on disk and what the services say now. */
export interface ReportInput {
  readonly run: RunState;
  /** The lines of the run's log. */
  readonly entries: readonly RunLogEntry[];
  readonly ledger: readonly LedgerEntry[];
  /** The backlog items that are not in the ledger, the most urgent first. */
  readonly pending: readonly BacklogItem[];
  /** The quality now. Without it the last reading in the run log stands for the end of the shift. */
  readonly quality?: Quality;
  /** Reads what Tirion used for an item. Without it no item used anything. */
  readonly usageOf?: UsageReader;
  readonly now: Date;
}

/** Everything a report states as a fact. No model writes or changes any of it. */
export interface ReportFacts {
  /** The morning the report is for: the local date of the run's end time, `YYYY-MM-DD`. */
  readonly date: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly reportedAt: string;
  /** Hours a process of the run was alive, from its log. */
  readonly hoursWorked: number;
  /**
   * Milliseconds each item below took, by its id: from `item.started` to `item.finished` in the
   * log, without the time between a kill and the restart. An item the log saw no finish of has none.
   */
  readonly durations: ReadonlyMap<string, number>;
  /** The sum of the durations above, in milliseconds. */
  readonly durationTotalMs: number;
  /** The Tirion runs and tokens of each item below, by its id. */
  readonly usage: ReadonlyMap<string, TirionUsage>;
  /** The sum of the usages above. */
  readonly usageTotal: TirionUsage;
  /** `run.resumed` events: the restarts the run survived. */
  readonly restarts: number;
  /** Each of those restarts, oldest first: when, for how long and in the middle of what. */
  readonly restartTimeline: readonly Restart[];
  /** `human.input.requested` events; an unattended run has none. */
  readonly humanInputs: number;
  readonly merged: readonly LedgerEntry[];
  readonly failed: readonly LedgerEntry[];
  readonly needsHuman: readonly LedgerEntry[];
  readonly quality: { readonly start?: Quality; readonly end?: Quality };
  /**
   * The median and the p95 duration of each step of the shift that has a finished run, in the
   * order the step names first appear in the log, without the time between a kill and the restart.
   */
  readonly stepDurations: readonly StepStats[];
  /**
   * The checks that failed and then passed on the same commit, from the `check.flaky` lines of the
   * log: one line of the report each, with no line twice, in the order of `localeCompare`.
   */
  readonly flakyChecks: readonly string[];
  /**
   * The quarantined items the scans of the shift left out, from the `backlog.scanned` lines of the
   * log: each once with its reason, in the order of the ids. A skipped item is neither merged nor
   * failed nor waiting, and one that finished in this run all the same is not among them.
   */
  readonly skipped: readonly QuarantineEntry[];
  /** The first items waiting in the backlog that were not skipped, and how many wait in all. */
  readonly pending: readonly BacklogItem[];
  readonly pendingTotal: number;
}

/** The numbers of the headline: one key for each number the Markdown headline states. */
export interface HeadlineNumbers {
  readonly merged: number;
  readonly failed: number;
  readonly leftForAHuman: number;
  readonly hoursWorked: number;
  readonly timeOnItemsMs: number;
  readonly tirionUsageRuns: number;
  readonly tirionUsageInputTokens: number;
  readonly tirionUsageOutputTokens: number;
  readonly tirionUsageResultFilesUnreadable: number;
  readonly restartsSurvived: number;
  readonly humanInputRequested: number;
}

/** An item of `reports/<date>.json`. Every key is always there; a value there is none of is null. */
export interface ReportJsonItem {
  readonly id: string;
  /** The heading of the item in the Markdown: its title, or its id when it has none. */
  readonly title: string;
  readonly outcome: LedgerOutcome;
  /** URL of the pull request; null when none was opened. */
  readonly pr: string | null;
  /** Milliseconds the item took; null when the run log saw no finish of it. */
  readonly durationMs: number | null;
  /** Why the item failed or needs a human; null for a merged item and when none was recorded. */
  readonly reason: string | null;
}

/** `reports/<date>.json`: the facts of the Markdown report in a stable shape, for programs. */
export interface ReportJson {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly date: string;
  readonly headline: HeadlineNumbers;
  /** The items in the order of the Markdown: merged, left for a human, failed. */
  readonly items: readonly ReportJsonItem[];
}

/** The parts of a report the Reporter agent writes. An empty part falls back to plain facts. */
export interface Narrative {
  /** A short account of the night. */
  readonly summary: string;
  /** What the crew would do next. */
  readonly next: string;
}

/** The morning a run's report is for: the local date of its end time, as `YYYY-MM-DD`. */
export function reportDate(run: RunState): string {
  const end = new Date(run.endAt);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${end.getFullYear()}-${two(end.getMonth() + 1)}-${two(end.getDate())}`;
}

/**
 * How long a process of the run was alive. Each `run.started` and `run.resumed` opens a span that
 * lasts to the last line before the next one, so the time between a kill and the restart is not
 * counted. The heartbeats keep the end of a span right to the minute.
 */
export function workedMs(entries: readonly RunLogEntry[]): number {
  let total = 0;
  let start: number | undefined;
  let last = 0;
  for (const entry of entries) {
    const at = Date.parse(entry.ts);
    if (entry.event === "run.started" || isRestart(entry)) {
      if (start !== undefined) total += last - start;
      start = at;
    }
    last = at;
  }
  return start === undefined ? total : total + (last - start);
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A reading as the detail of its run log event. */
export function qualityDetail(quality: Quality, at: QualityMoment): JsonObject {
  return {
    at,
    ...(quality.issues === undefined ? {} : { issues: quality.issues }),
    ...(quality.coverage === undefined ? {} : { coverage: quality.coverage }),
  };
}

/** The reading a run log entry carries. */
export function qualityOf(entry: RunLogEntry): Quality {
  const issues = numberOf(entry.detail?.issues);
  const coverage = numberOf(entry.detail?.coverage);
  return {
    ...(issues === undefined ? {} : { issues }),
    ...(coverage === undefined ? {} : { coverage }),
  };
}

/** True for the run log entry of a reading taken at that moment. */
export function isReading(entry: RunLogEntry, at: QualityMoment): boolean {
  return entry.event === QUALITY_EVENT && entry.detail?.at === at;
}

/** The first reading of the start of the shift, and the reading now or else the last one logged. */
function qualityTrend(input: ReportInput): ReportFacts["quality"] {
  const first = input.entries.find((entry) => isReading(entry, "start"));
  const last = input.entries.findLast((entry) => isReading(entry, "end"));
  const start = first ? qualityOf(first) : undefined;
  const end = input.quality ?? (last ? qualityOf(last) : undefined);
  return { ...(start ? { start } : {}), ...(end ? { end } : {}) };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A `check.flaky` line as a line of the report: the check, where it ran, the commit and the item. */
function flakyLine(entry: RunLogEntry): string[] {
  const flaky = flakyOf(entry);
  if (flaky === undefined || entry.item === undefined) return [];
  const check = `\`${oneLine(flaky.check)}\` (${flaky.source})`;
  return [`- ${check} on \`${shortSha(flaky.sha)}\`, item \`${entry.item}\``];
}

/** The flaky checks of a run log as the report lists them: no line twice, sorted by their text. */
export function flakyLines(entries: readonly RunLogEntry[]): string[] {
  return [...new Set(entries.flatMap(flakyLine))].sort((a, b) => a.localeCompare(b));
}

/** The backlog items that wait for the next shift: the pending ones the shift did not skip. */
function waiting(
  pending: readonly BacklogItem[],
  skipped: readonly QuarantineEntry[],
): BacklogItem[] {
  const ids = new Set(skipped.map((item) => item.id));
  return pending.filter((item) => !ids.has(item.id));
}

/** Gathers the facts of a report. The items are the ones that finished since the run started. */
export function collectFacts(input: ReportInput): ReportFacts {
  const { run, entries } = input;
  // ISO 8601 UTC timestamps sort as text.
  const finished = input.ledger.filter((entry) => entry.ts >= run.startedAt);
  const ended = (outcome: LedgerOutcome) => finished.filter((entry) => entry.outcome === outcome);
  const count = (event: RunEvent) => entries.filter((entry) => entry.event === event).length;
  const durations = durationsOf(
    itemDurations(entries),
    finished.map((entry) => entry.item),
  );
  const usage = usageOf(
    finished.map((entry) => entry.item),
    input.usageOf ?? (() => NO_USAGE),
  );
  const timeline = restartTimeline(entries);
  const done = new Set(finished.map((entry) => entry.item));
  const skipped = skippedItems(entries).filter((item) => !done.has(item.id));
  const pending = waiting(input.pending, skipped);
  return {
    date: reportDate(run),
    runId: run.runId,
    startedAt: run.startedAt,
    reportedAt: input.now.toISOString(),
    hoursWorked: Math.round((workedMs(entries) / HOUR_MS) * 10) / 10,
    durations,
    durationTotalMs: totalDuration(durations),
    usage,
    usageTotal: sumUsage(usage.values()),
    restarts: timeline.length,
    restartTimeline: timeline,
    humanInputs: count("human.input.requested"),
    merged: ended("merged"),
    failed: ended("failed"),
    needsHuman: ended("needs-human"),
    quality: qualityTrend(input),
    stepDurations: stepStats(entries),
    flakyChecks: flakyLines(entries),
    skipped,
    pending: pending.slice(0, PENDING_LISTED),
    pendingTotal: pending.length,
  };
}

/** A text as a quote inside a list item, cut when it is long. */
function quote(text: string): string {
  const trimmed = text.trim();
  const cut = trimmed.length > QUOTE_CHARS ? `${trimmed.slice(0, QUOTE_CHARS)}…` : trimmed;
  return cut
    .split("\n")
    .map((line) => `  > ${line}`.trimEnd())
    .join("\n");
}

function quoted(label: string, text: string | undefined): string[] {
  return text === undefined || text.trim() === "" ? [] : [`- ${label}:\n\n${quote(text)}`];
}

/** The text on one line, as a report states it; undefined for a text that is missing or blank. */
function stated(text: string | undefined): string | undefined {
  return oneLine(text ?? "") || undefined;
}

function line(label: string, text: string | undefined): string[] {
  const value = stated(text);
  return value === undefined ? [] : [`- ${label}: ${value}`];
}

function itemLine(entry: LedgerEntry): string {
  const rounds = entry.reviseRounds ?? 0;
  const source = entry.source === undefined ? "" : ` (${entry.source})`;
  const revised = rounds === 0 ? "" : `, ${rounds} revise round${rounds === 1 ? "" : "s"}`;
  return `- Item: \`${entry.item}\`${source}${revised}`;
}

/** How long the item took; nothing for an item without a duration. */
function tookLine(entry: LedgerEntry, durations: ReportFacts["durations"]): string[] {
  const ms = durations.get(entry.item);
  return ms === undefined ? [] : [`- Time taken: ${formatDuration(ms)}`];
}

/** The Tirion runs and tokens of the item; an item the facts hold no usage of used nothing. */
function usageLine(entry: LedgerEntry, usage: ReportFacts["usage"]): string {
  return `- Tirion usage: ${formatUsage(usage.get(entry.item) ?? NO_USAGE)}`;
}

/** What a report calls the item: its title, or its id when it has none. */
function titleOf(entry: LedgerEntry): string {
  return oneLine(entry.title ?? "") || entry.item;
}

function heading(entry: LedgerEntry): string {
  return `### ${titleOf(entry)}`;
}

function gateOf(entry: LedgerEntry): string | undefined {
  const gate = entry.detail?.gate;
  return typeof gate === "string" ? gate : undefined;
}

function mergedItem(entry: LedgerEntry, facts: ReportFacts): string {
  return [
    heading(entry),
    "",
    ...line("Pull request", entry.pr),
    itemLine(entry),
    ...tookLine(entry, facts.durations),
    ...line("SonarQube gate", gateOf(entry)),
    usageLine(entry, facts.usage),
    ...quoted("What changed", entry.summary),
  ].join("\n");
}

function unfinishedItem(entry: LedgerEntry, facts: ReportFacts): string {
  return [
    heading(entry),
    "",
    itemLine(entry),
    ...tookLine(entry, facts.durations),
    ...line("Pull request", entry.pr),
    ...line("Reason", entry.reason),
    usageLine(entry, facts.usage),
    ...quoted("Last error", entry.lastError),
  ].join("\n");
}

function section(title: string, body: readonly string[], none: string): string {
  return [`## ${title}`, ...(body.length === 0 ? [none] : body)].join("\n\n");
}

/** The numbers of the headline: the Markdown and the JSON both state these and no others. */
export function headlineNumbers(facts: ReportFacts): HeadlineNumbers {
  return {
    merged: facts.merged.length,
    failed: facts.failed.length,
    leftForAHuman: facts.needsHuman.length,
    hoursWorked: facts.hoursWorked,
    timeOnItemsMs: facts.durationTotalMs,
    tirionUsageRuns: facts.usageTotal.runs,
    tirionUsageInputTokens: facts.usageTotal.inputTokens,
    tirionUsageOutputTokens: facts.usageTotal.outputTokens,
    tirionUsageResultFilesUnreadable: facts.usageTotal.skipped,
    restartsSurvived: facts.restarts,
    humanInputRequested: facts.humanInputs,
  };
}

/** The Tirion usage of the shift, as the headline numbers hold it. */
function headlineUsage(numbers: HeadlineNumbers): TirionUsage {
  return {
    runs: numbers.tirionUsageRuns,
    inputTokens: numbers.tirionUsageInputTokens,
    outputTokens: numbers.tirionUsageOutputTokens,
    skipped: numbers.tirionUsageResultFilesUnreadable,
  };
}

function headline(facts: ReportFacts): string {
  const numbers = headlineNumbers(facts);
  return [
    "## Headline",
    "",
    `- Merged: ${numbers.merged}`,
    `- Failed: ${numbers.failed}`,
    `- Left for a human: ${numbers.leftForAHuman}`,
    `- Hours worked: ${numbers.hoursWorked.toFixed(1)}`,
    `- Time on items: ${formatDuration(numbers.timeOnItemsMs)}`,
    `- Tirion usage: ${formatUsage(headlineUsage(numbers))}`,
    `- Restarts survived: ${numbers.restartsSurvived}`,
    `- Human input requested: ${numbers.humanInputRequested}`,
  ].join("\n");
}

/** The restarts the headline counts, one line each; no section for a run that had none. */
function restartsSection(restarts: readonly Restart[]): string[] {
  if (restarts.length === 0) return [];
  return [["## Restarts", "", ...restarts.map(restartLine)].join("\n")];
}

/** The flaky checks of the shift, one line each; no section for a shift that saw none. */
function flakySection(lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  return [["## Flaky checks", "", ...lines].join("\n")];
}

/** A skipped item on one line: its id, and its reason when the list states one. */
function skippedLine(item: QuarantineEntry): string {
  const reason = stated(item.reason);
  return reason === undefined ? `- \`${item.id}\`` : `- \`${item.id}\`: ${reason}`;
}

/** The quarantined items the shift left out, one line each; no section for a shift without one. */
function skippedSection(skipped: readonly QuarantineEntry[]): string[] {
  if (skipped.length === 0) return [];
  return [["## Skipped", "", ...skipped.map(skippedLine)].join("\n")];
}

function shown(value: number | undefined, unit = ""): string {
  return value === undefined ? "n/a" : `${Math.round(value * 10) / 10}${unit}`;
}

function qualityTable(quality: ReportFacts["quality"]): string {
  const { start, end } = quality;
  return [
    "## Quality trend",
    "",
    "| | Start of shift | End of shift |",
    "| --- | --- | --- |",
    `| Open SonarQube issues | ${shown(start?.issues)} | ${shown(end?.issues)} |`,
    `| Coverage | ${shown(start?.coverage, "%")} | ${shown(end?.coverage, "%")} |`,
  ].join("\n");
}

/** How long the steps of the shift took, one row per step name; a line for a shift without one. */
function stepDurationsSection(steps: readonly StepStats[]): string {
  const table = stepTable(steps);
  return section("Step durations", table === "" ? [] : [table], "No step finished.");
}

/** The sections of a report that are facts alone: what the Reporter agent is given to read. */
export function renderFacts(facts: ReportFacts): string {
  const merged = facts.merged.map((entry) => mergedItem(entry, facts));
  const unfinished = (entries: readonly LedgerEntry[]) =>
    entries.map((entry) => unfinishedItem(entry, facts));
  return [
    headline(facts),
    ...restartsSection(facts.restartTimeline),
    section("Merged", merged, "Nothing was merged."),
    section("Needs a human", unfinished(facts.needsHuman), "Nothing was left for a human."),
    section("Failed", unfinished(facts.failed), "Nothing failed."),
    ...skippedSection(facts.skipped),
    ...flakySection(facts.flakyChecks),
    qualityTable(facts.quality),
    stepDurationsSection(facts.stepDurations),
  ].join("\n\n");
}

/** The items waiting in the backlog, one line each; "" when nothing waits. */
export function pendingList(facts: ReportFacts): string {
  return facts.pending
    .map(
      (item) =>
        `- \`${item.id}\` (${item.source}, priority ${item.priority}): ${oneLine(item.title)}`,
    )
    .join("\n");
}

/** What the crew would do next, from the backlog alone: used when the Reporter agent gave none. */
export function nextFromBacklog(facts: ReportFacts): string {
  if (facts.pendingTotal === 0) return "The backlog is empty: nothing waits for the next shift.";
  const more = facts.pendingTotal - facts.pending.length;
  return [
    `${facts.pendingTotal} backlog item${facts.pendingTotal === 1 ? " waits" : "s wait"} for the next shift. The most urgent first:`,
    "",
    pendingList(facts),
    ...(more > 0 ? ["", `And ${more} more.`] : []),
  ].join("\n");
}

/** The morning report as Markdown: the facts, with the Reporter agent's words around them. */
export function renderReport(facts: ReportFacts, narrative: Partial<Narrative> = {}): string {
  const summary = narrative.summary?.trim() ?? "";
  const next = narrative.next?.trim() || nextFromBacklog(facts);
  const parts = [
    `# Night shift report ${facts.date}`,
    `Run \`${facts.runId}\`, started ${facts.startedAt}, reported ${facts.reportedAt}.`,
    ...(summary === "" ? [] : [summary]),
    renderFacts(facts),
    `## What the crew would do next\n\n${next}`,
  ];
  return `${parts.join("\n\n")}\n`;
}

/** The item as the JSON states it. A merged item has no reason: the Markdown states none either. */
function jsonItem(entry: LedgerEntry, facts: ReportFacts): ReportJsonItem {
  return {
    id: entry.item,
    title: titleOf(entry),
    outcome: entry.outcome,
    pr: stated(entry.pr) ?? null,
    durationMs: facts.durations.get(entry.item) ?? null,
    reason: entry.outcome === "merged" ? null : (stated(entry.reason) ?? null),
  };
}

/** The facts of the Markdown report as an object, its items in the order of the Markdown. */
export function reportJson(facts: ReportFacts): ReportJson {
  const items = [...facts.merged, ...facts.needsHuman, ...facts.failed];
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    date: facts.date,
    headline: headlineNumbers(facts),
    items: items.map((entry) => jsonItem(entry, facts)),
  };
}

/**
 * The morning report as JSON, for programs: keys in a fixed order, two spaces of indent and a
 * newline at the end. The same facts give the same text.
 */
export function renderReportJson(facts: ReportFacts): string {
  return `${JSON.stringify(reportJson(facts), null, 2)}\n`;
}

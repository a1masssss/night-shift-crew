import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReadTextFile } from "./config.ts";
import { MAIN_REF } from "./rebase.ts";
import { DEFAULT_LCOV_PATH, lineRanges } from "./scout/coverage.ts";
import type { GateResult } from "./steps.ts";
import { outputTail, type RunCommand } from "./worktree.ts";

/** How often the tests ran each line a coverage report instruments: file, then line, then hits. */
export type LineHits = Map<string, Map<number, number>>;

/** The line numbers a diff adds to each file, on the new side. */
export type ChangedLines = Map<string, number[]>;

function rows(text: string): string[] {
  return text.split(/\r?\n/);
}

/** The value of a key, made and kept when the map has none yet. */
function entryOf<T>(map: Map<string, T>, key: string, create: () => T): T {
  const found = map.get(key);
  if (found !== undefined) return found;
  const made = create();
  map.set(key, made);
  return made;
}

function posix(path: string): string {
  return path.replaceAll("\\", "/");
}

/** A file of the report as a diff names it: below `root`, `/` between its parts, no `./` first. */
function repoPath(file: string, root: string): string {
  const path = posix(file);
  const base = posix(root);
  const prefix = base.endsWith("/") ? base : `${base}/`;
  const inside = base !== "" && path.startsWith(prefix) ? path.slice(prefix.length) : path;
  return inside.replace(/^\.\//, "");
}

const SOURCE_FILE = "SF:";
const DA_ROW = /^DA:(\d+),(\d+)/;

/** Keeps the hits of a `DA` row; a line the report has twice keeps its higher count. */
function readHits(hits: Map<number, number>, row: string): void {
  const match = DA_ROW.exec(row);
  if (!match) return;
  const line = Number(match[1]);
  hits.set(line, Math.max(hits.get(line) ?? 0, Number(match[2])));
}

/**
 * The line hits of an lcov report, from its `SF`, `DA` and `end_of_record` rows; every other row
 * is skipped, and so is a `DA` row that is not two numbers. The files are named relative to
 * `root`, the directory the report was written in, so they match the paths of a diff. A file the
 * report has twice is one file.
 */
export function parseLcov(text: string, root: string = ""): LineHits {
  const files: LineHits = new Map();
  let hits: Map<number, number> | undefined;
  for (const row of rows(text).map((line) => line.trim())) {
    if (row.startsWith(SOURCE_FILE)) {
      hits = entryOf(files, repoPath(row.slice(SOURCE_FILE.length), root), () => new Map());
    } else if (row === "end_of_record") {
      hits = undefined;
    } else if (hits) {
      readHits(hits, row);
    }
  }
  return files;
}

/** What a hunk header says: where the new side starts, and how many rows follow the header. */
interface Hunk {
  readonly start: number;
  readonly added: number;
  /** The rows of the hunk, removed and added: with `--unified=0` there is no other. */
  readonly rows: number;
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** A count that is left out of a hunk header is 1. */
function hunkOf(row: string): Hunk | undefined {
  const match = HUNK_HEADER.exec(row);
  if (!match) return undefined;
  const added = Number(match[3] ?? 1);
  return { start: Number(match[2]), added, rows: Number(match[1] ?? 1) + added };
}

const NEW_SIDE = "+++ ";
const NEW_PREFIX = "b/";

/** The file a `+++` row names; undefined for `/dev/null`, the new side of a deleted file. */
function newFile(row: string): string | undefined {
  // Git ends the name of a file with a space in it with a tab.
  const tab = row.indexOf("\t");
  const path = row.slice(NEW_SIDE.length, tab === -1 ? undefined : tab);
  return path.startsWith(NEW_PREFIX) ? path.slice(NEW_PREFIX.length) : undefined;
}

interface DiffState {
  readonly files: ChangedLines;
  /** The file whose hunks are being read. */
  file: string | undefined;
  /** Rows of the open hunk still to come: its content, whatever a row looks like. */
  body: number;
}

/**
 * True for a row of the open hunk. A line a file gained or lost is never read as a header, though
 * `++ b/x` in a file is `+++ b/x` in its diff. `\ No newline at end of file` counts for no line.
 */
function inHunk(state: DiffState, row: string): boolean {
  if (state.body === 0 || !/^[-+\\]/.test(row)) return false;
  if (!row.startsWith("\\")) state.body -= 1;
  return true;
}

function openHunk(state: DiffState, hunk: Hunk | undefined): void {
  if (!hunk) return;
  state.body = hunk.rows;
  if (state.file === undefined || hunk.added === 0) return;
  const lines = entryOf(state.files, state.file, () => []);
  for (let line = hunk.start; line < hunk.start + hunk.added; line += 1) lines.push(line);
}

function readDiffRow(state: DiffState, row: string): void {
  if (inHunk(state, row)) return;
  state.body = 0;
  if (row.startsWith(NEW_SIDE)) state.file = newFile(row);
  else openHunk(state, hunkOf(row));
}

/**
 * The lines a unified diff taken with `--unified=0` adds or changes, by file, from its `+++ b/`
 * rows and its hunk headers. A file is named by its new path. Lines that were removed count for
 * nothing, so a deleted file and a file that only lost lines are not in the result.
 */
export function parseChangedLines(diffText: string): ChangedLines {
  const state: DiffState = { files: new Map(), file: undefined, body: 0 };
  for (const row of rows(diffText)) readDiffRow(state, row);
  return state.files;
}

/** The changed lines of one file that no test ran. */
export interface UncoveredLines {
  readonly file: string;
  /** Ascending. */
  readonly lines: readonly number[];
}

/** How much of what a diff changed the tests ran. */
export interface ChangedCoverage {
  /** Measurable lines a test ran. */
  readonly coveredCount: number;
  /** Changed lines the report instruments: the others, and files it does not have, count for nothing. */
  readonly measurableCount: number;
  /** `coveredCount` of `measurableCount` in percent, not rounded; 100 when nothing is measurable. */
  readonly percent: number;
  /** The files with changed lines no test ran, sorted by path. */
  readonly uncovered: readonly UncoveredLines[];
}

/** The changed lines of a file the report instruments, and those of them with no hit, ascending. */
function measureFile(hits: Map<number, number>, lines: readonly number[]) {
  const measurable = [...new Set(lines)].filter((line) => hits.has(line));
  const missed = measurable.filter((line) => hits.get(line) === 0).sort((a, b) => a - b);
  return { measurable: measurable.length, missed };
}

/** Sets the changed lines of a diff against the line hits of a coverage report. */
export function measureChangedCoverage(lcov: LineHits, changed: ChangedLines): ChangedCoverage {
  const uncovered: UncoveredLines[] = [];
  let measurableCount = 0;
  let missedCount = 0;
  for (const [file, lines] of changed) {
    const { measurable, missed } = measureFile(lcov.get(file) ?? new Map(), lines);
    measurableCount += measurable;
    missedCount += missed.length;
    if (missed.length > 0) uncovered.push({ file, lines: missed });
  }
  const coveredCount = measurableCount - missedCount;
  return {
    coveredCount,
    measurableCount,
    percent: measurableCount === 0 ? 100 : (coveredCount / measurableCount) * 100,
    uncovered: uncovered.sort((a, b) => a.file.localeCompare(b.file)),
  };
}

export interface ChangedCoverageOptions {
  /** The worktree of the item: the report is read in it and git runs in it. */
  readonly worktree: string;
  /** The percent of the changed lines the tests must run (`limits.changedLinesCoverage`). */
  readonly limit: number;
  /** Runs git: a program and its arguments, never a line for a shell. Tests pass a fake. */
  readonly run: RunCommand;
  /** Reads the report. Tests pass a fake. @default the file system */
  readonly readText?: ReadTextFile;
}

/** Whether the changed lines of a branch are covered as far as the limit asks. */
export interface ChangedCoverageCheck {
  readonly passed: boolean;
  /** One line with the actual and the required percent, for the ledger and the report. */
  readonly summary: string;
  /** What is not covered, written for the Coder. Empty when passed. */
  readonly findings: string;
}

const GIT_TIMEOUT_MS = 120_000;

/**
 * The `git diff` whose output `parseChangedLines` reads: what the branch changed since it left
 * `origin/main` (three dots), with no context line, and with the paths, the prefixes and the
 * format as git prints them by default, whatever the machine is configured with.
 */
export const CHANGED_LINES_DIFF: readonly string[] = [
  ...["-c", "core.quotePath=false", "diff", "--unified=0", "--no-color", "--no-ext-diff"],
  ...["--src-prefix=a/", "--dst-prefix=b/", `${MAIN_REF}...HEAD`],
];

/** Files listed in the findings of a miss. */
const FILES_LISTED = 20;

async function changedLines(options: ChangedCoverageOptions): Promise<ChangedLines> {
  const { worktree } = options;
  const diff = await options.run("git", CHANGED_LINES_DIFF, {
    cwd: worktree,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (diff.exitCode === 0) return parseChangedLines(diff.stdout);
  throw new Error(`git diff against ${MAIN_REF} failed in ${worktree}: ${outputTail(diff)}`);
}

/** The report of the last test run in the worktree; undefined when it cannot be read. */
function readReport(options: ChangedCoverageOptions): string | undefined {
  const readText = options.readText ?? ((path) => readFileSync(path, "utf8"));
  try {
    return readText(join(options.worktree, DEFAULT_LCOV_PATH));
  } catch {
    return undefined;
  }
}

const NO_REPORT: ChangedCoverageCheck = {
  passed: false,
  summary: `changed-lines coverage not measured: ${DEFAULT_LCOV_PATH} is missing`,
  findings: `Changed-lines coverage could not be measured: ${DEFAULT_LCOV_PATH} is missing in the worktree. \`npm run check\` has to write the lcov report of the tests there.`,
};

/** The percent with two decimals, cut and not rounded up: a miss never reads as the limit. */
function percentOf(coverage: ChangedCoverage): string {
  return `${Math.floor((coverage.coveredCount * 10_000) / coverage.measurableCount) / 100}%`;
}

function missFindings(coverage: ChangedCoverage, limit: number): string {
  const { coveredCount, measurableCount, uncovered } = coverage;
  const more = uncovered.length - FILES_LISTED;
  return [
    `Changed-lines coverage is ${percentOf(coverage)}, below the required ${limit}%: the tests run ${coveredCount} of the ${measurableCount} lines this branch changed against ${MAIN_REF} that can run.`,
    ...uncovered
      .slice(0, FILES_LISTED)
      .map(({ file, lines }) => `- ${file}: uncovered changed lines ${lineRanges(lines)}`),
    ...(more > 0 ? [`- and ${more} more files`] : []),
    "Add tests that run these lines. Do not exclude a file from coverage.",
  ].join("\n");
}

/** Passed at or above the limit, compared on the counts, so no rounding decides it. */
function decided(coverage: ChangedCoverage, limit: number): ChangedCoverageCheck {
  if (coverage.coveredCount * 100 >= limit * coverage.measurableCount) {
    const share = coverage.measurableCount === 0 ? "100%" : percentOf(coverage);
    return {
      passed: true,
      summary: `changed-lines coverage ${share} meets the required ${limit}%`,
      findings: "",
    };
  }
  return {
    passed: false,
    summary: `changed-lines coverage ${percentOf(coverage)} is below the required ${limit}%`,
    findings: missFindings(coverage, limit),
  };
}

/**
 * The second condition of the gate: of the lines the branch changed against `origin/main`, the
 * share the tests ran must be at or above `limit` percent. It runs no test: it reads the
 * `coverage/lcov.info` the local checks left in the worktree, and asks git for the diff. Only
 * changed lines the report instruments are measured, and with none of them the condition passes.
 * A report that is missing or cannot be read fails it, with the one finding that says so. A limit
 * of 0 asks for nothing, so nothing is read. A `git diff` that fails rejects.
 */
export async function checkChangedCoverage(
  options: ChangedCoverageOptions,
): Promise<ChangedCoverageCheck> {
  const { limit } = options;
  if (limit <= 0) {
    return { passed: true, summary: "changed-lines coverage is not required", findings: "" };
  }
  const report = readReport(options);
  if (report === undefined) return NO_REPORT;
  const changed = await changedLines(options);
  return decided(measureChangedCoverage(parseLcov(report, options.worktree), changed), limit);
}

/**
 * The verdict of the gate with the changed-lines condition added to it. A condition that passed
 * changes nothing. One that missed makes the result red, with its line after the gate's summary
 * and its findings after the gate's own, which stay as they are.
 */
export function withChangedCoverage(gate: GateResult, check: ChangedCoverageCheck): GateResult {
  if (check.passed) return gate;
  return {
    ...gate,
    green: false,
    summary: `${gate.summary}; ${check.summary}`,
    findings: [gate.findings, check.findings].filter((part) => part !== "").join("\n\n"),
  };
}

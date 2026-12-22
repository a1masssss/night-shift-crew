import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ReadTextFile } from "../config.ts";
import type { BacklogItem } from "../item.ts";
import { isMissingFile } from "../jsonl.ts";
import type { WorkSource } from "./source.ts";

/** How much of one file the tests ran, from its lcov record. */
export interface FileCoverage {
  /** The file as the report names it. */
  readonly file: string;
  /** Lines that can run. */
  readonly lines: number;
  /** Lines a test ran. */
  readonly covered: number;
  /** The lines no test ran, ascending; empty when the report has totals only. */
  readonly uncovered: readonly number[];
}

interface LcovRecord {
  readonly file: string;
  /** Hits of each line, from the `DA` rows. */
  readonly hits: Map<number, number>;
  found: number;
  hit: number;
}

function readRow(record: LcovRecord, row: string): void {
  const [key, value = ""] = row.split(/:(.*)/s, 2);
  if (key === "DA") {
    const [line, hits] = value.split(",").map(Number);
    if (Number.isInteger(line)) record.hits.set(line as number, hits || 0);
  } else if (key === "LF") {
    record.found = Number(value) || 0;
  } else if (key === "LH") {
    record.hit = Number(value) || 0;
  }
}

/** The line rows are the truth when there are any; a record without them has its totals. */
function coverageOf(record: LcovRecord): FileCoverage {
  if (record.hits.size === 0) {
    return { file: record.file, lines: record.found, covered: record.hit, uncovered: [] };
  }
  const uncovered = [...record.hits]
    .filter(([, hits]) => hits === 0)
    .map(([line]) => line)
    .sort((a, b) => a - b);
  return {
    file: record.file,
    lines: record.hits.size,
    covered: record.hits.size - uncovered.length,
    uncovered,
  };
}

/** Reads an lcov report: one entry for each `SF` record, in the order of the report. */
export function parseLcov(text: string): FileCoverage[] {
  const files: FileCoverage[] = [];
  let record: LcovRecord | undefined;
  for (const row of text.split("\n").map((line) => line.trim())) {
    if (row.startsWith("SF:")) {
      record = { file: row.slice(3), hits: new Map(), found: 0, hit: 0 };
    } else if (row === "end_of_record") {
      if (record) files.push(coverageOf(record));
      record = undefined;
    } else if (record) {
      readRow(record, row);
    }
  }
  return files;
}

/** The share of lines a test ran, in percent with one decimal. */
export function coveragePercent(coverage: FileCoverage): number {
  return Math.round((coverage.covered / coverage.lines) * 1000) / 10;
}

const RANGES_LISTED = 40;

/** `12-15, 20`: line numbers as ranges, the first forty of them. */
export function lineRanges(lines: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const line of lines) {
    const last = ranges.at(-1);
    if (last && line === last[1] + 1) last[1] = line;
    else ranges.push([line, line]);
  }
  const text = ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`));
  const more = text.length - RANGES_LISTED;
  return [...text.slice(0, RANGES_LISTED), ...(more > 0 ? [`and ${more} more ranges`] : [])].join(
    ", ",
  );
}

export const DEFAULT_LCOV_PATH = "coverage/lcov.info";
export const DEFAULT_COVERAGE_THRESHOLD = 80;
export const DEFAULT_COVERAGE_LIMIT = 20;

const COVERAGE_PRIORITY = 3;

export function coverageItem(coverage: FileCoverage, threshold: number): BacklogItem {
  const percent = coveragePercent(coverage);
  return {
    id: `coverage-${coverage.file}`,
    source: "coverage",
    title: `Cover ${coverage.file} with tests (${percent}% of its lines are run)`,
    detail: [
      `Tests run ${coverage.covered} of the ${coverage.lines} lines of ${coverage.file}: ${percent}%, below ${threshold}%.`,
      ...(coverage.uncovered.length > 0
        ? [`Lines no test runs: ${lineRanges(coverage.uncovered)}.`]
        : []),
      "Add tests that run them. Do not change what the code does, and do not exclude the file from coverage.",
    ].join("\n"),
    priority: COVERAGE_PRIORITY,
  };
}

export interface CoverageSourceOptions {
  /** The target repository's checkout. */
  readonly repoPath: string;
  /** The lcov report, relative to the checkout. @default "coverage/lcov.info" */
  readonly lcovPath?: string;
  /** A file is work when less than this share of its lines is run, in percent. @default 80 */
  readonly threshold?: number;
  /** The most items of one scan, the least covered files first. @default 20 */
  readonly limit?: number;
  /** Reads the report; tests pass a fake. */
  readonly readText?: ReadTextFile;
}

/** The file's path in the repository with `/` between its parts; undefined when it is outside. */
function repoFile(repoPath: string, file: string): string | undefined {
  const path = isAbsolute(file) ? relative(resolve(repoPath), file) : file;
  const parts = path.split(sep).join("/").replace(/^\.\//, "");
  return parts === "" || parts.startsWith("../") ? undefined : parts;
}

function readReport(path: string, readText: ReadTextFile): string {
  try {
    return readText(path);
  } catch (error) {
    // No report yet: the tests have not run in this checkout.
    if (isMissingFile(error)) return "";
    throw error;
  }
}

/** The files with low test coverage, from the lcov report of the last test run. */
export function coverageSource(options: CoverageSourceOptions): WorkSource {
  const threshold = options.threshold ?? DEFAULT_COVERAGE_THRESHOLD;
  const readText = options.readText ?? ((path) => readFileSync(path, "utf8"));
  const report = resolve(options.repoPath, options.lcovPath ?? DEFAULT_LCOV_PATH);
  return {
    name: "coverage",
    collect: async () =>
      parseLcov(readReport(report, readText))
        .flatMap((coverage) => {
          const file = repoFile(options.repoPath, coverage.file);
          return file === undefined || coverage.lines === 0 ? [] : [{ ...coverage, file }];
        })
        .filter((coverage) => coveragePercent(coverage) < threshold)
        .sort((a, b) => coveragePercent(a) - coveragePercent(b) || (a.file < b.file ? -1 : 1))
        .slice(0, options.limit ?? DEFAULT_COVERAGE_LIMIT)
        .map((coverage) => coverageItem(coverage, threshold)),
  };
}

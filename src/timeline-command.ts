import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { EXIT_CODES, type ExitCode } from "./exit-codes.ts";
import { parseJsonLines } from "./jsonl.ts";
import { isRunLogEntry } from "./runlog.ts";
import { buildTimeline } from "./timeline.ts";
import { renderTimelineHtml } from "./timeline-html.ts";

/** The flag that names the HTML file. It has no default. */
export const OUT_FLAG = "--out";

export const TIMELINE_USAGE = `Usage: npm run nightshift -- timeline <run-log> ${OUT_FLAG} <file.html>`;

/** What the command line names: the run log to read and the page to write. */
export interface TimelinePaths {
  readonly log: string;
  readonly page: string;
}

export interface TimelineOptions {
  /** What followed the command: `<run-log> --out <file.html>`, the flag before or after the log. */
  readonly args: readonly string[];
  /** The directory a relative path is one in. */
  readonly cwd: string;
  /** Prints one line to standard output. */
  readonly out: (line: string) => void;
  /** Prints one line to standard error. */
  readonly err: (line: string) => void;
}

/** The two paths as given, or undefined when the arguments are anything but one log and one page. */
export function parseTimelineArgs(args: readonly string[]): TimelinePaths | undefined {
  const flag = args.indexOf(OUT_FLAG);
  if (flag < 0) return undefined;
  const page = args[flag + 1];
  const [log, ...extra] = [...args.slice(0, flag), ...args.slice(flag + 2)];
  if (page === undefined || log === undefined || extra.length > 0) return undefined;
  return { log, page };
}

/** The text of the file, or undefined with the reason on standard error when it cannot be read. */
function readLog(file: string, err: (line: string) => void): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    err(`Cannot read the run log ${file}: ${(error as Error).message}`);
    return undefined;
  }
}

/** Writes the page over whatever the file held; false with the reason on standard error. */
function writePage(file: string, html: string, err: (line: string) => void): boolean {
  try {
    writeFileSync(file, html);
    return true;
  } catch (error) {
    err(`Cannot write the timeline ${file}: ${(error as Error).message}`);
    return false;
  }
}

/**
 * Writes a run log as one HTML timeline page and returns the exit code. The log is read the way
 * the crew reads it: a line that is not JSON, such as one cut short by a kill, is left out.
 * Arguments that do not name one log and one page are the usage on standard error and `USAGE`. A
 * page that is the log itself, and a file that cannot be read or written, are one line on standard
 * error and `FAILURE`.
 */
export function runTimeline(options: TimelineOptions): ExitCode {
  const { cwd, out, err } = options;
  const paths = parseTimelineArgs(options.args);
  if (!paths) {
    err(TIMELINE_USAGE);
    return EXIT_CODES.USAGE;
  }
  const log = resolve(cwd, paths.log);
  const page = resolve(cwd, paths.page);
  if (page === log) {
    err(`The timeline cannot be written over the run log ${log}.`);
    return EXIT_CODES.FAILURE;
  }
  const text = readLog(log, err);
  if (text === undefined) return EXIT_CODES.FAILURE;
  const entries = parseJsonLines(text).filter(isRunLogEntry);
  if (!writePage(page, renderTimelineHtml(buildTimeline(entries)), err)) return EXIT_CODES.FAILURE;
  out(`Wrote ${page}`);
  return EXIT_CODES.OK;
}

import { readFileSync } from "node:fs";
import { verifyRunLog } from "./runlog-schema.ts";

export const VERIFY_LOG_OK = 0;
export const VERIFY_LOG_FAILED = 1;

/** How many bad lines `verify-log` names; the ones after them are only counted. */
export const BAD_LINES_REPORTED = 10;

export const VERIFY_LOG_USAGE = "Usage: npm run nightshift -- verify-log <file>";

export interface VerifyLogOptions {
  /** The path of the run log; undefined when the command line named none. */
  readonly file: string | undefined;
  /** Prints one line to standard output. */
  readonly out: (line: string) => void;
  /** Prints one line to standard error. */
  readonly err: (line: string) => void;
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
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

/**
 * Checks every line of a run log against the schema, changing nothing, and returns the exit code.
 * A log without a bad line is one line of output. Otherwise the first bad lines are printed as
 * `line <n>: <reason>`, then how many there are in all: `VERIFY_LOG_FAILED`, as for a file that
 * is not named or cannot be read.
 */
export function runVerifyLog(options: VerifyLogOptions): number {
  const { file, out, err } = options;
  if (file === undefined) {
    err(VERIFY_LOG_USAGE);
    return VERIFY_LOG_FAILED;
  }
  const text = readLog(file, err);
  if (text === undefined) return VERIFY_LOG_FAILED;
  const { lines, bad } = verifyRunLog(text);
  if (bad.length === 0) {
    out(`${file}: ${counted(lines, "line")} checked, all valid.`);
    return VERIFY_LOG_OK;
  }
  for (const { lineNumber, reason } of bad.slice(0, BAD_LINES_REPORTED)) {
    out(`line ${lineNumber}: ${reason}`);
  }
  out(`${file}: ${counted(bad.length, "bad line")} among ${counted(lines, "line")} checked.`);
  return VERIFY_LOG_FAILED;
}

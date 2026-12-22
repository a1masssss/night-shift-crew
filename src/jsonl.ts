import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { dirname } from "node:path";

const NEWLINE = 0x0a;

/** True for the error a file system call throws when the path does not exist. */
export function isMissingFile(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** The file's text, or "" when it does not exist yet. */
function readIfPresent(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return "";
    throw error;
  }
}

/** The last byte of the file, or undefined when it is missing or empty. */
function lastByte(path: string): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return undefined;
    const buffer = Buffer.alloc(1);
    readSync(fd, buffer, 0, 1, size - 1);
    return buffer[0];
  } finally {
    closeSync(fd);
  }
}

/** Parses JSON Lines text. Blank lines and lines that are not valid JSON are left out. */
export function parseJsonLines(text: string): unknown[] {
  const values: unknown[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      values.push(JSON.parse(line));
    } catch {
      // A line cut short by a kill in the middle of a write: the record was never finished.
    }
  }
  return values;
}

/**
 * An append-only JSON Lines file that stays readable after the process is killed mid-write.
 *
 * Each record is one synchronous append, so records never interleave. A kill can leave the last
 * line cut short: `read` leaves that line out, and the next `append` first ends it with a
 * newline so the new record starts on a line of its own.
 */
export class JsonlFile {
  readonly path: string;
  #prepared = false;

  constructor(path: string) {
    this.path = path;
  }

  append(value: unknown): void {
    this.#prepare();
    appendFileSync(this.path, `${JSON.stringify(value)}\n`);
  }

  read(): unknown[] {
    return parseJsonLines(readIfPresent(this.path));
  }

  #prepare(): void {
    if (this.#prepared) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const last = lastByte(this.path);
    if (last !== undefined && last !== NEWLINE) appendFileSync(this.path, "\n");
    this.#prepared = true;
  }
}

/** True for a plain JSON object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

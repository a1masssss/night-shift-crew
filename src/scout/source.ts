import type { SourceName } from "../config.ts";
import type { BacklogItem } from "../item.ts";

/** One place Scout collects work items from. */
export interface WorkSource {
  /** The source's name in the configuration, and the `source` of every item it yields. */
  readonly name: SourceName;
  /**
   * The work items there are right now. An item's id is the same on every scan, so the same
   * piece of work is never queued twice.
   */
  collect(): Promise<BacklogItem[]>;
}

export const TITLE_CHARS = 120;

/** The text on one line, cut to `chars` characters. */
export function oneLine(text: string, chars: number = TITLE_CHARS): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > chars ? `${line.slice(0, chars - 1)}…` : line;
}

/** `src/list.ts:12`, or the file alone when the line is not known. */
export function place(file: string, line?: number): string {
  return line === undefined ? file : `${file}:${line}`;
}

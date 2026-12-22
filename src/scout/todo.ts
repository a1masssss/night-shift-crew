import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { BacklogItem } from "../item.ts";
import { outputTail, type RunCommand } from "../worktree.ts";
import { oneLine, place, type WorkSource } from "./source.ts";

export const TODO_MARKERS = ["TODO", "FIXME"] as const;

export type TodoMarker = (typeof TODO_MARKERS)[number];

/** One marker comment in a tracked file. */
export interface TodoComment {
  readonly file: string;
  readonly line: number;
  readonly marker: TodoMarker;
  /** What the comment says after its marker. */
  readonly text: string;
  /** The line of the file, without the space around it. */
  readonly source: string;
}

/** The searched line of one `git grep -z -n` row: the file, the line number and the text. */
interface GrepRow {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

const SOURCE_CHARS = 300;

/**
 * A marker that starts a comment: after `//`, `/*`, `#`, `--`, an HTML comment opener, or the
 * `*` that continues a block comment. An owner in brackets and the colon after it are skipped.
 * The text starts at the first character that is no space, colon or dash, so the skipped run and
 * the text never compete for a character.
 */
const COMMENT =
  /(\/\/|\/\*|<!--|#|--|^\s*\*)\s*(TODO|FIXME)\b(?:\([^)]*\))?[\s:-]*((?:[^\s:-].*)?)$/;

/** Prose files: a marker there is a heading or a sentence, not a comment in code. */
const PROSE_FILE = /\.(md|mdx|markdown|txt|rst)$/i;

const QUOTES = ['"', "'", "`"];

/** True when the code ends inside a string, so what follows it is text and not a comment. */
function endsInString(code: string): boolean {
  let open = "";
  for (const char of code.replace(/\\./g, "")) {
    if (open === "" && QUOTES.includes(char)) open = char;
    else if (char === open) open = "";
  }
  return open !== "";
}

/** The marker comment on a line of a file; undefined when the line has none. */
export function todoComment(file: string, line: number, text: string): TodoComment | undefined {
  const match = PROSE_FILE.test(file) ? null : COMMENT.exec(text);
  if (!match || endsInString(text.slice(0, match.index))) return undefined;
  return {
    file,
    line,
    marker: match[2] as TodoMarker,
    // The space is trimmed outside the pattern, so the pattern has no run to retry.
    text: (match[3] ?? "")
      .trimEnd()
      .replace(/(?:\*\/|-->)$/, "")
      .trim(),
    source: text.trim().slice(0, SOURCE_CHARS),
  };
}

function grepRow(row: string): GrepRow | undefined {
  const [file = "", line = "", ...text] = row.split("\0");
  const number = Number(line);
  return file === "" || !Number.isInteger(number) || text.length === 0
    ? undefined
    : { file, line: number, text: text.join("\0") };
}

/** Reads the output of `git grep -z -n`: the marker comments, in the order git found them. */
export function parseGrep(stdout: string): TodoComment[] {
  return stdout
    .split("\n")
    .map(grepRow)
    .flatMap((row) => (row ? [todoComment(row.file, row.line, row.text)] : []))
    .filter((comment) => comment !== undefined);
}

const HASH_CHARS = 12;

/**
 * The id of a comment: a hash of its file, its marker, its text and which of the equal comments
 * of that file it is. The line number is no part of it, so the comment keeps its id when the
 * code above it grows or shrinks.
 */
function todoId(comment: TodoComment, occurrence: number): string {
  const key = [comment.file, comment.marker, comment.text, occurrence].join("\n");
  return `todo-${createHash("sha256").update(key).digest("hex").slice(0, HASH_CHARS)}`;
}

/** Something is broken before something is unfinished. */
const MARKER_PRIORITY: Record<TodoMarker, number> = { FIXME: 3, TODO: 4 };

export function todoItem(comment: TodoComment, occurrence = 0): BacklogItem {
  const what = comment.text === "" ? "" : `: ${comment.text}`;
  return {
    id: todoId(comment, occurrence),
    source: "todo",
    title: oneLine(`${comment.marker} in ${comment.file}${what}`),
    detail: [
      `${place(comment.file, comment.line)} has a ${comment.marker} comment:`,
      comment.source,
      "Do what the comment asks, then remove the comment.",
    ].join("\n"),
    priority: MARKER_PRIORITY[comment.marker],
  };
}

/** One item for each comment; equal comments of one file are told apart by their order. */
export function todoItems(comments: readonly TodoComment[]): BacklogItem[] {
  const seen = new Map<string, number>();
  return comments.map((comment) => {
    const key = [comment.file, comment.marker, comment.text].join("\n");
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return todoItem(comment, occurrence);
  });
}

export const DEFAULT_TODO_LIMIT = 50;
const GREP_TIMEOUT_MS = 60_000;

/** Whole words in tracked text files, each row as `file\0line\0text`. */
export const TODO_GREP_ARGS: readonly string[] = [
  ...["grep", "-z", "-n", "-I", "-w"],
  ...TODO_MARKERS.flatMap((marker) => ["-e", marker]),
];

export interface TodoSourceOptions {
  /** The target repository's checkout. */
  readonly repoPath: string;
  /** Runs `git grep`. */
  readonly run: RunCommand;
  /** The most items of one scan, the most urgent marker first. @default 50 */
  readonly limit?: number;
}

/** The marker comments in the files git tracks. */
export function todoSource(options: TodoSourceOptions): WorkSource {
  return {
    name: "todo",
    collect: async () => {
      const found = await options.run("git", TODO_GREP_ARGS, {
        cwd: resolve(options.repoPath),
        timeoutMs: GREP_TIMEOUT_MS,
      });
      // Git exits with 1 when nothing matches.
      if (found.exitCode !== 0 && found.exitCode !== 1) {
        throw new Error(`git grep failed with exit code ${found.exitCode}: ${outputTail(found)}`);
      }
      return todoItems(parseGrep(found.stdout))
        .sort((a, b) => a.priority - b.priority)
        .slice(0, options.limit ?? DEFAULT_TODO_LIMIT);
    },
  };
}

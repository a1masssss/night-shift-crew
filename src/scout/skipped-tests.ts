import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { BacklogItem } from "../item.ts";
import { DEPENDENCIES_DIR } from "../worktree.ts";
import { oneLine, type WorkSource } from "./source.ts";

export const SKIPPED_TESTS_SOURCE = "skipped-tests";

export const SKIP_MARKERS = ["skip", "todo"] as const;

export type SkipMarker = (typeof SKIP_MARKERS)[number];

/** One test that does not run. */
export interface SkippedTest {
  /** The first argument when it is a plain string literal, `DYNAMIC_NAME` otherwise. */
  readonly name: string;
  readonly marker: SkipMarker;
}

/** The tests of one file that do not run. */
export interface SkippedTestFile {
  /** The file's path in the repository, with `/` between its parts. */
  readonly file: string;
  readonly tests: readonly SkippedTest[];
}

/** The name of a test whose first argument is anything but a plain string literal. */
export const DYNAMIC_NAME = "(dynamic name)";

const TEST_NAME = /\.(?:test|spec)\./;
const TEST_EXTENSION = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

/** A test file has `.test.` or `.spec.` in its name and a JavaScript or TypeScript extension. */
export function isTestFile(name: string): boolean {
  return TEST_NAME.test(name) && TEST_EXTENSION.test(name);
}

/**
 * A call of `test` or `it`, of the `skip` of either, or of `test.todo`. The name is no end of a
 * longer name and no member of an object: not `latest(`, not `t.test(`. The first group is the
 * `.skip`, the second the `.todo`.
 *
 * The file is matched as plain text, with no parser: a call inside a comment or a string is found
 * like any other. That is an accepted limitation.
 */
const CALL = /(?<![\w$.])(?:(?:test|it)(\.skip)?|test(\.todo))\s*\(/g;

/** How much of a call is read for its name and its options. */
const CALL_CHARS = 2000;

const QUOTES = ['"', "'", "`"];

const NESTING: Readonly<Record<string, number>> = {
  "(": 1,
  "[": 1,
  "{": 1,
  ")": -1,
  "]": -1,
  "}": -1,
};

/** The index after the string literal that opens at `start`: the text's end when it never closes. */
function stringEnd(text: string, start: number): number {
  const quote = text.charAt(start);
  let index = start + 1;
  while (index < text.length && text.charAt(index) !== quote) {
    index += text.charAt(index) === "\\" ? 2 : 1;
  }
  return Math.min(index + 1, text.length);
}

/**
 * The index of the `,` or the closing bracket that ends the argument starting at `start`: the
 * first one outside every string and every bracket the argument opens. The text's end when there
 * is none.
 */
function argumentEnd(text: string, start: number): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const char = text.charAt(index);
    if (QUOTES.includes(char)) {
      index = stringEnd(text, index);
      continue;
    }
    const step = NESTING[char] ?? 0;
    if (depth === 0 && (char === "," || step < 0)) return index;
    depth += step;
    index += 1;
  }
  return text.length;
}

/** The name in a first argument: what a plain string literal says, without its quotes. */
function testName(argument: string): string {
  const literal = argument.trim();
  const quote = literal.charAt(0);
  const whole =
    QUOTES.includes(quote) &&
    literal.length > 1 &&
    literal.endsWith(quote) &&
    stringEnd(literal, 0) === literal.length;
  // A template literal with a placeholder has no name until it runs.
  if (!whole || (quote === "`" && /\$\{/.test(literal))) return DYNAMIC_NAME;
  return oneLine(literal.slice(1, -1).replace(/\\(["'`\\])/g, "$1"));
}

/** `skip: true` as a key of an options object; `skip: "reason"` and `noskip: true` are not it. */
const SKIP_TRUE = /(?<![\w$.])["']?skip["']?\s*:\s*true\b/;

/** True when the argument after the name is an object literal with `skip: true`. */
function hasSkipOption(args: string, nameEnd: number): boolean {
  if (args.charAt(nameEnd) !== ",") return false;
  const start = nameEnd + 1;
  const options = args.slice(start, argumentEnd(args, start)).trim();
  return options.startsWith("{") && SKIP_TRUE.test(options);
}

/**
 * The tests of a file's text that are marked not to run, in the order of the file: a
 * `test.skip(...)`, an `it.skip(...)`, a `test.todo(...)`, and a `test(...)` or an `it(...)`
 * whose options object has `skip: true`.
 */
export function skippedTests(text: string): SkippedTest[] {
  const tests: SkippedTest[] = [];
  for (const match of text.matchAll(CALL)) {
    const open = match.index + match[0].length;
    const args = text.slice(open, open + CALL_CHARS);
    const nameEnd = argumentEnd(args, 0);
    const name = testName(args.slice(0, nameEnd));
    if (match[2]) tests.push({ name, marker: "todo" });
    else if (match[1] || hasSkipOption(args, nameEnd)) tests.push({ name, marker: "skip" });
  }
  return tests;
}

const HASH_CHARS = 12;

/**
 * The id of a file's item: the source's name and a hash of the file's path in the repository.
 * Neither a line number nor a test's name is part of it, so the file keeps its id while its tests
 * move, are renamed or are enabled one by one. The hash keeps the id safe in a branch name
 * whatever the path holds.
 */
export function skippedTestsId(file: string): string {
  const hash = createHash("sha256").update(file).digest("hex").slice(0, HASH_CHARS);
  return `${SKIPPED_TESTS_SOURCE}-${hash}`;
}

/** With files of low coverage: a test that does not run covers nothing. */
const SKIPPED_TESTS_PRIORITY = 3;

/** The most test names one item lists. */
const NAMES_LISTED = 50;

function testCount(count: number): string {
  return count === 1 ? "1 test" : `${count} tests`;
}

function nameRows(tests: readonly SkippedTest[]): string[] {
  const rows = tests.slice(0, NAMES_LISTED).map((test) => `- ${test.name} (${test.marker})`);
  const more = tests.length - NAMES_LISTED;
  return more > 0 ? [...rows, `- and ${more} more`] : rows;
}

export function skippedTestsItem(found: SkippedTestFile): BacklogItem {
  const count = testCount(found.tests.length);
  return {
    id: skippedTestsId(found.file),
    source: SKIPPED_TESTS_SOURCE,
    title: oneLine(`Enable ${count} marked skip or todo in ${found.file}`),
    detail: [
      `${found.file} has ${count} marked skip or todo:`,
      ...nameRows(found.tests),
      "Make each of them run and pass: write the body of a todo test, fix what a skipped test waits for, then remove the marker. Do not delete a test or weaken what it asserts.",
    ].join("\n"),
    priority: SKIPPED_TESTS_PRIORITY,
  };
}

/** One entry of a directory. A symbolic link is neither a file nor a directory. */
export interface DirEntry {
  readonly name: string;
  isFile(): boolean;
  isDirectory(): boolean;
}

/** What the source reads the checkout with; tests pass a fake. */
export interface RepoFiles {
  /** The entries of a directory. */
  list(dir: string): Promise<readonly DirEntry[]>;
  /** The text of a file. */
  read(path: string): Promise<string>;
}

/** The checkout on disk. */
export const DISK_FILES: RepoFiles = {
  list: (dir) => readdir(dir, { withFileTypes: true }),
  read: (path) => readFile(path, "utf8"),
};

export const DEFAULT_SKIPPED_TESTS_LIMIT = 50;

/** Git's own directory: what it holds is no file of the repository. */
const GIT_DIR = ".git";

export interface SkippedTestsSourceOptions {
  /** The target repository's checkout. */
  readonly repoPath: string;
  /** The directory of the crew's worktrees: copies of the repository, never scanned. */
  readonly worktreesDir: string;
  /** The most items of one scan, in the order of their paths. @default 50 */
  readonly limit?: number;
  /** Lists the directories and reads the test files. @default the disk */
  readonly files?: RepoFiles;
}

/**
 * The test files below `root`, as paths in the repository, in the order of those paths. A
 * symbolic link is not followed, and `node_modules` at any depth, git's directory and the
 * worktrees directory are not entered.
 */
async function testFiles(root: string, worktreesDir: string, files: RepoFiles): Promise<string[]> {
  const found: string[] = [];
  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of await files.list(dir)) {
      const path = join(dir, entry.name);
      if (entry.isFile() && isTestFile(entry.name)) {
        found.push(relative(root, path).split(sep).join("/"));
      } else if (
        entry.isDirectory() &&
        entry.name !== DEPENDENCIES_DIR &&
        entry.name !== GIT_DIR &&
        path !== worktreesDir
      ) {
        pending.push(path);
      }
    }
  }
  return found.sort((a, b) => (a < b ? -1 : 1));
}

/** The test files with tests marked skip or todo, one item for each file. */
export function skippedTestsSource(options: SkippedTestsSourceOptions): WorkSource {
  const files = options.files ?? DISK_FILES;
  const limit = options.limit ?? DEFAULT_SKIPPED_TESTS_LIMIT;
  const root = resolve(options.repoPath);
  return {
    name: SKIPPED_TESTS_SOURCE,
    collect: async () => {
      const items: BacklogItem[] = [];
      for (const file of await testFiles(root, resolve(options.worktreesDir), files)) {
        if (items.length >= limit) break;
        const tests = skippedTests(await files.read(join(root, file)));
        if (tests.length > 0) items.push(skippedTestsItem({ file, tests }));
      }
      return items;
    },
  };
}

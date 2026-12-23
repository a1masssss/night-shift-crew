import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { DEFAULT_LIMITS } from "../config.ts";
import type { BacklogItem } from "../item.ts";
import { isMissingFile } from "../jsonl.ts";
import { DEPENDENCIES_DIR } from "../worktree.ts";
import { DISK_FILES, filesBelow, type RepoFiles } from "./repo-files.ts";
import { oneLine, type WorkSource } from "./source.ts";

export const LONG_FILES_SOURCE = "long-files";

/** The directory of the target repository whose files are measured. */
export const SOURCE_DIR = "src";

/** One source file with more lines than a file may have. */
export interface LongFile {
  /** The file's path in the repository, with `/` between its parts. */
  readonly file: string;
  readonly lines: number;
}

/** A source file is a TypeScript file that is no declaration file. */
export function isSourceFile(name: string): boolean {
  return name.endsWith(".ts") && !name.endsWith(".d.ts");
}

/**
 * The lines of a text. Blank lines and comments count like any other, and the line break that
 * ends the text adds no line.
 */
export function countLines(text: string): number {
  const breaks = text.split("\n").length - 1;
  return text === "" || text.endsWith("\n") ? breaks : breaks + 1;
}

const HASH_CHARS = 12;

/**
 * The id of a file's item: the source's name and a hash of the file's path in the repository.
 * Neither the number of lines nor the limit is part of it, so the file keeps its id while it
 * grows. The hash keeps the id safe in a branch name whatever the path holds.
 */
export function longFileId(file: string): string {
  const hash = createHash("sha256").update(file).digest("hex").slice(0, HASH_CHARS);
  return `${LONG_FILES_SOURCE}-${hash}`;
}

/** With the `TODO` comments and the outdated dependencies: nothing is broken or untested. */
const LONG_FILES_PRIORITY = 4;

export function longFileItem(found: LongFile, maxLines: number): BacklogItem {
  return {
    id: longFileId(found.file),
    source: LONG_FILES_SOURCE,
    title: oneLine(`Split ${found.file} along its responsibilities`),
    detail: [
      `${found.file} has ${found.lines} lines, more than the ${maxLines} a source file may have.`,
      "Split it along its responsibilities into smaller modules without changing behaviour: move the code as it is, keep what the file exports reachable for its callers, and leave the tests passing.",
    ].join("\n"),
    priority: LONG_FILES_PRIORITY,
  };
}

export const DEFAULT_LONG_FILES_LIMIT = 50;

export interface LongFilesSourceOptions {
  /** The target repository's checkout. */
  readonly repoPath: string;
  /** The most lines a file may have and be no work (`limits.longFileLines`). @default 300 */
  readonly maxLines?: number;
  /** The most items of one scan, in the order of their paths. @default 50 */
  readonly limit?: number;
  /** Lists the directories and reads the source files. @default the disk */
  readonly files?: RepoFiles;
}

/**
 * The source files below the checkout's `src/`, as paths in the repository, in the order of
 * those paths. `node_modules` is not entered, and a checkout without `src/` has no source file.
 */
export async function sourceFiles(root: string, files: RepoFiles): Promise<string[]> {
  try {
    return await filesBelow(root, join(root, SOURCE_DIR), files, {
      yields: isSourceFile,
      enters: (name) => name !== DEPENDENCIES_DIR,
    });
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
}

/** The source files below `src/` with more lines than a file may have, one item for each file. */
export function longFilesSource(options: LongFilesSourceOptions): WorkSource {
  const files = options.files ?? DISK_FILES;
  const maxLines = options.maxLines ?? DEFAULT_LIMITS.longFileLines;
  const limit = options.limit ?? DEFAULT_LONG_FILES_LIMIT;
  const root = resolve(options.repoPath);
  return {
    name: LONG_FILES_SOURCE,
    collect: async () => {
      const items: BacklogItem[] = [];
      for (const file of await sourceFiles(root, files)) {
        if (items.length >= limit) break;
        const lines = countLines(await files.read(join(root, file)));
        if (lines > maxLines) items.push(longFileItem({ file, lines }, maxLines));
      }
      return items;
    },
  };
}

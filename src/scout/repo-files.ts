import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** One entry of a directory. A symbolic link is neither a file nor a directory. */
export interface DirEntry {
  readonly name: string;
  isFile(): boolean;
  isDirectory(): boolean;
}

/** What a source reads the checkout with; tests pass a fake. */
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

/** Which entries of the checkout a walk takes. */
export interface FileWalk {
  /** True for the name of a file the walk yields. */
  readonly yields: (name: string) => boolean;
  /** True for a directory the walk goes into, by its name and its path. */
  readonly enters: (name: string, path: string) => boolean;
}

/**
 * The files below `start` that the walk yields, as paths from `root` with `/` between their
 * parts, in the order of those paths. A symbolic link is not followed.
 */
export async function filesBelow(
  root: string,
  start: string,
  files: RepoFiles,
  walk: FileWalk,
): Promise<string[]> {
  const found: string[] = [];
  const pending = [start];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of await files.list(dir)) {
      const path = join(dir, entry.name);
      if (entry.isFile() && walk.yields(entry.name)) {
        found.push(relative(root, path).split(sep).join("/"));
      } else if (entry.isDirectory() && walk.enters(entry.name, path)) {
        pending.push(path);
      }
    }
  }
  return found.sort((a, b) => (a < b ? -1 : 1));
}

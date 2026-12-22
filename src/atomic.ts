import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Replaces a file in one step: the text goes to `<path>.tmp`, is flushed to disk and renamed over
 * the file. A kill at any moment leaves the previous content or the new one, never half of one.
 */
export function writeFileAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  // Flushed before the rename, so the name never points at unwritten data.
  writeFileSync(tmp, text, { flush: true });
  renameSync(tmp, path);
}

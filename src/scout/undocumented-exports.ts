/**
 * The Scout source for exported symbols without a doc comment.
 *
 * A file is read as lines of text, with no parser and no dependency. Known limitations:
 *
 * - A declaration is found only where it starts its line at column 0, with one space between its
 *   keywords, as a formatter writes it. A declaration inside a namespace is not found.
 * - Text inside a template literal is not told apart from code: a line of it that reads like an
 *   export is reported, and one that reads like a doc comment documents what follows.
 * - A block comment is followed only when it opens its line, not when it opens after code.
 * - Only the nearest non-blank line above a declaration is looked at, so a line comment or a
 *   decorator between a doc comment and its declaration leaves the declaration undocumented.
 */

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import type { BacklogItem } from "../item.ts";
import { sourceFiles } from "./long-files.ts";
import { DISK_FILES, type RepoFiles } from "./repo-files.ts";
import { oneLine, place, type WorkSource } from "./source.ts";

/** The source's name in the configuration, and what its ids start with. */
export const UNDOCUMENTED_EXPORTS_SOURCE = "undocumented-exports";

/** The kinds of exported declaration the scan reports. */
export type ExportKind = "function" | "class" | "interface" | "type";

/** One exported declaration with no doc comment above it. */
export interface UndocumentedExport {
  readonly kind: ExportKind;
  readonly name: string;
  /** The line the declaration starts on, counted from 1. */
  readonly line: number;
}

/**
 * How each kind of declaration starts, up to its name in the one group. `default` is read for a
 * function and a class, `async` and the star of a generator for a function, `abstract` for a
 * class. `export const`, an enum and a re-export start like none of them.
 */
const DECLARATIONS: readonly (readonly [ExportKind, RegExp])[] = [
  ["function", /^export (?:default )?(?:async )?function(?: | ?\* ?)([\p{ID_Continue}$]+)/u],
  ["class", /^export (?:default )?(?:abstract )?class ([\p{ID_Continue}$]+)/u],
  ["interface", /^export interface ([\p{ID_Continue}$]+)/u],
  ["type", /^export type ([\p{ID_Continue}$]+)/u],
];

/** What follows `class` where a default class has no name: a keyword, not a name. */
const HERITAGE_KEYWORDS = ["extends", "implements"];

/** The declaration a line starts, without its line: undefined when it starts none that counts. */
function declarationOn(line: string): Omit<UndocumentedExport, "line"> | undefined {
  for (const [kind, pattern] of DECLARATIONS) {
    const name = pattern.exec(line)?.[1];
    if (name !== undefined) return HERITAGE_KEYWORDS.includes(name) ? undefined : { kind, name };
  }
  return undefined;
}

/** A block comment: a doc comment, which opens with a slash and two stars, or any other. */
type BlockComment = "doc" | "plain";

/** What the scan knows about the lines above a line. */
interface Above {
  /** The block comment that is still open, if one is. */
  readonly open?: BlockComment;
  /** True when the nearest non-blank line above ends a doc comment. */
  readonly documented: boolean;
}

/** Above the first line, and below a line of code: no open comment and no doc comment. */
const CODE: Above = { documented: false };

/** How a doc comment opens. A slash, two stars and a slash is an empty plain comment. */
const DOC_OPENER = /^\/\*\*(?!\/)/;

/**
 * What is known below a line of a block comment. `rest` is that line, or what follows the
 * opener on the comment's first line. Code after the comment's end is the nearest line above
 * what follows, so a comment with code after it documents nothing.
 */
function belowComment(kind: BlockComment, rest: string): Above {
  const end = rest.indexOf("*/");
  if (end === -1) return { open: kind, documented: false };
  return { documented: kind === "doc" && rest.slice(end + 2).trim() === "" };
}

/** What is known below a line, from what was known above it. */
function below(above: Above, line: string): Above {
  const text = line.trim();
  if (above.open !== undefined) return belowComment(above.open, text);
  // A blank line between a doc comment and its declaration changes nothing.
  if (text === "") return above;
  if (!text.startsWith("/*")) return CODE;
  return belowComment(DOC_OPENER.test(text) ? "doc" : "plain", text.slice(2));
}

/**
 * The exported functions, classes, interfaces and type aliases of a file's text that have no doc
 * comment, in the order of the file. A doc comment is a block comment that opens with a slash
 * and two stars, on one line or several, empty or not, and ends on the nearest non-blank line
 * above the declaration. A declaration inside a block comment is none, and an overloaded
 * function counts once: its first signature decides.
 */
export function undocumentedExports(text: string): UndocumentedExport[] {
  const found: UndocumentedExport[] = [];
  const seen = new Set<string>();
  let above = CODE;
  text.split("\n").forEach((line, index) => {
    const declared = above.open === undefined ? declarationOn(line) : undefined;
    if (declared) {
      const key = `${declared.kind} ${declared.name}`;
      if (!above.documented && !seen.has(key)) found.push({ ...declared, line: index + 1 });
      seen.add(key);
    }
    above = below(above, line);
  });
  return found;
}

/** The exports of one file that have no doc comment. */
export interface UndocumentedFile {
  /** The file's path in the repository, with `/` between its parts. */
  readonly file: string;
  readonly exports: readonly UndocumentedExport[];
}

const HASH_CHARS = 12;

/**
 * The id of a file's item: the source's name and a hash of the file's path in the repository.
 * Neither a symbol's name nor a line number nor the file's text is part of it, so the file keeps
 * its id while its exports change. The hash keeps the id safe in a branch name whatever the path
 * holds.
 */
export function undocumentedExportsId(file: string): string {
  const hash = createHash("sha256").update(file).digest("hex").slice(0, HASH_CHARS);
  return `${UNDOCUMENTED_EXPORTS_SOURCE}-${hash}`;
}

/** After the items of every other source: nothing is broken, untested or unfinished. */
const UNDOCUMENTED_EXPORTS_PRIORITY = 5;

function exportCount(count: number): string {
  return count === 1 ? "1 export" : `${count} exports`;
}

/** The item of one file: it lists the file's undocumented exports and asks for their comments. */
export function undocumentedExportsItem(found: UndocumentedFile): BacklogItem {
  const count = exportCount(found.exports.length);
  return {
    id: undocumentedExportsId(found.file),
    source: UNDOCUMENTED_EXPORTS_SOURCE,
    title: oneLine(`Add doc comments to ${count} in ${found.file}`),
    detail: [
      `${found.file} has ${count} with no doc comment:`,
      ...found.exports.map(
        (symbol) => `- ${symbol.kind} ${symbol.name} (${place(found.file, symbol.line)})`,
      ),
      "Read what each of them does, then write a `/** ... */` doc comment directly above its declaration that accurately describes what the code does. Add comments only: change no behaviour, no signature and no export.",
    ].join("\n"),
    priority: UNDOCUMENTED_EXPORTS_PRIORITY,
  };
}

/** The most items one scan yields unless the options say otherwise. */
export const DEFAULT_UNDOCUMENTED_EXPORTS_LIMIT = 50;

/** What the source is given: the checkout to scan and, for tests, a fake of its files. */
export interface UndocumentedExportsSourceOptions {
  /** The target repository's checkout. */
  readonly repoPath: string;
  /** The most items of one scan, in the order of their paths. @default 50 */
  readonly limit?: number;
  /** Lists the directories and reads the source files. @default the disk */
  readonly files?: RepoFiles;
}

/**
 * The source files below `src/` with exported functions, classes, interfaces or type aliases
 * that have no doc comment, one item for each file, in the order of the paths.
 */
export function undocumentedExportsSource(options: UndocumentedExportsSourceOptions): WorkSource {
  const files = options.files ?? DISK_FILES;
  const limit = options.limit ?? DEFAULT_UNDOCUMENTED_EXPORTS_LIMIT;
  const root = resolve(options.repoPath);
  return {
    name: UNDOCUMENTED_EXPORTS_SOURCE,
    collect: async () => {
      const items: BacklogItem[] = [];
      for (const file of await sourceFiles(root, files)) {
        if (items.length >= limit) break;
        const exports = undocumentedExports(await files.read(join(root, file)));
        if (exports.length > 0) items.push(undocumentedExportsItem({ file, exports }));
      }
      return items;
    },
  };
}

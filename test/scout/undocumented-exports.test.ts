import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { isBacklogItem, itemSlug } from "../../src/item.ts";
import { DISK_FILES, type RepoFiles } from "../../src/scout/repo-files.ts";
import {
  DEFAULT_UNDOCUMENTED_EXPORTS_LIMIT,
  UNDOCUMENTED_EXPORTS_SOURCE,
  undocumentedExports,
  undocumentedExportsId,
  undocumentedExportsItem,
  undocumentedExportsSource,
} from "../../src/scout/undocumented-exports.ts";
import { tempDir } from "../helpers.ts";

const FIXTURES = fileURLToPath(new URL("../fixtures/undocumented-exports/", import.meta.url));

/**
 * The text of a fixture. The fixtures end in `.txt`, so that neither the type check nor the
 * linter takes them for code of this repository.
 */
function fixture(name: string): string {
  return readFileSync(join(FIXTURES, `${name}.txt`), "utf8");
}

const MIXED = "mixed.ts";
const DOCUMENTED = "documented.ts";
const OUT_OF_SCOPE = "out-of-scope.ts";

/** The undocumented exports of the mixed fixture, in the order of the file. */
const MIXED_EXPORTS = [
  { kind: "function", name: "reversed", line: 8 },
  { kind: "function", name: "load", line: 13 },
  { kind: "function", name: "walk", line: 18 },
  { kind: "class", name: "Shape", line: 29 },
  { kind: "interface", name: "Result", line: 36 },
  { kind: "type", name: "Pair", line: 43 },
  { kind: "type", name: "Table", line: 45 },
  { kind: "function", name: "parse", line: 56 },
  { kind: "class", name: "Main", line: 69 },
] as const;

/** A file's text from its lines. */
function text(...rows: string[]): string {
  return rows.join("\n");
}

/** The kind and the name of each finding of a text, as `kind name`. */
function found(source: string): string[] {
  return undocumentedExports(source).map((symbol) => `${symbol.kind} ${symbol.name}`);
}

/** A checkout in a temporary directory: each path holds the text of the fixture it names. */
function checkout(t: TestContext, layout: Readonly<Record<string, string>>): string {
  const dir = tempDir(t);
  for (const [path, name] of Object.entries(layout)) {
    const file = join(dir, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, fixture(name));
  }
  return dir;
}

/** A repository with undocumented exports where the source looks and where it must not. */
const REPOSITORY = {
  "src/list.ts": MIXED,
  "src/a/deep.ts": MIXED,
  "src/zoo.ts": MIXED,
  // Nothing to report: every export has its comment, or none of them is in scope.
  "src/documented.ts": DOCUMENTED,
  "src/out-of-scope.ts": OUT_OF_SCOPE,
  // No source files: a declaration file and other extensions.
  "src/types.d.ts": MIXED,
  "src/view.tsx": MIXED,
  "src/tool.js": MIXED,
  // Undocumented exports that are not below the checkout's own `src/`.
  "list.ts": MIXED,
  "lib/list.ts": MIXED,
  "test/list.test.ts": MIXED,
  "packages/app/src/list.ts": MIXED,
  "src/node_modules/dep/index.ts": MIXED,
};

/** The disk, with a record of what was read, as paths in the checkout. */
function recorded(root: string) {
  const read: string[] = [];
  const files: RepoFiles = {
    list: DISK_FILES.list,
    read: (path) => {
      read.push(relative(root, path).split(sep).join("/"));
      return DISK_FILES.read(path);
    },
  };
  return { files, read };
}

function sourceOf(repoPath: string, options: { limit?: number; files?: RepoFiles } = {}) {
  return undocumentedExportsSource({ repoPath, ...options });
}

test("exactly the undocumented functions, classes, interfaces and types are found, in the order of the file", () => {
  assert.deepEqual(undocumentedExports(fixture(MIXED)), MIXED_EXPORTS);
});

test("a fully documented file and a file of out-of-scope exports have nothing to list", () => {
  assert.deepEqual(undocumentedExports(fixture(DOCUMENTED)), []);
  assert.deepEqual(undocumentedExports(fixture(OUT_OF_SCOPE)), []);
  assert.deepEqual(undocumentedExports(""), []);
});

test("a doc comment is a block of a slash and two stars that ends on the nearest non-blank line above", () => {
  const declaration = "export function sort(): void {}";

  assert.deepEqual(found(text("/** Sorts. */", declaration)), []);
  assert.deepEqual(found(text("/**", " * Sorts.", " */", declaration)), []);
  assert.deepEqual(found(text("  /** Sorts. */  ", "", "   ", declaration)), []);
  assert.deepEqual(found(text("/** */", declaration)), []);
  assert.deepEqual(found(text("/***/", declaration)), []);
  assert.deepEqual(
    found(text("/**", "", " * Sorts, below a blank line.", "", " */", declaration)),
    [],
  );
  // What is no doc comment.
  assert.deepEqual(found(declaration), ["function sort"]);
  assert.deepEqual(found(text("// Sorts.", declaration)), ["function sort"]);
  assert.deepEqual(found(text("/* Sorts. */", declaration)), ["function sort"]);
  assert.deepEqual(found(text("/*", " * Sorts.", " */", declaration)), ["function sort"]);
  assert.deepEqual(found(text("/**/", declaration)), ["function sort"]);
  // A doc comment that is not the nearest non-blank line above.
  assert.deepEqual(found(text("/** Sorts. */", "const other = 1;", declaration)), [
    "function sort",
  ]);
  assert.deepEqual(found(text("/** Sorts. */", "// biome-ignore: a reason", declaration)), [
    "function sort",
  ]);
  assert.deepEqual(found(text("/** Sorts. */ const other = 1;", declaration)), ["function sort"]);
  assert.deepEqual(found(text("/**", " * Sorts.", " */ const other = 1;", declaration)), [
    "function sort",
  ]);
});

test("a doc comment documents the one declaration below it", () => {
  const source = text(
    "/** Sorts. */",
    "export function sort(): void {}",
    "export function reverse(): void {}",
    "",
    "export class List {}",
  );

  assert.deepEqual(undocumentedExports(source), [
    { kind: "function", name: "reverse", line: 3 },
    { kind: "class", name: "List", line: 5 },
  ]);
});

test("an export inside a block comment is none", () => {
  const source = text(
    "/*",
    "export function plain(): void {}",
    "*/",
    "/**",
    " * An example:",
    "export class InADocComment {}",
    "",
    "export interface AfterABlankLine {}",
    " */",
    "const local = 1;",
    "/* opened and",
    "closed */ export type Hidden = string;",
    "export type Seen = typeof local;",
  );

  assert.deepEqual(undocumentedExports(source), [{ kind: "type", name: "Seen", line: 13 }]);
});

test("a comment that never closes hides what follows it", () => {
  assert.deepEqual(found(text("/*/", "export function hidden(): void {}")), []);
  assert.deepEqual(found(text("/** Never closed.", "export class Hidden {}")), []);
});

test("each form of a function, a class, an interface and a type alias is read with its name", () => {
  const forms = [
    "export function plain() {}",
    "export async function later() {}",
    "export function* walk() {}",
    "export function *star() {}",
    "export function * spaced() {}",
    "export function*tight() {}",
    "export async function* stream() {}",
    "export default function main() {}",
    "export default async function start() {}",
    "export class List {}",
    "export abstract class Shape {}",
    "export default class App {}",
    "export default abstract class Base {}",
    "export class Stack<T> extends List {}",
    "export interface Options {}",
    "export interface Box<T> {}",
    "export type Order = string;",
    "export type Pair<T> = [T, T];",
    "export type $_Name9 = string;",
    "export function größe() {}",
  ];

  assert.deepEqual(found(forms.join("\n\n")), [
    "function plain",
    "function later",
    "function walk",
    "function star",
    "function spaced",
    "function tight",
    "function stream",
    "function main",
    "function start",
    "class List",
    "class Shape",
    "class App",
    "class Base",
    "class Stack",
    "interface Options",
    "interface Box",
    "type Order",
    "type Pair",
    "type $_Name9",
    "function größe",
  ]);
});

test("a default export without a name, and a declaration that does not start its line, are not read", () => {
  const forms = [
    "export default function () {}",
    "export default function* () {}",
    "export default async function () {}",
    "export default class {}",
    "export default class extends Base {}",
    "export default class implements Shape {}",
    "  export function indented() {}",
    "\texport class Tabbed {}",
    "const text = 1; export interface Late {}",
    "exported function notAnExport() {}",
    "export functions",
    "export typeof value;",
  ];

  assert.deepEqual(found(forms.join("\n")), []);
});

test("an overloaded function is reported once, at its first signature", () => {
  const overloads = [
    "export function pick(value: string): string;",
    "export function pick(value: number): number;",
    "export function pick(value: unknown): unknown {",
    "  return value;",
    "}",
  ];

  assert.deepEqual(undocumentedExports(text(...overloads)), [
    { kind: "function", name: "pick", line: 1 },
  ]);
  assert.deepEqual(undocumentedExports(text("/** Picks. */", ...overloads)), []);
  // A comment on a later signature does not document the function.
  assert.deepEqual(
    undocumentedExports(text(overloads[0] ?? "", "/** Picks. */", ...overloads.slice(1))),
    [{ kind: "function", name: "pick", line: 1 }],
  );
  // The same name of another kind is another symbol.
  assert.deepEqual(found(text("export interface Pick {}", "export function Pick() {}")), [
    "interface Pick",
    "function Pick",
  ]);
});

test("the lines are counted from 1, with either line break", () => {
  const rows = ["", "/** Sorts. */", "export function sort() {}", "", "export class List {}"];

  assert.deepEqual(undocumentedExports(rows.join("\n")), [
    { kind: "class", name: "List", line: 5 },
  ]);
  assert.deepEqual(undocumentedExports(rows.join("\r\n")), [
    { kind: "class", name: "List", line: 5 },
  ]);
  assert.deepEqual(undocumentedExports(`${rows.join("\n")}\n`), [
    { kind: "class", name: "List", line: 5 },
  ]);
});

test("the scan of a text is the same every time", () => {
  assert.deepEqual(undocumentedExports(fixture(MIXED)), undocumentedExports(fixture(MIXED)));
});

test("every export of the source's own module has a doc comment", () => {
  const own = new URL("../../src/scout/undocumented-exports.ts", import.meta.url);

  assert.deepEqual(undocumentedExports(readFileSync(own, "utf8")), []);
});

test("a file becomes one item that lists its exports and asks for accurate comments", () => {
  const item = undocumentedExportsItem({
    file: "src/list.ts",
    exports: [
      { kind: "function", name: "sort", line: 12 },
      { kind: "class", name: "List", line: 30 },
      { kind: "interface", name: "Options", line: 41 },
      { kind: "type", name: "Order", line: 44 },
    ],
  });

  assert.deepEqual(item, {
    id: undocumentedExportsId("src/list.ts"),
    source: "undocumented-exports",
    title: "Add doc comments to 4 exports in src/list.ts",
    detail: [
      "src/list.ts has 4 exports with no doc comment:",
      "- function sort (src/list.ts:12)",
      "- class List (src/list.ts:30)",
      "- interface Options (src/list.ts:41)",
      "- type Order (src/list.ts:44)",
      "Read what each of them does, then write a `/** ... */` doc comment directly above its declaration that accurately describes what the code does. Add comments only: change no behaviour, no signature and no export.",
    ].join("\n"),
    priority: 5,
  });
  assert.ok(isBacklogItem(item));
  const one = undocumentedExportsItem({
    file: "src/a.ts",
    exports: [{ kind: "type", name: "A", line: 1 }],
  });
  assert.equal(one.title, "Add doc comments to 1 export in src/a.ts");
  assert.equal(one.detail.split("\n")[0], "src/a.ts has 1 export with no doc comment:");
});

test("an id is the source and the file's path, safe as a branch name", () => {
  const id = undocumentedExportsId("src/Some Dir/list.ts");

  assert.equal(UNDOCUMENTED_EXPORTS_SOURCE, "undocumented-exports");
  assert.match(id, /^undocumented-exports-[0-9a-f]{12}$/);
  assert.equal(itemSlug(id), id);
  assert.equal(undocumentedExportsId("src/Some Dir/list.ts"), id);
  assert.notEqual(undocumentedExportsId("src/some dir/list.ts"), id);
  assert.notEqual(undocumentedExportsId("src/list.ts"), undocumentedExportsId("src/a/list.ts"));
});

test("an id does not depend on the file's symbols or their lines", () => {
  const before = undocumentedExportsItem({
    file: "src/list.ts",
    exports: [
      { kind: "function", name: "sort", line: 12 },
      { kind: "class", name: "List", line: 30 },
    ],
  });
  const after = undocumentedExportsItem({
    file: "src/list.ts",
    exports: [{ kind: "type", name: "Order", line: 3 }],
  });

  assert.equal(after.id, before.id);
  assert.notEqual(after.detail, before.detail);
});

test("the source yields one item for each file below src/ with undocumented exports, in the order of the paths", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const { files, read } = recorded(repo);
  const source = sourceOf(repo, { files });

  const items = await source.collect();

  assert.equal(source.name, "undocumented-exports");
  assert.deepEqual(
    items.map((item) => [item.id, item.title]),
    [
      [undocumentedExportsId("src/a/deep.ts"), "Add doc comments to 9 exports in src/a/deep.ts"],
      [undocumentedExportsId("src/list.ts"), "Add doc comments to 9 exports in src/list.ts"],
      [undocumentedExportsId("src/zoo.ts"), "Add doc comments to 9 exports in src/zoo.ts"],
    ],
  );
  assert.ok(items.every(isBacklogItem));
  assert.equal(new Set(items.map((item) => item.id)).size, 3);
  assert.deepEqual(items[1]?.detail.split("\n").slice(0, -1), [
    "src/list.ts has 9 exports with no doc comment:",
    ...MIXED_EXPORTS.map(
      (symbol) => `- ${symbol.kind} ${symbol.name} (src/list.ts:${symbol.line})`,
    ),
  ]);
  assert.match(items[1]?.detail ?? "", /accurately describes what the code does.* no behaviour/);
  // Only the source files below `src/` are opened.
  assert.deepEqual(read, [
    "src/a/deep.ts",
    "src/documented.ts",
    "src/list.ts",
    "src/out-of-scope.ts",
    "src/zoo.ts",
  ]);
});

test("two scans of the same tree return the same ids in the same order", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const source = sourceOf(repo);

  const first = await source.collect();

  assert.equal(first.length, 3);
  assert.deepEqual(await source.collect(), first);
  assert.deepEqual(await sourceOf(repo).collect(), first);
});

test("the ids do not depend on where the checkout is", async (t) => {
  const ids = async (repo: string) => (await sourceOf(repo).collect()).map((item) => item.id);

  const first = await ids(checkout(t, REPOSITORY));

  assert.equal(first.length, 3);
  assert.deepEqual(await ids(checkout(t, REPOSITORY)), first);
});

test("a file keeps its id when an undocumented symbol is added or removed", async (t) => {
  const repo = checkout(t, { "src/list.ts": MIXED });
  const file = join(repo, "src", "list.ts");
  const [before] = await sourceOf(repo).collect();

  appendFileSync(file, "\nexport function added(): void {}\n");
  const [grown] = await sourceOf(repo).collect();
  writeFileSync(file, "export interface Left {}\n");
  const [shrunk] = await sourceOf(repo).collect();

  assert.equal(before?.id, undocumentedExportsId("src/list.ts"));
  assert.equal(grown?.id, before?.id);
  assert.equal(shrunk?.id, before?.id);
  assert.equal(before?.title, "Add doc comments to 9 exports in src/list.ts");
  assert.equal(grown?.title, "Add doc comments to 10 exports in src/list.ts");
  assert.match(grown?.detail ?? "", /\n- function added \(src\/list\.ts:71\)\n/);
  assert.equal(shrunk?.title, "Add doc comments to 1 export in src/list.ts");
});

test("the first files are kept when there are more than the limit, and no more are read", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const { files, read } = recorded(repo);

  const items = await sourceOf(repo, { files, limit: 2 }).collect();

  assert.equal(DEFAULT_UNDOCUMENTED_EXPORTS_LIMIT, 50);
  assert.deepEqual(
    items.map((item) => item.id),
    [undocumentedExportsId("src/a/deep.ts"), undocumentedExportsId("src/list.ts")],
  );
  assert.deepEqual(read, ["src/a/deep.ts", "src/documented.ts", "src/list.ts"]);
});

test("no undocumented export is no work, and so is a checkout without src/", async (t) => {
  const clean = checkout(t, { "src/documented.ts": DOCUMENTED, "src/a/consts.ts": OUT_OF_SCOPE });
  const noSrc = checkout(t, { "lib/list.ts": MIXED, "list.ts": MIXED });

  assert.deepEqual(await sourceOf(clean).collect(), []);
  assert.deepEqual(await sourceOf(noSrc).collect(), []);
  assert.deepEqual(await sourceOf(tempDir(t)).collect(), []);
  assert.deepEqual(await sourceOf(join(noSrc, "missing")).collect(), []);
});

test("a checkout that cannot be listed or read is an error", async (t) => {
  const repo = checkout(t, { "src/list.ts": MIXED });
  const denied = async () => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  };

  await assert.rejects(
    sourceOf(repo, { files: { list: denied, read: DISK_FILES.read } }).collect(),
    /permission denied/,
  );
  await assert.rejects(
    sourceOf(repo, { files: { list: DISK_FILES.list, read: denied } }).collect(),
    /permission denied/,
  );
});

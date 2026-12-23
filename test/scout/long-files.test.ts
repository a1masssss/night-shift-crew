import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { DEFAULT_LIMITS } from "../../src/config.ts";
import { isBacklogItem, itemSlug } from "../../src/item.ts";
import {
  countLines,
  DEFAULT_LONG_FILES_LIMIT,
  isSourceFile,
  longFileId,
  longFileItem,
  longFilesSource,
} from "../../src/scout/long-files.ts";
import { DISK_FILES, type RepoFiles } from "../../src/scout/repo-files.ts";
import { tempDir } from "../helpers.ts";

/** A text of `count` lines, each ended by a line break. */
function linesOf(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `export const value${index} = ${index};\n`,
  ).join("");
}

/** A checkout in a temporary directory: each path holds the text given for it. */
function checkout(t: TestContext, layout: Readonly<Record<string, string>>): string {
  const dir = tempDir(t);
  for (const [path, text] of Object.entries(layout)) {
    const file = join(dir, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return dir;
}

/** The limit of the fixtures: a file of six lines is too long. */
const MAX_LINES = 5;

/** A repository with long files where the source looks and where it must not. */
const REPOSITORY = {
  "src/over.ts": linesOf(6),
  "src/a/b.ts": linesOf(7),
  // The same six lines, without the line break that ends the text.
  "src/bare.ts": linesOf(6).trimEnd(),
  // Not longer than the limit: exactly at it, with and without the last line break, and below.
  "src/at.ts": linesOf(5),
  "src/at-bare.ts": linesOf(5).trimEnd(),
  "src/under.ts": linesOf(2),
  "src/empty.ts": "",
  // No source files: a declaration file and other extensions.
  "src/types.d.ts": linesOf(9),
  "src/view.tsx": linesOf(9),
  "src/tool.js": linesOf(9),
  "src/notes.md": linesOf(9),
  // Long files that are not below the checkout's own `src/`.
  "long.ts": linesOf(9),
  "lib/long.ts": linesOf(9),
  "test/long.test.ts": linesOf(9),
  "packages/app/src/long.ts": linesOf(9),
  "src/node_modules/dep/index.ts": linesOf(9),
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
  return longFilesSource({ repoPath, maxLines: MAX_LINES, ...options });
}

test("every line counts, and the line break that ends the text adds none", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a"), 1);
  assert.equal(countLines("a\n"), 1);
  assert.equal(countLines("\n"), 1);
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\nb\n"), 2);
  // A blank line and a comment are lines like any other.
  assert.equal(countLines("a\n\n// b\n"), 3);
  assert.equal(countLines("a\r\nb\r\n"), 2);
  assert.equal(countLines(linesOf(300)), 300);
});

test("a source file is a TypeScript file that is no declaration file", () => {
  const names = ["a.ts", "a.test.ts", "index.ts"];

  assert.deepEqual(names.filter(isSourceFile), names);
  assert.deepEqual(
    ["a.d.ts", "a.tsx", "a.js", "a.mts", "a.ts.txt", "a.md", "ts"].filter(isSourceFile),
    [],
  );
});

test("a long file becomes one item that asks to split it without changing behaviour", () => {
  const item = longFileItem({ file: "src/list.ts", lines: 412 }, 300);

  assert.deepEqual(item, {
    id: longFileId("src/list.ts"),
    source: "long-files",
    title: "Split src/list.ts along its responsibilities",
    detail: [
      "src/list.ts has 412 lines, more than the 300 a source file may have.",
      "Split it along its responsibilities into smaller modules without changing behaviour: move the code as it is, keep what the file exports reachable for its callers, and leave the tests passing.",
    ].join("\n"),
    priority: 4,
  });
  assert.ok(isBacklogItem(item));
});

test("an id is the source and the file's path, safe as a branch name", () => {
  const id = longFileId("src/Some Dir/list.ts");

  assert.match(id, /^long-files-[0-9a-f]{12}$/);
  assert.equal(itemSlug(id), id);
  assert.equal(longFileId("src/Some Dir/list.ts"), id);
  assert.notEqual(longFileId("src/some dir/list.ts"), id);
  assert.notEqual(longFileId("src/list.ts"), longFileId("src/a/list.ts"));
});

test("an id does not depend on the file's length or on the limit", () => {
  const before = longFileItem({ file: "src/list.ts", lines: 301 }, 300);
  const after = longFileItem({ file: "src/list.ts", lines: 900 }, 200);

  assert.equal(after.id, before.id);
  assert.notEqual(after.detail, before.detail);
});

test("the source yields one item for each file below src/ over the limit, in the order of the paths", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const { files, read } = recorded(repo);
  const source = sourceOf(repo, { files });

  const items = await source.collect();

  assert.equal(source.name, "long-files");
  assert.deepEqual(
    items.map((item) => [item.id, item.title]),
    [
      [longFileId("src/a/b.ts"), "Split src/a/b.ts along its responsibilities"],
      [longFileId("src/bare.ts"), "Split src/bare.ts along its responsibilities"],
      [longFileId("src/over.ts"), "Split src/over.ts along its responsibilities"],
    ],
  );
  assert.ok(items.every(isBacklogItem));
  assert.equal(new Set(items.map((item) => item.id)).size, 3);
  assert.deepEqual(
    items.map((item) => item.detail.split("\n")[0]),
    [
      "src/a/b.ts has 7 lines, more than the 5 a source file may have.",
      "src/bare.ts has 6 lines, more than the 5 a source file may have.",
      "src/over.ts has 6 lines, more than the 5 a source file may have.",
    ],
  );
  assert.match(items[0]?.detail ?? "", /along its responsibilities .* without changing behaviour/);
  // Only the source files below `src/` are opened.
  assert.deepEqual(read, [
    "src/a/b.ts",
    "src/at-bare.ts",
    "src/at.ts",
    "src/bare.ts",
    "src/empty.ts",
    "src/over.ts",
    "src/under.ts",
  ]);
});

test("a file keeps its id when it grows", async (t) => {
  const repo = checkout(t, { "src/over.ts": linesOf(6) });
  const [before] = await sourceOf(repo).collect();
  appendFileSync(join(repo, "src", "over.ts"), linesOf(4));

  const [after] = await sourceOf(repo).collect();

  assert.equal(after?.id, before?.id);
  assert.equal(after?.id, longFileId("src/over.ts"));
  assert.match(before?.detail ?? "", /^src\/over\.ts has 6 lines,/);
  assert.match(after?.detail ?? "", /^src\/over\.ts has 10 lines,/);
});

test("the ids do not depend on where the checkout is", async (t) => {
  const ids = async (repo: string) => (await sourceOf(repo).collect()).map((item) => item.id);

  const first = await ids(checkout(t, REPOSITORY));

  assert.equal(first.length, 3);
  assert.deepEqual(await ids(checkout(t, REPOSITORY)), first);
});

test("a file may have 300 lines when no limit is given", async (t) => {
  const repo = checkout(t, { "src/fits.ts": linesOf(300), "src/long.ts": linesOf(301) });

  const items = await longFilesSource({ repoPath: repo }).collect();

  assert.equal(DEFAULT_LIMITS.longFileLines, 300);
  assert.deepEqual(
    items.map((item) => [item.id, item.detail.split("\n")[0]]),
    [
      [
        longFileId("src/long.ts"),
        "src/long.ts has 301 lines, more than the 300 a source file may have.",
      ],
    ],
  );
});

test("the first files are kept when there are more than the limit, and no more are read", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const { files, read } = recorded(repo);

  const items = await sourceOf(repo, { files, limit: 2 }).collect();

  assert.equal(DEFAULT_LONG_FILES_LIMIT, 50);
  assert.deepEqual(
    items.map((item) => item.id),
    [longFileId("src/a/b.ts"), longFileId("src/bare.ts")],
  );
  assert.deepEqual(read, ["src/a/b.ts", "src/at-bare.ts", "src/at.ts", "src/bare.ts"]);
});

test("a symbolic link is not followed, to a directory or to a file", async (t) => {
  const repo = checkout(t, { "src/over.ts": linesOf(6) });
  const outside = checkout(t, { "lib/other.ts": linesOf(6) });
  symlinkSync(join(outside, "lib"), join(repo, "src", "linked"), "dir");
  symlinkSync(join(repo, "src", "over.ts"), join(repo, "src", "again.ts"), "file");

  const items = await sourceOf(repo).collect();

  assert.deepEqual(
    items.map((item) => item.id),
    [longFileId("src/over.ts")],
  );
});

test("no long file is no work, and so is a checkout without src/", async (t) => {
  const short = checkout(t, { "src/at.ts": linesOf(5), "src/a/under.ts": linesOf(1) });
  const noSrc = checkout(t, { "lib/long.ts": linesOf(9), "long.ts": linesOf(9) });

  assert.deepEqual(await sourceOf(short).collect(), []);
  assert.deepEqual(await sourceOf(noSrc).collect(), []);
  assert.deepEqual(await sourceOf(tempDir(t)).collect(), []);
  assert.deepEqual(await sourceOf(join(noSrc, "missing")).collect(), []);
});

test("a checkout that cannot be listed or read is an error", async (t) => {
  const repo = checkout(t, { "src/over.ts": linesOf(6) });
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

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { STATE_DIR } from "../../src/config.ts";
import { isBacklogItem, itemSlug } from "../../src/item.ts";
import { DISK_FILES, type RepoFiles } from "../../src/scout/repo-files.ts";
import {
  DYNAMIC_NAME,
  isTestFile,
  skippedTests,
  skippedTestsId,
  skippedTestsItem,
  skippedTestsSource,
} from "../../src/scout/skipped-tests.ts";
import { worktreesDirOf } from "../../src/worktree.ts";
import { tempDir } from "../helpers.ts";

const FIXTURES = fileURLToPath(new URL("../fixtures/skipped-tests/", import.meta.url));

/**
 * The text of a fixture. The fixtures end in `.txt`, so that neither the test runner nor the
 * source itself, on a scan of this repository, takes them for test files.
 */
function fixture(name: string): string {
  return readFileSync(join(FIXTURES, `${name}.txt`), "utf8");
}

const MARKERS = "markers.test.ts";
const CLEAN = "clean.test.ts";
const TODO = "todo.spec.cjs";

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

/** A repository with test files where the source looks and where it must not. */
const REPOSITORY = {
  "src/list.test.ts": MARKERS,
  "src/clean.test.ts": CLEAN,
  "web/export.spec.cjs": TODO,
  "packages/app/src/app.test.tsx": TODO,
  // No test files: a name without `.test.` or `.spec.`, and an extension that is no code.
  "src/list.ts": MARKERS,
  "src/test.ts": MARKERS,
  "docs/list.test.md": MARKERS,
  // Directories that are not the repository's own code.
  "node_modules/dep/dep.test.js": MARKERS,
  "packages/app/node_modules/dep/dep.test.js": MARKERS,
  ".nightshift/worktrees/todo-1/src/list.test.ts": MARKERS,
  ".git/refs/heads/fix.test.js": MARKERS,
};

/** The disk, with a record of what was listed and read, as paths in the checkout. */
function recorded(root: string) {
  const listed: string[] = [];
  const read: string[] = [];
  const at = (path: string) => relative(root, path).split(sep).join("/");
  const files: RepoFiles = {
    list: (dir) => {
      listed.push(at(dir));
      return DISK_FILES.list(dir);
    },
    read: (path) => {
      read.push(at(path));
      return DISK_FILES.read(path);
    },
  };
  return { files, listed, read };
}

function sourceOf(repoPath: string, options: { limit?: number; files?: RepoFiles } = {}) {
  return skippedTestsSource({
    repoPath,
    worktreesDir: worktreesDirOf(join(repoPath, STATE_DIR)),
    ...options,
  });
}

test("the four markers are found in the order of the file, each with its name", () => {
  assert.deepEqual(skippedTests(fixture(MARKERS)), [
    { name: "sorts an empty list", marker: "skip" },
    { name: 'keeps "equal" strings in order', marker: "skip" },
    { name: "sorts by locale", marker: "skip" },
    { name: "handles duplicates", marker: "todo" },
    { name: DYNAMIC_NAME, marker: "skip" },
    { name: DYNAMIC_NAME, marker: "skip" },
    { name: DYNAMIC_NAME, marker: "skip" },
    { name: "reads its options, (brackets) and all", marker: "skip" },
    { name: "it's sorted", marker: "skip" },
  ]);
  assert.equal(DYNAMIC_NAME, "(dynamic name)");
});

test("a file whose tests all run has nothing to list", () => {
  assert.deepEqual(skippedTests(fixture(CLEAN)), []);
  assert.deepEqual(skippedTests(""), []);
});

test("a call that is cut off or has no name still counts, without a name", () => {
  const call = (rest: string) => skippedTests(`${["test", "skip"].join(".")}${rest}`);

  assert.deepEqual(call("()"), [{ name: DYNAMIC_NAME, marker: "skip" }]);
  assert.deepEqual(call('("never closed'), [{ name: DYNAMIC_NAME, marker: "skip" }]);
  assert.deepEqual(call("(name"), [{ name: DYNAMIC_NAME, marker: "skip" }]);
  assert.deepEqual(call(' ("a space before the bracket")'), [
    { name: "a space before the bracket", marker: "skip" },
  ]);
  assert.deepEqual(call(" is prose, not a call"), []);
});

test("this file is no finding of its own source", () => {
  // The file is matched as text, so a marker spelled out here would be work for the crew.
  assert.deepEqual(skippedTests(readFileSync(fileURLToPath(import.meta.url), "utf8")), []);
});

test("a test file has .test. or .spec. in its name and a code extension", () => {
  const names = ["a.test.ts", "a.spec.tsx", "a.test.js", "a.spec.jsx", "a.test.mjs", "a.spec.cjs"];

  assert.deepEqual(names.filter(isTestFile), names);
  assert.equal(isTestFile("a.test.d.ts"), true);
  assert.deepEqual(
    ["a.ts", "test.ts", "spec.js", "a.test.md", "a.test.ts.txt", "a.test.json", "atest.ts"].filter(
      isTestFile,
    ),
    [],
  );
});

test("a file becomes one item that lists its tests", () => {
  const item = skippedTestsItem({
    file: "src/list.test.ts",
    tests: [
      { name: "sorts an empty list", marker: "skip" },
      { name: DYNAMIC_NAME, marker: "skip" },
      { name: "handles duplicates", marker: "todo" },
    ],
  });

  assert.deepEqual(item, {
    id: skippedTestsId("src/list.test.ts"),
    source: "skipped-tests",
    title: "Enable 3 tests marked skip or todo in src/list.test.ts",
    detail: [
      "src/list.test.ts has 3 tests marked skip or todo:",
      "- sorts an empty list (skip)",
      "- (dynamic name) (skip)",
      "- handles duplicates (todo)",
      "Make each of them run and pass: write the body of a todo test, fix what a skipped test waits for, then remove the marker. Do not delete a test or weaken what it asserts.",
    ].join("\n"),
    priority: 3,
  });
  const one = skippedTestsItem({ file: "a.test.ts", tests: [{ name: "a", marker: "todo" }] });
  assert.equal(one.title, "Enable 1 test marked skip or todo in a.test.ts");
});

test("an item lists the first fifty names and counts the rest", () => {
  const tests = Array.from({ length: 53 }, (_, index) => ({
    name: `case ${index}`,
    marker: "skip" as const,
  }));

  const rows = skippedTestsItem({ file: "a.test.ts", tests }).detail.split("\n");

  assert.equal(rows.length, 53);
  assert.equal(rows[0], "a.test.ts has 53 tests marked skip or todo:");
  assert.equal(rows[50], "- case 49 (skip)");
  assert.equal(rows[51], "- and 3 more");
});

test("an id is the source and the file's path, safe as a branch name", () => {
  const id = skippedTestsId("src/Some Dir/list.test.ts");

  assert.match(id, /^skipped-tests-[0-9a-f]{12}$/);
  assert.equal(itemSlug(id), id);
  assert.equal(skippedTestsId("src/Some Dir/list.test.ts"), id);
  assert.notEqual(skippedTestsId("src/some dir/list.test.ts"), id);
  assert.notEqual(skippedTestsId("src/list.test.ts"), skippedTestsId("lib/list.test.ts"));
});

test("an id survives a change of the file's tests", () => {
  const before = skippedTestsItem({
    file: "src/list.test.ts",
    tests: [
      { name: "sorts an empty list", marker: "skip" },
      { name: "handles duplicates", marker: "todo" },
    ],
  });
  const after = skippedTestsItem({
    file: "src/list.test.ts",
    tests: [{ name: "handles duplicate numbers", marker: "skip" }],
  });

  assert.equal(after.id, before.id);
  assert.notEqual(after.detail, before.detail);
});

test("the source yields one item for each test file with a marker, in the order of the paths", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const { files, listed, read } = recorded(repo);
  const source = sourceOf(repo, { files });

  const items = await source.collect();

  assert.equal(source.name, "skipped-tests");
  assert.deepEqual(
    items.map((item) => [item.id, item.title]),
    [
      [
        skippedTestsId("packages/app/src/app.test.tsx"),
        "Enable 1 test marked skip or todo in packages/app/src/app.test.tsx",
      ],
      [
        skippedTestsId("src/list.test.ts"),
        "Enable 9 tests marked skip or todo in src/list.test.ts",
      ],
      [
        skippedTestsId("web/export.spec.cjs"),
        "Enable 1 test marked skip or todo in web/export.spec.cjs",
      ],
    ],
  );
  assert.ok(items.every(isBacklogItem));
  assert.match(items[2]?.detail ?? "", /\n- exports the list as CSV \(todo\)\n/);
  // No other file is opened, and no directory of dependencies, of git or of the crew is entered.
  assert.deepEqual(read, [
    "packages/app/src/app.test.tsx",
    "src/clean.test.ts",
    "src/list.test.ts",
    "web/export.spec.cjs",
  ]);
  assert.deepEqual(listed.sort(), [
    "",
    ".nightshift",
    "docs",
    "packages",
    "packages/app",
    "packages/app/src",
    "src",
    "web",
  ]);
});

test("a symbolic link is not followed, to a directory or to a file", async (t) => {
  const repo = checkout(t, { "src/list.test.ts": MARKERS });
  const outside = checkout(t, { "lib/other.test.ts": MARKERS });
  symlinkSync(join(outside, "lib"), join(repo, "linked"), "dir");
  symlinkSync(join(repo, "src", "list.test.ts"), join(repo, "src", "again.test.ts"), "file");

  const items = await sourceOf(repo).collect();

  assert.deepEqual(
    items.map((item) => item.id),
    [skippedTestsId("src/list.test.ts")],
  );
});

test("the ids do not depend on where the checkout is", async (t) => {
  const ids = async (repo: string) => (await sourceOf(repo).collect()).map((item) => item.id);

  const first = await ids(checkout(t, REPOSITORY));

  assert.equal(first.length, 3);
  assert.deepEqual(await ids(checkout(t, REPOSITORY)), first);
});

test("the first files are kept when there are more than the limit, and no more are read", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const { files, read } = recorded(repo);

  const items = await sourceOf(repo, { files, limit: 2 }).collect();

  assert.deepEqual(
    items.map((item) => item.id),
    [skippedTestsId("packages/app/src/app.test.tsx"), skippedTestsId("src/list.test.ts")],
  );
  assert.deepEqual(read, [
    "packages/app/src/app.test.tsx",
    "src/clean.test.ts",
    "src/list.test.ts",
  ]);
});

test("no marker is no work, and a checkout that cannot be read is an error", async (t) => {
  const repo = checkout(t, { "src/clean.test.ts": CLEAN, "src/list.ts": MARKERS });
  const unreadable: RepoFiles = {
    list: DISK_FILES.list,
    read: async () => {
      throw new Error("permission denied");
    },
  };

  assert.deepEqual(await sourceOf(repo).collect(), []);
  assert.deepEqual(await sourceOf(tempDir(t)).collect(), []);
  await assert.rejects(sourceOf(join(repo, "missing")).collect(), /ENOENT/);
  await assert.rejects(sourceOf(repo, { files: unreadable }).collect(), /permission denied/);
});

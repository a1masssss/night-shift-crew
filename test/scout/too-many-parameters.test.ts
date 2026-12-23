import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { after, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_LIMITS } from "../../src/config.ts";
import { isBacklogItem, itemSlug } from "../../src/item.ts";
import { DISK_FILES, type RepoFiles } from "../../src/scout/repo-files.ts";
import {
  DEFAULT_TOO_MANY_PARAMETERS_LIMIT,
  type DeclaredFunction,
  type FunctionReader,
  openFunctionReader,
  TOO_MANY_PARAMETERS_SOURCE,
  type TooManyParametersSourceOptions,
  tooManyParameters,
  tooManyParametersId,
  tooManyParametersItem,
  tooManyParametersSource,
  UNNAMED_FUNCTION,
} from "../../src/scout/too-many-parameters.ts";
import { tempDir } from "../helpers.ts";

const FIXTURES = fileURLToPath(new URL("../fixtures/too-many-parameters/", import.meta.url));

/**
 * The text of a fixture. The fixtures end in `.txt`, so that neither the type check nor the
 * linter takes them for code of this repository.
 */
function fixture(name: string): string {
  return readFileSync(join(FIXTURES, `${name}.txt`), "utf8");
}

const MIXED = "mixed.ts";
const WITHIN = "within.ts";
const NOT_COUNTED = "not-counted.ts";
const NAMES = "names.ts";

/** One reader for the tests that read a text directly; the compiler stops with the file. */
const reader = openFunctionReader();
after(() => reader.close());

/** The functions of a text with more parameters than `maxParameters`. */
function over(text: string, maxParameters = 4): DeclaredFunction[] {
  return tooManyParameters(reader.functionsOf(text), maxParameters);
}

/** The functions of the mixed fixture with more than four parameters, in the order of the file. */
const MIXED_OVER = [
  { name: "five", line: 4, parameters: 5 },
  { name: "spread", line: 19, parameters: 5 },
  { name: "Shape.resize", line: 29, parameters: 6 },
  { name: "Shape.of", line: 40, parameters: 5 },
  { name: "arrow", line: 49, parameters: 5 },
  { name: "expression", line: 51, parameters: 6 },
  { name: "inner", line: 59, parameters: 7 },
  { name: "default", line: 65, parameters: 5 },
];

/** The lines of the mixed fixture's items that list its functions. */
function mixedRows(file: string): string[] {
  return MIXED_OVER.map(
    (found) => `- ${found.name} (${file}:${found.line}): ${found.parameters} parameters`,
  );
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

/** A repository with long parameter lists where the source looks and where it must not. */
const REPOSITORY = {
  "src/list.ts": MIXED,
  "src/a/deep.ts": MIXED,
  "src/zoo.ts": NAMES,
  // Nothing to report: every function is within the threshold, or none of them is counted.
  "src/within.ts": WITHIN,
  "src/not-counted.ts": NOT_COUNTED,
  // No source files: a declaration file and other extensions.
  "src/types.d.ts": MIXED,
  "src/view.tsx": MIXED,
  "src/tool.js": MIXED,
  // Long parameter lists that are not below the checkout's own `src/`.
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

/** A way to open readers that counts the ones opened and closed; `fail` makes a read throw. */
function counted(fail?: Error) {
  const counts = { opened: 0, closed: 0 };
  const open = (): FunctionReader => {
    const opened = openFunctionReader();
    counts.opened += 1;
    return {
      functionsOf: (text) => {
        if (fail) throw fail;
        return opened.functionsOf(text);
      },
      close: () => {
        counts.closed += 1;
        opened.close();
      },
    };
  };
  return { open, counts };
}

function sourceOf(repoPath: string, options: Partial<TooManyParametersSourceOptions> = {}) {
  return tooManyParametersSource({ repoPath, ...options });
}

test("exactly the functions, methods and variables with more than four parameters are found, in the order of the file", () => {
  assert.deepEqual(over(fixture(MIXED)), MIXED_OVER);
});

test("every counted declaration is read with its parameters: this is none, a rest and a destructured parameter are one", () => {
  assert.deepEqual(
    reader.functionsOf(fixture(MIXED)).map((found) => [found.name, found.parameters]),
    [
      ["five", 5],
      ["four", 4],
      ["bound", 4],
      ["spread", 5],
      ["Shape.resize", 6],
      ["Shape.of", 5],
      ["Shape.area", 2],
      ["arrow", 5],
      ["expression", 6],
      ["small", 2],
      ["outer", 1],
      ["inner", 7],
      [UNNAMED_FUNCTION, 5],
    ],
  );
  assert.deepEqual(
    reader.functionsOf(fixture(WITHIN)).map((found) => [found.name, found.parameters]),
    [
      ["none", 0],
      ["four", 4],
      ["receiver", 4],
      ["options", 2],
      ["Box.put", 4],
      ["arrow", 4],
      ["expression", 3],
    ],
  );
});

test("more than the threshold is strictly more: a function of exactly that many parameters is not one", () => {
  const names = (maxParameters: number) =>
    over(fixture(MIXED), maxParameters).map((found) => found.name);

  assert.deepEqual(over(fixture(WITHIN)), []);
  assert.deepEqual(names(5), ["Shape.resize", "expression", "inner"]);
  assert.deepEqual(names(6), ["inner"]);
  assert.deepEqual(names(7), []);
  assert.deepEqual(
    over(fixture(WITHIN), 3).map((found) => found.name),
    ["four", "receiver", "Box.put", "arrow"],
  );
  // Every function of the file but `outer`, which has one parameter.
  assert.equal(over(fixture(MIXED), 1).length, 12);
});

test("constructors, signatures without a body, type members and inline callbacks are not counted", () => {
  assert.deepEqual(reader.functionsOf(fixture(NOT_COUNTED)), [
    { name: "Point.move", line: 16, parameters: 1 },
    { name: "pick", line: 30, parameters: 1 },
    { name: "make", line: 56, parameters: 0 },
  ]);
  assert.deepEqual(over(fixture(NOT_COUNTED)), []);
  assert.deepEqual(reader.functionsOf(""), []);
});

test("a function is listed by its name as the file writes it, on the line of that name", () => {
  assert.deepEqual(over(fixture(NAMES)), [
    { name: "Named.decorated", line: 5, parameters: 5 },
    { name: "Named.#hidden", line: 7, parameters: 5 },
    { name: 'Named.["computed"]', line: 9, parameters: 5 },
    { name: 'Named."quoted name"', line: 11, parameters: 5 },
    { name: "Named.stream", line: 13, parameters: 5 },
    // A class without a name of its own gives its methods none.
    { name: "run", line: 17, parameters: 5 },
    { name: "Kept.run", line: 21, parameters: 5 },
    { name: "run", line: 25, parameters: 5 },
    { name: "documented", line: 32, parameters: 5 },
    { name: "first", line: 34, parameters: 5 },
    { name: "second", line: 35, parameters: 5 },
    // The variable names the function, not the name of the function expression.
    { name: "legacy", line: 37, parameters: 5 },
  ]);
});

test("the lines are counted from 1, with either line break", () => {
  const rows = ["", "// A comment.", "function wide(a: 1, b: 2, c: 3, d: 4, e: 5) {}"];
  const expected = [{ name: "wide", line: 3, parameters: 5 }];

  assert.deepEqual(over(rows.join("\n")), expected);
  assert.deepEqual(over(rows.join("\r\n")), expected);
  assert.deepEqual(over(`${rows.join("\n")}\n`), expected);
});

test("the scan of a text is the same every time, with one reader or another", () => {
  const other = openFunctionReader();
  try {
    assert.deepEqual(other.functionsOf(fixture(MIXED)), reader.functionsOf(fixture(MIXED)));
    assert.deepEqual(other.functionsOf(fixture(MIXED)), other.functionsOf(fixture(MIXED)));
    assert.deepEqual(other.functionsOf(fixture(NAMES)), reader.functionsOf(fixture(NAMES)));
  } finally {
    other.close();
  }
});

test("no function of the source's own module has more than four parameters", () => {
  const own = new URL("../../src/scout/too-many-parameters.ts", import.meta.url);
  const functions = reader.functionsOf(readFileSync(own, "utf8"));

  assert.ok(functions.some((found) => found.name === "tooManyParametersSource"));
  assert.deepEqual(tooManyParameters(functions, 4), []);
});

test("a file becomes one item that lists its functions and asks for an options object", () => {
  const item = tooManyParametersItem(
    {
      file: "src/list.ts",
      functions: [
        { name: "sort", line: 12, parameters: 5 },
        { name: "List.insert", line: 30, parameters: 7 },
      ],
    },
    4,
  );

  assert.deepEqual(item, {
    id: tooManyParametersId("src/list.ts"),
    source: "too-many-parameters",
    title: "Group the parameters of 2 functions in src/list.ts into an options object",
    detail: [
      "src/list.ts declares 2 functions with more parameters than the threshold of 4:",
      "- sort (src/list.ts:12): 5 parameters",
      "- List.insert (src/list.ts:30): 7 parameters",
      "Group the parameters of each of them into one options object, a single typed parameter whose properties are the old parameters, and update every call site in the repository to pass that object, so that behaviour is unchanged and the tests still pass.",
    ].join("\n"),
    priority: 4,
  });
  assert.ok(isBacklogItem(item));
  const one = tooManyParametersItem(
    { file: "src/a.ts", functions: [{ name: "a", line: 1, parameters: 3 }] },
    2,
  );
  assert.equal(one.title, "Group the parameters of 1 function in src/a.ts into an options object");
  assert.equal(
    one.detail.split("\n")[0],
    "src/a.ts declares 1 function with more parameters than the threshold of 2:",
  );
});

test("an id is the source and the file's path, safe as a branch name", () => {
  const id = tooManyParametersId("src/Some Dir/list.ts");

  assert.equal(TOO_MANY_PARAMETERS_SOURCE, "too-many-parameters");
  assert.match(id, /^too-many-parameters-[0-9a-f]{12}$/);
  assert.equal(itemSlug(id), id);
  assert.equal(tooManyParametersId("src/Some Dir/list.ts"), id);
  assert.notEqual(tooManyParametersId("src/some dir/list.ts"), id);
  assert.notEqual(tooManyParametersId("src/list.ts"), tooManyParametersId("src/a/list.ts"));
});

test("an id does not depend on the file's functions, their lines, their counts or the threshold", () => {
  const before = tooManyParametersItem(
    {
      file: "src/list.ts",
      functions: [
        { name: "sort", line: 12, parameters: 5 },
        { name: "insert", line: 30, parameters: 7 },
      ],
    },
    4,
  );
  const after = tooManyParametersItem(
    { file: "src/list.ts", functions: [{ name: "merge", line: 3, parameters: 9 }] },
    8,
  );

  assert.equal(after.id, before.id);
  assert.notEqual(after.detail, before.detail);
});

test("the source yields one item for each file below src/ with a function over the threshold, in the order of the paths", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const { files, read } = recorded(repo);
  const source = sourceOf(repo, { files });

  const items = await source.collect();

  assert.equal(source.name, "too-many-parameters");
  assert.deepEqual(
    items.map((item) => [item.id, item.title]),
    [
      [
        tooManyParametersId("src/a/deep.ts"),
        "Group the parameters of 8 functions in src/a/deep.ts into an options object",
      ],
      [
        tooManyParametersId("src/list.ts"),
        "Group the parameters of 8 functions in src/list.ts into an options object",
      ],
      [
        tooManyParametersId("src/zoo.ts"),
        "Group the parameters of 12 functions in src/zoo.ts into an options object",
      ],
    ],
  );
  assert.ok(items.every(isBacklogItem));
  assert.ok(items.every((item) => item.priority === 4));
  assert.equal(new Set(items.map((item) => item.id)).size, 3);
  assert.deepEqual(items[1]?.detail.split("\n").slice(0, -1), [
    "src/list.ts declares 8 functions with more parameters than the threshold of 4:",
    ...mixedRows("src/list.ts"),
  ]);
  assert.match(
    items[1]?.detail ?? "",
    /into one options object.* every call site .* behaviour is unchanged/,
  );
  // Only the source files below `src/` are opened.
  assert.deepEqual(read, [
    "src/a/deep.ts",
    "src/list.ts",
    "src/not-counted.ts",
    "src/within.ts",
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

test("a file keeps its id when a function over the threshold is added or removed", async (t) => {
  const repo = checkout(t, { "src/list.ts": MIXED });
  const file = join(repo, "src", "list.ts");
  const [before] = await sourceOf(repo).collect();

  appendFileSync(file, "\nexport function added(a: 1, b: 2, c: 3, d: 4, e: 5, f: 6): void {}\n");
  const [grown] = await sourceOf(repo).collect();
  writeFileSync(file, "export const left = (a: 1, b: 2, c: 3, d: 4, e: 5): void => {};\n");
  const [shrunk] = await sourceOf(repo).collect();

  assert.equal(before?.id, tooManyParametersId("src/list.ts"));
  assert.equal(grown?.id, before?.id);
  assert.equal(shrunk?.id, before?.id);
  assert.match(before?.title ?? "", /of 8 functions in src\/list\.ts/);
  assert.match(grown?.title ?? "", /of 9 functions in src\/list\.ts/);
  assert.match(grown?.detail ?? "", /\n- added \(src\/list\.ts:69\): 6 parameters\n/);
  assert.match(shrunk?.title ?? "", /of 1 function in src\/list\.ts/);
});

test("a function may have 4 parameters unless the source is given another threshold", async (t) => {
  const repo = checkout(t, { "src/list.ts": MIXED, "src/within.ts": WITHIN });
  const scan = async (maxParameters?: number) => {
    const options = maxParameters === undefined ? {} : { maxParameters };
    return (await sourceOf(repo, options).collect()).map((item) => item.detail.split("\n"));
  };

  assert.equal(DEFAULT_LIMITS.maxFunctionParameters, 4);
  assert.deepEqual(
    (await scan()).map((rows) => rows.slice(0, -1)),
    [
      [
        "src/list.ts declares 8 functions with more parameters than the threshold of 4:",
        ...mixedRows("src/list.ts"),
      ],
    ],
  );
  assert.deepEqual(await scan(4), await scan());
  assert.deepEqual(
    (await scan(6)).map((rows) => rows.slice(0, -1)),
    [
      [
        "src/list.ts declares 1 function with more parameters than the threshold of 6:",
        "- inner (src/list.ts:59): 7 parameters",
      ],
    ],
  );
  assert.deepEqual(
    (await scan(3)).map((rows) => rows[0]),
    [
      "src/list.ts declares 10 functions with more parameters than the threshold of 3:",
      "src/within.ts declares 4 functions with more parameters than the threshold of 3:",
    ],
  );
  assert.deepEqual(await scan(7), []);
});

test("the first files are kept when there are more than the limit, and no more are read", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const { files, read } = recorded(repo);

  const items = await sourceOf(repo, { files, limit: 2 }).collect();

  assert.equal(DEFAULT_TOO_MANY_PARAMETERS_LIMIT, 50);
  assert.deepEqual(
    items.map((item) => item.id),
    [tooManyParametersId("src/a/deep.ts"), tooManyParametersId("src/list.ts")],
  );
  assert.deepEqual(read, ["src/a/deep.ts", "src/list.ts"]);
});

test("no function over the threshold is no work, and so is a checkout without src/", async (t) => {
  const clean = checkout(t, { "src/within.ts": WITHIN, "src/a/not-counted.ts": NOT_COUNTED });
  const noSrc = checkout(t, { "lib/list.ts": MIXED, "list.ts": MIXED });

  assert.deepEqual(await sourceOf(clean).collect(), []);
  assert.deepEqual(await sourceOf(noSrc).collect(), []);
  assert.deepEqual(await sourceOf(tempDir(t)).collect(), []);
  assert.deepEqual(await sourceOf(join(noSrc, "missing")).collect(), []);
});

test("a scan starts one compiler and stops it, and a checkout without source files starts none", async (t) => {
  const repo = checkout(t, REPOSITORY);
  const noSrc = checkout(t, { "lib/list.ts": MIXED, "src/notes.md": MIXED });
  const { open, counts } = counted();

  assert.equal((await sourceOf(repo, { open }).collect()).length, 3);
  assert.deepEqual(counts, { opened: 1, closed: 1 });
  assert.deepEqual(await sourceOf(noSrc, { open }).collect(), []);
  assert.deepEqual(counts, { opened: 1, closed: 1 });
});

test("a checkout that cannot be listed or read is an error", async (t) => {
  const repo = checkout(t, { "src/list.ts": MIXED });
  const denied = async () => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  };
  const { open, counts } = counted();

  await assert.rejects(
    sourceOf(repo, { open, files: { list: denied, read: DISK_FILES.read } }).collect(),
    /permission denied/,
  );
  assert.deepEqual(counts, { opened: 0, closed: 0 });
  await assert.rejects(
    sourceOf(repo, { open, files: { list: DISK_FILES.list, read: denied } }).collect(),
    /permission denied/,
  );
  // The compiler that was started for the scan is stopped all the same.
  assert.deepEqual(counts, { opened: 1, closed: 1 });
});

test("a file that cannot be parsed is an error, and the compiler is stopped", async (t) => {
  const repo = checkout(t, { "src/list.ts": MIXED });
  const { open, counts } = counted(new Error("the compiler went away"));

  await assert.rejects(sourceOf(repo, { open }).collect(), /the compiler went away/);
  assert.deepEqual(counts, { opened: 1, closed: 1 });
});

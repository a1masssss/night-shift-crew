import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { isBacklogItem } from "../../src/item.ts";
import {
  parseGrep,
  TODO_GREP_ARGS,
  todoComment,
  todoItem,
  todoItems,
  todoSource,
} from "../../src/scout/todo.ts";
import type { CommandResult } from "../../src/worktree.ts";

/** One row of `git grep -z -n`. */
function row(file: string, line: number, text: string): string {
  return [file, line, text].join("\0");
}

function fakeGit(result: Partial<CommandResult>) {
  const calls: unknown[] = [];
  const run = async (command: string, args: readonly string[], options: object) => {
    calls.push([command, args, options]);
    return { exitCode: 0, stdout: "", stderr: "", ...result };
  };
  return { run, calls };
}

test("a marker that starts a comment is found, in every comment style", () => {
  const found = (text: string) => {
    const comment = todoComment("src/a.ts", 3, text);
    return comment ? [comment.marker, comment.text] : undefined;
  };

  assert.deepEqual(found("  // TODO: handle the empty list"), ["TODO", "handle the empty list"]);
  assert.deepEqual(found("return x; //FIXME off by one"), ["FIXME", "off by one"]);
  assert.deepEqual(found("/* TODO(alice): tidy up */"), ["TODO", "tidy up"]);
  assert.deepEqual(found("   * FIXME - leaks a handle"), ["FIXME", "leaks a handle"]);
  assert.deepEqual(found("# TODO"), ["TODO", ""]);
  assert.deepEqual(found("<!-- TODO: add a title -->"), ["TODO", "add a title"]);
  assert.deepEqual(found("select 1 -- FIXME: wrong table"), ["FIXME", "wrong table"]);
  assert.deepEqual(found('const s = "it\'s"; // TODO: after a string'), ["TODO", "after a string"]);
});

test("a marker that is not a comment is not work", () => {
  const found = (text: string, file = "src/a.ts") => todoComment(file, 1, text);

  assert.equal(found('const detail = "src/list.ts:12 TODO handle the empty list";'), undefined);
  assert.equal(found('const line = "  // TODO: inside a string";'), undefined);
  assert.equal(found("const line = '# FIXME inside a string';"), undefined);
  assert.equal(found('const line = "a \\" // TODO: after an escaped quote";'), undefined);
  assert.equal(found("// The list of TODO comments"), undefined);
  assert.equal(found("a * TODO"), undefined);
  assert.equal(found("# TODO", "docs/NOTES.md"), undefined);
  assert.equal(found("# TODO", "CHANGES.txt"), undefined);
});

test("what follows a marker is its text, without the owner and the punctuation before it", () => {
  const text = (line: string) => todoComment("src/a.ts", 1, line)?.text;

  assert.equal(text("// TODO(alice) tidy up"), "tidy up");
  assert.equal(text("// TODO(alice)"), "");
  assert.equal(text("// TODO()"), "");
  assert.equal(text("// TODO (alice): tidy up"), "(alice): tidy up");
  assert.equal(text("// TODO(alice: tidy up"), "(alice: tidy up");
  assert.equal(text("\t  //   TODO  :: --  tidy   up  "), "tidy   up");
  assert.equal(text("// FIXME: a - b: c"), "a - b: c");
  assert.equal(text("//TODO:"), "");
  assert.equal(text("// TODO :-  "), "");
  assert.equal(text("// TODO\r"), "");
  assert.equal(text("// TODO: lost\r// FIXME: kept"), "kept");
});

test("a line that only resembles a marker comment has none", () => {
  const found = (text: string) => todoComment("src/a.ts", 1, text);

  assert.equal(found(""), undefined);
  assert.equal(found("const x = 1;"), undefined);
  assert.equal(found("// TODOS: tidy up"), undefined);
  assert.equal(found("// TODO_tidy up"), undefined);
  assert.equal(found("// todo: tidy up"), undefined);
  assert.equal(found("// TODO: tidy up\r"), undefined);
});

test("a long run of space before text that cannot match is still read right", () => {
  const space = " ".repeat(50_000);

  assert.equal(todoComment("src/a.ts", 1, `// TODO${space}x\rx`), undefined);
  assert.equal(todoComment("src/a.ts", 1, `// TODO${space}x`)?.text, "x");
  assert.equal(todoComment("src/a.ts", 1, `// TODO${space}`)?.text, "");
});

test("the closer of a comment and the space around it are no part of its text", () => {
  const cases: readonly (readonly [line: string, text: string | undefined])[] = [
    ["/* TODO: tidy up */", "tidy up"],
    ["/* TODO: tidy up*/", "tidy up"],
    ["/* TODO: tidy up \t  */ \t ", "tidy up"],
    ["<!-- TODO: add a title-->", "add a title"],
    ["<!-- TODO: add a title  -->  ", "add a title"],
    ["/* TODO: a \t  b  */", "a \t  b"],
    ["/* TODO: tidy up\u00a0*/\ufeff", "tidy up"],
    ["// TODO: tidy up   ", "tidy up"],
    ["/* TODO */", ""],
    ["/* TODO: */", ""],
    // The dashes of the closer are skipped as punctuation before the text, so its `>` is left.
    ["<!-- TODO -->", ">"],
    // Only the last closer goes.
    ["/* TODO: a */ */", "a */"],
    ["/* TODO: a */-->", "a */"],
    ["<!-- TODO: a -->*/", "a -->"],
    // A closer that does not end the line stays.
    ["/* TODO: a */ b", "a */ b"],
    ["<!-- TODO: a --> b", "a --> b"],
    // What only resembles a closer stays.
    ["// TODO: a * /", "a * /"],
    ["// TODO: a ->", "a ->"],
    ["// TODO: a /*", "a /*"],
    ["", undefined],
    ["const x = 1; */", undefined],
  ];

  for (const [line, text] of cases) {
    assert.equal(todoComment("src/a.ts", 1, line)?.text, text, JSON.stringify(line));
  }
});

test("a long run of space in the text of a comment is read in linear time", () => {
  const space = " ".repeat(50_000);
  const text = (line: string) => todoComment("src/a.ts", 1, line)?.text;
  const started = performance.now();

  assert.equal(text(`// TODO: x${space}y`), `x${space}y`);
  assert.equal(text(`// TODO: x${space}`), "x");
  assert.equal(text(`/* TODO: x${space}*/${space}`), "x");
  assert.equal(text(`/* TODO: x${space}* /`), `x${space}* /`);

  assert.ok(performance.now() - started < 1_000);
});

test("a comment keeps its line of the file, cut when it is long", () => {
  const comment = todoComment("src/a.ts", 3, `   // TODO: ${"x".repeat(400)}  `);

  assert.equal(comment?.line, 3);
  assert.equal(comment?.source.length, 300);
  assert.ok(comment?.source.startsWith("// TODO: xxx"));
});

test("the output of git grep is read row by row", () => {
  const stdout = [
    row("src/list.ts", 12, "  // TODO: handle the empty list"),
    row("src/list.ts", 20, 'const s = "TODO";'),
    row("src/a b.ts", 7, "# FIXME: a\0b"),
    "not a row",
    row("src/x.ts", Number.NaN, "// TODO: no line"),
    "",
  ].join("\n");

  assert.deepEqual(parseGrep(stdout), [
    {
      file: "src/list.ts",
      line: 12,
      marker: "TODO",
      text: "handle the empty list",
      source: "// TODO: handle the empty list",
    },
    { file: "src/a b.ts", line: 7, marker: "FIXME", text: "a\0b", source: "# FIXME: a\0b" },
  ]);
});

test("a comment becomes an item that names its file and what it asks", () => {
  const [comment] = parseGrep(row("src/list.ts", 12, "  // TODO: handle the empty list"));
  assert.ok(comment);

  const item = todoItem(comment);

  assert.match(item.id, /^todo-[0-9a-f]{12}$/);
  assert.deepEqual(
    { ...item, id: "" },
    {
      id: "",
      source: "todo",
      title: "TODO in src/list.ts: handle the empty list",
      detail: [
        "src/list.ts:12 has a TODO comment:",
        "// TODO: handle the empty list",
        "Do what the comment asks, then remove the comment.",
      ].join("\n"),
      priority: 4,
    },
  );
  assert.equal(todoItem({ ...comment, marker: "FIXME", text: "" }).title, "FIXME in src/list.ts");
  assert.equal(todoItem({ ...comment, marker: "FIXME" }).priority, 3);
});

test("an id survives a moved line and tells equal comments apart", () => {
  const ids = (rows: readonly string[]) => todoItems(parseGrep(rows.join("\n"))).map((i) => i.id);
  const before = ids([
    row("src/a.ts", 3, "// TODO: tidy up"),
    row("src/a.ts", 9, "// TODO: tidy up"),
    row("src/b.ts", 3, "// TODO: tidy up"),
    row("src/a.ts", 12, "// FIXME: tidy up"),
  ]);
  const after = ids([
    row("src/a.ts", 30, "    // TODO: tidy up"),
    row("src/a.ts", 95, "// TODO: tidy up"),
  ]);

  assert.equal(new Set(before).size, 4);
  assert.deepEqual(after, before.slice(0, 2));
});

test("the source asks git for the markers in tracked files", async () => {
  const { run, calls } = fakeGit({
    stdout: [
      row("src/a.ts", 3, "// TODO: tidy up"),
      row("src/b.ts", 4, "// FIXME: off by one"),
      row("src/c.ts", 5, "// TODO: rename"),
    ].join("\n"),
  });
  const source = todoSource({ repoPath: "/repo", run });

  const items = await source.collect();

  assert.equal(source.name, "todo");
  assert.deepEqual(
    items.map((item) => item.title),
    ["FIXME in src/b.ts: off by one", "TODO in src/a.ts: tidy up", "TODO in src/c.ts: rename"],
  );
  assert.ok(items.every(isBacklogItem));
  assert.deepEqual(calls, [["git", TODO_GREP_ARGS, { cwd: resolve("/repo"), timeoutMs: 60_000 }]]);
  assert.deepEqual(TODO_GREP_ARGS, ["grep", "-z", "-n", "-I", "-w", "-e", "TODO", "-e", "FIXME"]);
});

test("the most urgent comments are kept when there are more than the limit", async () => {
  const { run } = fakeGit({
    stdout: [
      row("src/a.ts", 3, "// TODO: tidy up"),
      row("src/b.ts", 4, "// FIXME: off by one"),
    ].join("\n"),
  });

  const items = await todoSource({ repoPath: "/repo", run, limit: 1 }).collect();

  assert.deepEqual(
    items.map((item) => item.title),
    ["FIXME in src/b.ts: off by one"],
  );
});

test("no match is no work, and a git that fails is an error", async () => {
  const none = fakeGit({ exitCode: 1 });
  const broken = fakeGit({ exitCode: 128, stderr: "fatal: not a git repository" });

  assert.deepEqual(await todoSource({ repoPath: "/repo", run: none.run }).collect(), []);
  await assert.rejects(
    todoSource({ repoPath: "/repo", run: broken.run }).collect(),
    /git grep failed with exit code 128: fatal: not a git repository/,
  );
});

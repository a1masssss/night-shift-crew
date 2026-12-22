import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  InMemorySubagentSessionStore,
  type Sandbox,
  SubagentSupervisor,
} from "@future-agi/omega-core";
import { TIRION_CONNECTION_LOST_EXIT, TirionWorker } from "../src/tirion.ts";
import {
  formatUsage,
  itemEvidenceDir,
  NO_USAGE,
  parseTirionUsage,
  RESULT_FILE_SUFFIX,
  readItemUsage,
  sumUsage,
  type TirionUsage,
  usageOf,
} from "../src/tirion-usage.ts";
import { tempDir } from "./helpers.ts";

/** A `result-json` document of a run that used these tokens, with the fields around them. */
function resultOf(inputTokens: unknown, outputTokens: unknown): string {
  const counts = { input_tokens: inputTokens, output_tokens: outputTokens };
  return JSON.stringify({
    schema_version: 1,
    session_id: "sess_abc1",
    exit_code: 0,
    final_text: "Done.",
    usage: {
      turn: { ...counts, cached_input_tokens: 7, estimated_usd_micros: 9 },
      // The whole session, the runs before this one too: never the number of one run.
      session: { input_tokens: 999_999, output_tokens: 999_999 },
    },
  });
}

/** An evidence root with these files of one item in it. */
function evidence(t: TestContext, item: string, files: Record<string, string>): string {
  const root = tempDir(t);
  const dir = itemEvidenceDir(root, item);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return root;
}

test("the tokens of a run are the ones of its turn", () => {
  assert.deepEqual(parseTirionUsage(resultOf(1200, 340)), { inputTokens: 1200, outputTokens: 340 });
  assert.deepEqual(parseTirionUsage(resultOf(0, 0)), { inputTokens: 0, outputTokens: 0 });
});

test("a text that states no tokens is not a usage", () => {
  assert.equal(parseTirionUsage("not json"), undefined);
  assert.equal(parseTirionUsage(""), undefined);
  assert.equal(parseTirionUsage("[1]"), undefined);
  assert.equal(parseTirionUsage(JSON.stringify({ exit_code: 0 })), undefined);
  assert.equal(parseTirionUsage(JSON.stringify({ usage: "none" })), undefined);
  assert.equal(parseTirionUsage(JSON.stringify({ usage: { session: {} } })), undefined);
  assert.equal(parseTirionUsage(JSON.stringify({ usage: { turn: [1, 2] } })), undefined);
  assert.equal(
    parseTirionUsage(JSON.stringify({ usage: { turn: { input_tokens: 5 } } })),
    undefined,
  );
  assert.equal(
    parseTirionUsage(JSON.stringify({ usage: { turn: { output_tokens: 5 } } })),
    undefined,
  );
  assert.equal(parseTirionUsage(resultOf("1200", 340)), undefined);
  assert.equal(parseTirionUsage(resultOf(1200, null)), undefined);
  assert.equal(parseTirionUsage(resultOf(-1, 340)), undefined);
  assert.equal(parseTirionUsage(resultOf(1200, 3.5)), undefined);
});

test("an item with several result files has their sum", (t) => {
  const root = evidence(t, "todo-1", {
    "round-0-1.result.json": resultOf(1200, 340),
    "round-1-1.result.json": resultOf(800, 60),
  });

  assert.deepEqual(readItemUsage(root, "todo-1"), {
    runs: 2,
    inputTokens: 2000,
    outputTokens: 400,
    skipped: 0,
  });
});

test("an item without a directory, or with an empty one, used nothing", (t) => {
  const root = evidence(t, "todo-1", {});

  assert.deepEqual(readItemUsage(root, "todo-1"), NO_USAGE);
  assert.deepEqual(readItemUsage(root, "todo-2"), NO_USAGE);
  assert.deepEqual(readItemUsage(join(root, "missing"), "todo-1"), NO_USAGE);
  // A file where the directory of the item should be cannot be listed.
  writeFileSync(join(root, "todo-3"), "");
  assert.deepEqual(readItemUsage(root, "todo-3"), NO_USAGE);
});

test("a result file that is not valid JSON is skipped and counted", (t) => {
  const root = evidence(t, "todo-1", {
    "round-0-1.result.json": resultOf(1200, 340),
    "round-0-2.result.json": '{"usage": {"turn": {"input_tokens": 12',
  });

  assert.deepEqual(readItemUsage(root, "todo-1"), {
    runs: 1,
    inputTokens: 1200,
    outputTokens: 340,
    skipped: 1,
  });
});

test("a result file without numeric tokens is skipped and counted", (t) => {
  const root = evidence(t, "todo-1", {
    "round-0-1.result.json": JSON.stringify({ exit_code: 75, final_text: "" }),
    "round-0-2.result.json": resultOf("many", 340),
    "round-0-3.result.json": resultOf(50, 5),
  });

  assert.deepEqual(readItemUsage(root, "todo-1"), {
    runs: 1,
    inputTokens: 50,
    outputTokens: 5,
    skipped: 2,
  });
});

test("a result file that cannot be read is skipped and counted", (t) => {
  const root = evidence(t, "todo-1", { "round-0-1.result.json": resultOf(1200, 340) });
  // Reading a directory fails, as reading a file without the permission does.
  mkdirSync(join(itemEvidenceDir(root, "todo-1"), "round-0-2.result.json"));

  assert.deepEqual(readItemUsage(root, "todo-1"), {
    runs: 1,
    inputTokens: 1200,
    outputTokens: 340,
    skipped: 1,
  });
});

test("the session exports and other files beside the result files are not read", (t) => {
  const root = evidence(t, "todo-1", {
    "round-0-1.result.json": resultOf(1200, 340),
    "round-0-1.session.json": resultOf(5, 5),
    "result.json": resultOf(5, 5),
    "notes.txt": "not a result",
  });
  mkdirSync(join(itemEvidenceDir(root, "todo-1"), "round-0-1.session.json.atif"));

  assert.deepEqual(readItemUsage(root, "todo-1"), {
    runs: 1,
    inputTokens: 1200,
    outputTokens: 340,
    skipped: 0,
  });
});

test("the usage of a shift is the sum of the usages of its items", () => {
  const usages: TirionUsage[] = [
    { runs: 2, inputTokens: 2000, outputTokens: 400, skipped: 0 },
    { runs: 1, inputTokens: 50, outputTokens: 5, skipped: 2 },
    NO_USAGE,
  ];

  assert.deepEqual(sumUsage(usages), { runs: 3, inputTokens: 2050, outputTokens: 405, skipped: 2 });
  assert.deepEqual(sumUsage([]), { runs: 0, inputTokens: 0, outputTokens: 0, skipped: 0 });
});

test("the usage of each item is read once, by its id and in their order", () => {
  const asked: string[] = [];
  const usage = usageOf(["b", "a"], (item) => {
    asked.push(item);
    return { ...NO_USAGE, runs: item.length, inputTokens: item === "a" ? 10 : 20 };
  });

  assert.deepEqual(asked, ["b", "a"]);
  assert.deepEqual(
    [...usage],
    [
      ["b", { runs: 1, inputTokens: 20, outputTokens: 0, skipped: 0 }],
      ["a", { runs: 1, inputTokens: 10, outputTokens: 0, skipped: 0 }],
    ],
  );
  assert.deepEqual([...usageOf([], () => NO_USAGE)], []);
});

test("a usage is written as its runs and tokens, with a note on the files it lacks", () => {
  assert.equal(
    formatUsage({ runs: 2, inputTokens: 873871, outputTokens: 19206, skipped: 0 }),
    "2 runs, 873871 input tokens, 19206 output tokens",
  );
  assert.equal(formatUsage(NO_USAGE), "0 runs, 0 input tokens, 0 output tokens");
  assert.equal(
    formatUsage({ runs: 1, inputTokens: 50, outputTokens: 5, skipped: 1 }),
    "1 run, 50 input tokens, 5 output tokens (1 result file unreadable)",
  );
  assert.equal(
    formatUsage({ runs: 0, inputTokens: 0, outputTokens: 0, skipped: 2 }),
    "0 runs, 0 input tokens, 0 output tokens (2 result files unreadable)",
  );
});

/** A sandbox that runs no process: each run writes the next of the result documents. */
function writingSandbox(results: readonly string[]): Sandbox {
  let runs = 0;
  const unused = (): never => {
    throw new Error("not used");
  };
  return {
    mode: "local",
    run: async (command) => {
      const args = command.args ?? [];
      const last = runs === results.length - 1;
      writeFileSync(String(args[args.indexOf("--result-file") + 1]), String(results[runs]));
      writeFileSync(String(command.env?.TIRION_SESSION_EXPORT_FILE), resultOf(5, 5));
      runs += 1;
      return {
        exitCode: last ? 0 : TIRION_CONNECTION_LOST_EXIT,
        stdout: "",
        stderr: "",
        timedOut: false,
      };
    },
    readFile: unused,
    writeFile: unused,
    listFiles: unused,
  };
}

test("the files the Tirion worker leaves for an item are the ones the usage is read from", async (t) => {
  const root = tempDir(t);
  const item = "sonar:AX/y z#1";
  const tirion = new TirionWorker({
    supervisor: new SubagentSupervisor({ store: new InMemorySubagentSessionStore() }),
    sandbox: writingSandbox([resultOf(1200, 340), resultOf(800, 60)]),
    evidenceDir: root,
    timeoutMs: 60_000,
    sleep: async () => {},
  });

  // The first run loses its connection, so the worker runs a second one.
  const result = await tirion.run({ item, label: "round-0", prompt: "Go.", worktree: "/w" });

  assert.equal(result.attempts, 2);
  assert.ok(result.resultFile.endsWith(RESULT_FILE_SUFFIX));
  assert.equal(itemEvidenceDir(root, item), tirion.evidencePath(item));
  assert.deepEqual(readItemUsage(root, item), {
    runs: 2,
    inputTokens: 2000,
    outputTokens: 400,
    skipped: 0,
  });
});

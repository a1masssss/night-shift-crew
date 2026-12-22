import assert from "node:assert/strict";
import { test } from "node:test";
import { itemToJson } from "../src/item.ts";
import {
  coderPrompt,
  gateStep,
  type Learned,
  mergeStep,
  recordStep,
  reviseStep,
  verifyStep,
} from "../src/steps.ts";
import { ITEM, taskFixture } from "./fakes.ts";
import { tempDir } from "./helpers.ts";

const item = itemToJson(ITEM);

test("the first prompt carries the item, the brief and the rules", () => {
  const prompt = coderPrompt(ITEM, "Goal: fix it.", null);

  assert.match(prompt, /^Implement this work item: Handle the empty list \(todo-1\)\./);
  assert.match(prompt, /src\/list\.ts:12 TODO handle the empty list/);
  assert.match(prompt, /Task brief from the Planner:\nGoal: fix it\./);
  assert.match(prompt, /Nobody can answer questions/);
  assert.match(prompt, /Do not push and do not open a pull request\.$/);
});

test("every prompt says what a run with nobody to approve a command must not do", () => {
  const first = coderPrompt(ITEM, "Goal: fix it.", null);
  const revision = coderPrompt(ITEM, "Goal: fix it.", { round: 1, cause: "tirion", feedback: "" });

  for (const prompt of [first, revision]) {
    assert.match(prompt, /one that needs approval is refused and ends your run as failed/);
    assert.match(prompt, /Do not run inline code \(`node -e`/);
    assert.match(prompt, /dependencies are already installed in this worktree/);
    assert.match(prompt, /such as `npm ci` or `npm install`, is refused the same way/);
  }
});

test("a revision prompt says what failed and why", () => {
  const prompt = coderPrompt(ITEM, "Goal: fix it.", {
    round: 2,
    cause: "gate",
    feedback: "S1481: remove this unused variable",
  });

  assert.match(prompt, /^Revise round 2 for the work item: Handle the empty list \(todo-1\)\./);
  assert.match(prompt, /did not pass the quality gate\. Findings:\nS1481: remove this unused/);
  assert.doesNotMatch(prompt, /Task brief from the Planner/);
  // Feedback with no known cause is not a revision.
  assert.match(coderPrompt(ITEM, "b", { round: 1, cause: "weather" }), /^Implement this work item/);
});

test("revise names the step that failed in this pass, not an older one", async (t) => {
  const { options } = taskFixture(tempDir(t));
  const stale = { verify: { passed: false, output: "old failure" }, gate: { green: true } };

  const tirion = await reviseStep(options.deps, {
    item,
    code: { ok: false, exitCode: 2 },
    ...stale,
  });
  const check = await reviseStep(options.deps, { item, code: { ok: true }, ...stale });
  const gate = await reviseStep(options.deps, {
    item,
    code: { ok: true },
    verify: { passed: true },
    gate: { green: false, summary: "Coverage on new code is 61%", findings: "" },
    previous: { round: 1 },
  });

  assert.deepEqual(tirion, {
    round: 1,
    exhausted: false,
    cause: "tirion",
    feedback: "Tirion exited with code 2",
  });
  assert.deepEqual(check, { round: 1, exhausted: false, cause: "check", feedback: "old failure" });
  assert.deepEqual(gate, {
    round: 2,
    exhausted: false,
    cause: "gate",
    feedback: "Coverage on new code is 61%",
  });
});

test("verify keeps the end of a long output", async (t) => {
  const { options } = taskFixture(tempDir(t));
  const deps = {
    ...options.deps,
    workspace: {
      ...options.deps.workspace,
      check: async () => ({ passed: false, output: `${"x".repeat(5000)}THE END` }),
    },
  };

  const result = await verifyStep(deps, { item, code: { worktree: "/w" } });

  assert.equal(String(result.output).length, 4001);
  assert.match(String(result.output), /^…x+THE END$/);
});

test("gate and merge need the pull request of open_pr", async (t) => {
  const { options } = taskFixture(tempDir(t));

  await assert.rejects(
    gateStep(options.deps, { item, pr: null }),
    /gate step needs the pull request/,
  );
  await assert.rejects(
    mergeStep(options.deps, { item, pr: { number: "1" } }),
    /merge step needs the pull request/,
  );
});

test("record writes what the run left in its state", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t));

  const written = await recordStep(options.deps, {
    item,
    code: { summary: "" },
    pr: null,
    gate: null,
    merge: null,
    revise: { round: 4, exhausted: true, reason: "Not green", feedback: "last output" },
  });

  assert.deepEqual(written, {
    item: "todo-1",
    outcome: "needs-human",
    ts: "2026-12-22T20:00:00.000Z",
  });
  assert.deepEqual(ledger.get("todo-1"), {
    ts: "2026-12-22T20:00:00.000Z",
    item: "todo-1",
    outcome: "needs-human",
    source: "todo",
    title: "Handle the empty list",
    reason: "Not green",
    lastError: "last output",
    reviseRounds: 3,
  });
});

test("record keeps the lesson of an item that was revised, before the ledger entry", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t));
  const learned: Learned[] = [];
  const inLedger: boolean[] = [];
  const deps = {
    ...options.deps,
    remember: async (lesson: Learned) => {
      learned.push(lesson);
      inLedger.push(ledger.has("todo-1"));
    },
  };

  await recordStep(deps, {
    item,
    code: { summary: "Added the tests." },
    merge: { merged: true },
    revise: { round: 1, exhausted: false, cause: "check", feedback: "1 test failed" },
  });

  assert.deepEqual(learned, [
    {
      item: ITEM,
      outcome: "merged",
      rounds: 1,
      cause: "check",
      feedback: "1 test failed",
      summary: "Added the tests.",
    },
  ]);
  assert.deepEqual(inLedger, [false]);
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
});

test("record asks for no lesson without a revision, and survives a memory that fails", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t));
  let asked = 0;
  const deps = {
    ...options.deps,
    remember: async () => {
      asked += 1;
      throw new Error("the memory file is locked");
    },
  };

  await recordStep(deps, { item, code: { summary: "Done." }, merge: { merged: true } });
  assert.equal(asked, 0);

  const other = { ...item, id: "todo-2" };
  const written = await recordStep(deps, {
    item: other,
    merge: { merged: true },
    revise: { round: 1, cause: "gate", feedback: "finding" },
  });

  assert.equal(asked, 1);
  assert.equal(written.outcome, "merged");
  assert.equal(ledger.entries().length, 2);
});

test("a step refuses an input that is not a backlog item", async (t) => {
  const { options } = taskFixture(tempDir(t));

  await assert.rejects(recordStep(options.deps, { item: "todo-1" }), /not a backlog item/);
});

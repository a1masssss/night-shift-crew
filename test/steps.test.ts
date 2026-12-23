import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { itemToJson } from "../src/item.ts";
import {
  coderPrompt,
  codeStep,
  gateStep,
  type Learned,
  mergeStep,
  overBudget,
  recordStep,
  reviseStep,
  TIME_BUDGET_REASON,
  verifyStep,
} from "../src/steps.ts";
import { ITEM, logWorked, taskFixture } from "./fakes.ts";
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

const PR = { number: 1, url: "https://github.example/pull/1" };

/** A pass of the workflow that ended at a red gate, as `revise` is given it. */
const RED_GATE = {
  item,
  code: { ok: true },
  verify: { passed: true },
  gate: { green: false, summary: "Quality gate failed", findings: "finding 2" },
  pr: PR,
  previous: { round: 1 },
};

/** A fixture whose run log says the item was worked on for `minutes`. */
function worked(t: TestContext, minutes: number, itemMinutes?: number) {
  const fixture = taskFixture(tempDir(t), itemMinutes === undefined ? {} : { itemMinutes });
  logWorked(fixture.runLog, minutes);
  return fixture;
}

test("the time of an item is up once its finished steps took more than the budget", (t) => {
  const { runLog, options } = worked(t, 60);
  const { deps } = options;

  assert.equal(overBudget(deps, "todo-1"), false);
  logWorked(runLog, 30);
  // Exactly the budget is not past it.
  assert.equal(overBudget(deps, "todo-1"), false);
  logWorked(runLog, 400, "todo-2");
  assert.equal(overBudget(deps, "todo-1"), false);
  assert.equal(overBudget(deps, "todo-2"), true);
  logWorked(runLog, 0.5);
  assert.equal(overBudget(deps, "todo-1"), true);
  // Without a budget nothing is counted.
  const { budget: _budget, ...unlimited } = deps;
  assert.equal(overBudget(unlimited, "todo-1"), false);
});

test("the budget is the configured one", (t) => {
  assert.equal(overBudget(worked(t, 1, 1).options.deps, "todo-1"), false);
  assert.equal(overBudget(worked(t, 2, 1).options.deps, "todo-1"), true);
  assert.equal(overBudget(worked(t, 2).options.deps, "todo-1"), false);
  assert.equal(overBudget(worked(t, 200, 240).options.deps, "todo-1"), false);
});

test("revise gives up an item whose time is up, the way it does after the last round", async (t) => {
  const late = worked(t, 91);
  const spent = taskFixture(tempDir(t));

  const outOfTime = await reviseStep(late.options.deps, RED_GATE);
  const outOfRounds = await reviseStep(spent.options.deps, { ...RED_GATE, previous: { round: 3 } });

  // No round is counted for the one that does not start, and the failure is not the cause.
  assert.deepEqual(outOfTime, {
    round: 1,
    exhausted: true,
    reason: "time budget exceeded",
    feedback: "finding 2",
  });
  assert.deepEqual(outOfRounds, {
    round: 4,
    exhausted: true,
    reason: "Not green after 3 revise rounds: the quality gate did not pass",
    feedback: "finding 2",
    cause: "gate",
  });
  // One call of the Gatekeeper each, the same but for the reason.
  assert.deepEqual(late.world.startsOf("give_up"), [
    { step: "give_up", phase: "start", pr: 1, reason: "time budget exceeded" },
  ]);
  assert.deepEqual(spent.world.startsOf("give_up"), [
    { step: "give_up", phase: "start", pr: 1, reason: outOfRounds.reason },
  ]);
  assert.deepEqual(late.world.state().needsHuman, ["todo-1"]);
  assert.equal(TIME_BUDGET_REASON, "time budget exceeded");
});

test("an item at its budget is revised as before", async (t) => {
  const { world, options } = worked(t, 90);

  const revised = await reviseStep(options.deps, RED_GATE);

  assert.deepEqual(revised, { round: 2, exhausted: false, cause: "gate", feedback: "finding 2" });
  assert.deepEqual(world.startsOf("give_up"), []);
});

test("code and gate do not start for an item whose time is up", async (t) => {
  const { world, runLog, options } = worked(t, 90);
  const previous = { ok: true, sessionId: "sess_todo-1", summary: "Implemented in round-0." };
  const input = { item, brief: "Goal: fix it.", previous, pr: PR };

  // At the budget both run.
  assert.equal((await codeStep(options.deps, input)).ok, true);
  assert.equal((await gateStep(options.deps, input)).green, true);
  assert.deepEqual(world.started(), ["code", "gate"]);

  logWorked(runLog, 1);
  const code = await codeStep(options.deps, input);
  const gate = await gateStep(options.deps, input);

  // Neither Tirion nor the gate was asked, and each output sends the item to `revise`.
  assert.deepEqual(world.started(), ["code", "gate"]);
  assert.deepEqual(code, { ...previous, ok: false, error: "time budget exceeded" });
  assert.deepEqual(gate, { green: false, summary: "time budget exceeded", findings: "" });
  assert.deepEqual(await codeStep(options.deps, { item }), {
    ok: false,
    error: "time budget exceeded",
  });
  assert.equal(runLog.entries().filter((entry) => entry.event.startsWith("gate.")).length, 1);
});

test("an item that ran out of time is recorded for a human and leaves no lesson", async (t) => {
  const { ledger, options } = worked(t, 91);
  const learned: Learned[] = [];
  const deps = { ...options.deps, remember: async (lesson: Learned) => void learned.push(lesson) };

  const revise = await reviseStep(deps, RED_GATE);
  await recordStep(deps, { item, code: { summary: "Half done." }, pr: PR, revise });

  assert.deepEqual(ledger.get("todo-1"), {
    ts: "2026-12-22T20:00:00.000Z",
    item: "todo-1",
    outcome: "needs-human",
    source: "todo",
    title: "Handle the empty list",
    pr: PR.url,
    summary: "Half done.",
    reason: "time budget exceeded",
    lastError: "finding 2",
    reviseRounds: 1,
  });
  assert.deepEqual(learned, []);
});

test("a step refuses an input that is not a backlog item", async (t) => {
  const { options } = taskFixture(tempDir(t));

  await assert.rejects(recordStep(options.deps, { item: "todo-1" }), /not a backlog item/);
});

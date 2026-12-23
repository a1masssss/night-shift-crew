import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ChangedCoverageCheck } from "../src/changed-coverage.ts";
import { type MergedChange, recordConventions } from "../src/conventions.ts";
import { itemToJson } from "../src/item.ts";
import type { Lesson } from "../src/memory.ts";
import {
  coderPrompt,
  codeStep,
  conflictFeedback,
  type GateRequest,
  gateStep,
  type Learned,
  mergeStep,
  openPrStep,
  overBudget,
  recordStep,
  reviseStep,
  type TaskDeps,
  TIME_BUDGET_REASON,
  verifyStep,
} from "../src/steps.ts";
import { ITEM, logWorked, taskFixture, type WorldScript } from "./fakes.ts";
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

test("a revision prompt carries its feedback as the caller fits it, by the round", () => {
  const feedback = { round: 2, cause: "check", feedback: "a long output" };

  const prompt = coderPrompt(ITEM, "b", feedback, (whole, round) => `${round}: ${whole.length}`);

  assert.match(prompt, /The end of its output:\n2: 13\n\nFix this on the same branch/);
  assert.doesNotMatch(prompt, /a long output/);
  // The first prompt has no feedback to fit.
  const first = coderPrompt(ITEM, "b", null, () => assert.fail("nothing to fit"));
  assert.equal(first, coderPrompt(ITEM, "b", null));
});

/** A fixture whose crew caps the findings at `maxChars`, with `.nightshift` under its directory. */
function capped(t: TestContext, maxChars: number) {
  const root = tempDir(t);
  const { world, options } = taskFixture(root);
  const evidenceDir = join(root, ".nightshift", "tirion");
  const deps = { ...options.deps, findings: { maxChars, evidenceDir, root } };
  /** The prompt of the code step for a revise round with these findings. */
  const promptOf = async (round: number, feedback: string) => {
    await codeStep(deps, { item, brief: "b", feedback: { round, cause: "gate", feedback } });
    return String(world.startsOf("code").at(-1)?.prompt);
  };
  return { root, itemDir: join(evidenceDir, "todo-1"), promptOf };
}

test("code cuts findings over the cap and keeps the full text in a file the prompt names", async (t) => {
  const { root, itemDir, promptOf } = capped(t, 20);
  const findings = `FIRST-TEN-${"S1481 in the middle. ".repeat(30)}-LAST-TEN-`;
  const path = ".nightshift/tirion/todo-1/round-1-findings.txt";

  const prompt = await promptOf(1, findings);

  const marker = `[... ${findings.length - 20} characters cut; full text: ${path} ...]`;
  assert.ok(
    prompt.includes(`Findings:\nFIRST-TEN-\n${marker}\n-LAST-TEN-\n\nFix this on the same branch`),
    prompt,
  );
  assert.equal(prompt.includes("S1481 in the middle"), false);
  assert.deepEqual(readdirSync(itemDir), ["round-1-findings.txt"]);
  assert.equal(readFileSync(join(root, path), "utf8"), findings);
});

test("code leaves findings at or under the cap as they are and writes no file", async (t) => {
  const { root, promptOf } = capped(t, 20);
  const feedback = { round: 1, cause: "gate", feedback: "exactly 20 chars ..." };

  const prompt = await promptOf(1, feedback.feedback);

  assert.equal(prompt, coderPrompt(ITEM, "b", feedback));
  assert.equal(existsSync(join(root, ".nightshift")), false);
});

test("each round of an item keeps its own findings file", async (t) => {
  const { itemDir, promptOf } = capped(t, 4);

  const first = await promptOf(1, "the findings of round one");
  const second = await promptOf(2, "the findings of round two");

  assert.match(first, /todo-1\/round-1-findings\.txt/);
  assert.match(second, /todo-1\/round-2-findings\.txt/);
  assert.deepEqual(readdirSync(itemDir).sort(), ["round-1-findings.txt", "round-2-findings.txt"]);
  assert.equal(
    readFileSync(join(itemDir, "round-1-findings.txt"), "utf8"),
    "the findings of round one",
  );
  assert.equal(
    readFileSync(join(itemDir, "round-2-findings.txt"), "utf8"),
    "the findings of round two",
  );
});

test("the first round of an item is not capped", async (t) => {
  const root = tempDir(t);
  const { world, options } = taskFixture(root);
  const findings = { maxChars: 4, evidenceDir: join(root, ".nightshift", "tirion"), root };

  await codeStep({ ...options.deps, findings }, { item, brief: "A brief of many characters." });

  assert.equal(
    world.startsOf("code")[0]?.prompt,
    coderPrompt(ITEM, "A brief of many characters.", null),
  );
  assert.equal(existsSync(join(root, ".nightshift")), false);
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

const CONFLICT = {
  cause: "conflict",
  feedback: "Rebasing onto origin/main stops on conflicts in these files:\n- src/list.ts",
};

test("a conflict prompt names origin/main and says how the branch is to be rebased", () => {
  const prompt = coderPrompt(ITEM, "Goal: fix it.", { round: 1, ...CONFLICT });

  assert.match(prompt, /^Revise round 1 for the work item/);
  assert.match(prompt, /Your branch conflicts with the latest `origin\/main`\./);
  assert.match(prompt, /tried `git rebase origin\/main`, which it aborted/);
  assert.match(prompt, /without a fetch, and resolve the conflicts:\nRebasing onto origin\/main/);
  assert.match(prompt, /- src\/list\.ts\n\nFix this on the same branch/);
  assert.equal(conflictFeedback(["src/list.ts"]), CONFLICT.feedback);
});

test("revise names a conflict by the step that met it in this pass, not an older one", async (t) => {
  const { options } = taskFixture(tempDir(t));
  const passed = { item, code: { ok: true }, verify: { passed: true } };
  const opened = { number: 1, url: "https://github.example/pull/1", opened: true };
  const older = { merged: false, revise: true, cause: "conflict", feedback: "an older conflict" };

  // `open_pr` met it: the gate and the merge of an earlier pass say nothing of this one.
  const openPr = await reviseStep(options.deps, {
    ...passed,
    pr: { ...opened, opened: false, ...CONFLICT },
    gate: { green: false, findings: "an older finding" },
    merge: older,
  });
  // `merge` met it, after a green gate.
  const merge = await reviseStep(options.deps, {
    ...passed,
    pr: opened,
    gate: { green: true },
    merge: { merged: false, revise: true, ...CONFLICT },
  });
  // A red gate: `merge` did not run in this pass.
  const gate = await reviseStep(options.deps, {
    ...passed,
    pr: opened,
    gate: { green: false, findings: "finding 3" },
    merge: older,
  });

  assert.deepEqual(openPr, { round: 1, exhausted: false, ...CONFLICT });
  assert.deepEqual(merge, { round: 1, exhausted: false, ...CONFLICT });
  assert.deepEqual(gate, { round: 1, exhausted: false, cause: "gate", feedback: "finding 3" });
});

test("open_pr and merge stop at a conflict, and keep the pull request of an earlier pass", async (t) => {
  const { world, options } = taskFixture(tempDir(t));
  const rebase = async () => ({ status: "conflict", files: ["src/list.ts"] }) as const;
  const deps = { ...options.deps, rebase };
  const code = { ok: true, branch: "night/todo-1", worktree: "/worktrees/todo-1" };
  const pr = { number: 1, url: "https://github.example/pull/1" };

  const first = await openPrStep(deps, { item, code, brief: "b", previous: null });
  const later = await openPrStep(deps, {
    item,
    code,
    brief: "b",
    previous: { ...pr, opened: true },
  });
  const merge = await mergeStep(deps, { item, code, pr });

  assert.deepEqual(first, { opened: false, ...CONFLICT });
  assert.deepEqual(later, { ...pr, opened: false, ...CONFLICT });
  assert.deepEqual(merge, { merged: false, revise: true, ...CONFLICT });
  // Nothing was pushed, opened, waited for or merged.
  assert.deepEqual(world.started(), []);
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

test("verify hands on the commit the checks ran on, when the workspace names one", async (t) => {
  const { options } = taskFixture(tempDir(t));
  const checkedOn = (sha?: string) => ({
    ...options.deps,
    workspace: {
      ...options.deps.workspace,
      check: async () => ({ passed: true, output: "ok", ...(sha === undefined ? {} : { sha }) }),
    },
  });
  const input = { item, code: { worktree: "/w" } };

  assert.deepEqual(await verifyStep(checkedOn("abc1234"), input), {
    passed: true,
    output: "ok",
    sha: "abc1234",
  });
  // A worktree with changes: the workspace names no commit, and neither does the step.
  assert.deepEqual(await verifyStep(checkedOn(), input), { passed: true, output: "ok" });
});

test("gate logs the commit and the checks its verdict was measured on, and no more than it was told", async (t) => {
  const { runLog, options } = taskFixture(tempDir(t), { script: { gate: [false] } });
  const checks = [
    { name: "lint", state: "failed", sha: "abc1234" },
    { name: "docs", state: "passed" },
  ] as const;
  const measured = {
    ...options.deps,
    gatekeeper: {
      ...options.deps.gatekeeper,
      gate: async () => ({ green: false, summary: "red", findings: "f", sha: "abc1234", checks }),
    },
    // A miss of the changed-lines condition keeps what the Gatekeeper's verdict was measured on.
    changedCoverage: async () => ({ passed: false, summary: "uncovered", findings: "lines" }),
  };
  const input = { item, code: { worktree: "/w" }, pr: { number: 7, url: "u" } };

  const result = await gateStep(measured, input);
  await gateStep(options.deps, input);

  // The state of the workflow keeps the verdict alone.
  assert.deepEqual(result, { green: false, summary: "red; uncovered", findings: "f\n\nlines" });
  assert.deepEqual(
    runLog.entries().map((entry) => entry.detail),
    [
      { pr: 7, summary: "red; uncovered", sha: "abc1234", checks: checks.map((c) => ({ ...c })) },
      // A Gatekeeper that names neither, as the lines of an older log.
      { pr: 7, summary: "Quality gate failed" },
    ],
  );
});

test("gate asks for the verdict on what the worktree of the Coder's run has checked out", async (t) => {
  const { options } = taskFixture(tempDir(t));
  const asked: unknown[] = [];
  const deps = {
    ...options.deps,
    gatekeeper: {
      ...options.deps.gatekeeper,
      gate: async (request: GateRequest) => {
        asked.push(request);
        return { green: true, summary: "green", findings: "" };
      },
    },
  };
  const pr = { number: 7, url: "u" };

  await gateStep(deps, { item, code: { worktree: "/w" }, pr });
  // A state without a worktree, as nothing writes it today: the Gatekeeper is told of none.
  await gateStep(deps, { item, pr });

  assert.deepEqual(asked, [
    { item: ITEM, pr, worktree: "/w" },
    { item: ITEM, pr },
  ]);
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

/**
 * The deps with the conventions of a merged item asked from a fake model, which gives `reply` or
 * throws it, and kept in a list.
 */
function withConventions(deps: TaskDeps, reply: string | Error) {
  const prompts: string[] = [];
  const kept: Lesson[] = [];
  const ask = async (prompt: string) => {
    prompts.push(prompt);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const memory = {
    lessons: async () => [],
    remember: async (lesson: Lesson) => kept.push(lesson) > 0,
  };
  const conventions = (merged: MergedChange) => recordConventions({ ask, memory }, merged);
  return { deps: { ...deps, conventions }, prompts, kept };
}

test("record asks the model once for the conventions of a merged item, before the ledger entry", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t));
  const { deps, prompts, kept } = withConventions(options.deps, '["Add a test with each fix."]');
  const inLedger: boolean[] = [];
  const conventions = async (merged: MergedChange) => {
    inLedger.push(ledger.has("todo-1"));
    await deps.conventions(merged);
  };

  const written = await recordStep(
    { ...deps, conventions },
    { item, code: { summary: "Added the tests." }, merge: { merged: true } },
  );

  assert.equal(prompts.length, 1);
  assert.match(String(prompts[0]), /^Merged work item: Handle the empty list\n/);
  assert.match(String(prompts[0]), /in the Coder's words:\nAdded the tests\.\n/);
  assert.deepEqual(
    kept.map((lesson) => [lesson.content, lesson.tags]),
    [["Repo convention: Add a test with each fix.", ["lesson", "convention"]]],
  );
  assert.deepEqual(inLedger, [false]);
  assert.equal(written.outcome, "merged");
});

test("record asks for no conventions of an item that was not merged", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t));
  const { deps, prompts, kept } = withConventions(options.deps, '["Add a test with each fix."]');

  const left = await recordStep(deps, {
    item,
    code: { summary: "Half done." },
    revise: { round: 4, exhausted: true, reason: "Not green", feedback: "last output" },
  });
  const failed = await recordStep(deps, {
    item: { ...item, id: "todo-2" },
    code: { summary: "Done." },
    merge: { merged: false, reason: "The branch is behind main" },
  });

  assert.equal(left.outcome, "needs-human");
  assert.equal(failed.outcome, "failed");
  assert.deepEqual(prompts, []);
  assert.deepEqual(kept, []);
  assert.equal(ledger.entries().length, 2);
});

test("an item stays merged when its conventions cannot be asked for or kept", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t));
  const down = withConventions(options.deps, new Error("the model is down"));
  const broken = {
    ...options.deps,
    conventions: async () => {
      throw new Error("the memory file is locked");
    },
  };
  const merged = { code: { summary: "Done." }, merge: { merged: true } };

  const first = await recordStep(down.deps, { item, ...merged });
  const second = await recordStep(broken, { item: { ...item, id: "todo-2" }, ...merged });

  assert.equal(down.prompts.length, 1);
  assert.deepEqual(down.kept, []);
  assert.equal(first.outcome, "merged");
  assert.equal(second.outcome, "merged");
  assert.deepEqual(
    ledger.entries().map((entry) => entry.outcome),
    ["merged", "merged"],
  );
});

test("record keeps the files a merged item changed, as git names them", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t));
  const asked: string[] = [];
  const workspace = {
    ...options.deps.workspace,
    changedFiles: async (of: { id: string }) => {
      asked.push(of.id);
      return ["src/list.ts", "docs/SPEC.md"];
    },
  };

  await recordStep({ ...options.deps, workspace }, { item, merge: { merged: true } });

  assert.deepEqual(asked, ["todo-1"]);
  assert.deepEqual(ledger.get("todo-1")?.changedFiles, ["src/list.ts", "docs/SPEC.md"]);
});

test("an item stays merged, without changed files, when git cannot name them", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t));
  const workspace = {
    ...options.deps.workspace,
    changedFiles: async () => {
      throw new Error("git diff failed for night/todo-1: fatal: bad revision");
    },
  };

  const written = await recordStep(
    { ...options.deps, workspace },
    { item, code: { summary: "Done." }, merge: { merged: true } },
  );

  assert.equal(written.outcome, "merged");
  assert.deepEqual(ledger.get("todo-1"), {
    ts: "2026-12-22T20:00:00.000Z",
    item: "todo-1",
    outcome: "merged",
    source: "todo",
    title: "Handle the empty list",
    summary: "Done.",
    reviseRounds: 0,
  });
});

test("record asks git for no files of an item that was not merged", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t));
  const workspace = {
    ...options.deps.workspace,
    changedFiles: async () => assert.fail("not merged: nothing to ask"),
  };

  await recordStep(
    { ...options.deps, workspace },
    { item, merge: { merged: false, reason: "The branch is behind main" } },
  );

  assert.equal(ledger.get("todo-1")?.outcome, "failed");
  assert.equal("changedFiles" in (ledger.get("todo-1") ?? {}), false);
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

const COVERAGE_MET: ChangedCoverageCheck = {
  passed: true,
  summary: "changed-lines coverage 100% meets the required 80%",
  findings: "",
};

const COVERAGE_MISSED: ChangedCoverageCheck = {
  passed: false,
  summary: "changed-lines coverage 50% is below the required 80%",
  findings:
    "Changed-lines coverage is 50%, below the required 80%.\n- src/list.ts: uncovered changed lines 12-14, 20",
};

/** The gate step as the workflow asks it, after the Coder's run in the item's worktree. */
const AT_GATE = { item, code: { ok: true, worktree: "/worktrees/todo-1" }, pr: PR };

/** A fixture whose gate has the changed-lines condition, answered with `check` every time. */
function conditioned(t: TestContext, check: ChangedCoverageCheck, script: WorldScript = {}) {
  const { runLog, options } = taskFixture(tempDir(t), { script });
  const asked: string[] = [];
  const changedCoverage = async (worktree: string) => {
    asked.push(worktree);
    return check;
  };
  /** The `gate.passed` and `gate.failed` of the run log, each with its detail. */
  const gateEvents = () =>
    runLog
      .entries()
      .filter((entry) => entry.event.startsWith("gate."))
      .map((entry) => [entry.event, entry.detail]);
  return { deps: { ...options.deps, changedCoverage }, plain: options.deps, asked, gateEvents };
}

test("a green gate whose changed lines are covered passes as it does without the condition", async (t) => {
  const { deps, plain, asked, gateEvents } = conditioned(t, COVERAGE_MET);

  const gate = await gateStep(deps, AT_GATE);

  assert.deepEqual(gate, { green: true, summary: "Quality gate passed", findings: "" });
  // The condition was asked of the worktree of the Coder's run.
  assert.deepEqual(asked, ["/worktrees/todo-1"]);
  assert.deepEqual(gateEvents(), [["gate.passed", { pr: 1, summary: "Quality gate passed" }]]);
  assert.deepEqual(await gateStep(plain, AT_GATE), gate);
  assert.deepEqual(asked, ["/worktrees/todo-1"]);
});

test("a green gate whose changed lines are not covered is a revise round with those lines", async (t) => {
  const { deps, gateEvents } = conditioned(t, COVERAGE_MISSED);
  const summary = "Quality gate passed; changed-lines coverage 50% is below the required 80%";

  const gate = await gateStep(deps, AT_GATE);
  const revised = await reviseStep(deps, { ...AT_GATE, verify: { passed: true }, gate });

  assert.deepEqual(gate, { green: false, summary, findings: COVERAGE_MISSED.findings });
  assert.deepEqual(gateEvents(), [["gate.failed", { pr: 1, summary }]]);
  assert.deepEqual(revised, {
    round: 1,
    exhausted: false,
    cause: "gate",
    feedback: COVERAGE_MISSED.findings,
  });
  assert.match(
    coderPrompt(ITEM, "b", revised),
    /did not pass the quality gate\. Findings:\nChanged-lines coverage is 50%, below the required 80%\.\n- src\/list\.ts: uncovered changed lines 12-14, 20\n/,
  );
});

test("a red gate and uncovered changed lines are one report, the gate's findings first", async (t) => {
  const { deps } = conditioned(t, COVERAGE_MISSED, { gate: [false] });

  assert.deepEqual(await gateStep(deps, AT_GATE), {
    green: false,
    summary: "Quality gate failed; changed-lines coverage 50% is below the required 80%",
    findings: `finding 1\n\n${COVERAGE_MISSED.findings}`,
  });
});

test("a red gate whose changed lines are covered keeps its own findings alone", async (t) => {
  const { deps, asked } = conditioned(t, COVERAGE_MET, { gate: [false] });

  assert.deepEqual(await gateStep(deps, AT_GATE), {
    green: false,
    summary: "Quality gate failed",
    findings: "finding 1",
  });
  assert.deepEqual(asked, ["/worktrees/todo-1"]);
});

test("long findings of the gate are cut on their own, and the uncovered lines stay whole", async (t) => {
  const { deps } = conditioned(t, COVERAGE_MISSED);
  const long = { green: false, summary: "Quality gate failed", findings: "S1481 ".repeat(1000) };
  const gatekeeper = { ...deps.gatekeeper, gate: async () => long };

  const gate = await gateStep({ ...deps, gatekeeper }, AT_GATE);

  assert.equal(gate.findings, `…${long.findings.slice(-4000)}\n\n${COVERAGE_MISSED.findings}`);
});

test("the changed lines are not looked at for an item whose time is up", async (t) => {
  const { options } = worked(t, 91);
  const changedCoverage = async () => assert.fail("the gate did not start");

  assert.deepEqual(await gateStep({ ...options.deps, changedCoverage }, AT_GATE), {
    green: false,
    summary: "time budget exceeded",
    findings: "",
  });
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

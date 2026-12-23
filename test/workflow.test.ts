import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { activeMinutes } from "../src/duration.ts";
import { Ledger } from "../src/ledger.ts";
import { CrewMemory } from "../src/memory.ts";
import type { RebaseResult } from "../src/rebase.ts";
import { PLANNER_AGENT_ID } from "../src/roles/planner.ts";
import { runTask, STEP_ROLES, stepDuration, TASK_STEPS, verifiedOf } from "../src/workflow.ts";
import type { Workspace } from "../src/worktree.ts";
import {
  BRIEF,
  HEAD,
  ITEM,
  logWorked,
  REBASED,
  type TaskFixture,
  taskFixture,
  UP_TO_DATE,
  type WorldScript,
} from "./fakes.ts";
import { tempDir } from "./helpers.ts";

test("a green item goes from plan to merge and into the ledger", async (t) => {
  const { world, ledger, checkpoints, runLog, options } = taskFixture(tempDir(t));

  const result = await runTask(options);

  assert.equal(result.status, "finished");
  assert.equal(result.resumed, false);
  assert.deepEqual(world.started(), ["plan", "code", "verify", "open_pr", "gate", "merge"]);
  assert.deepEqual(ledger.entries(), [
    {
      ts: "2026-12-22T20:00:00.000Z",
      item: "todo-1",
      outcome: "merged",
      source: "todo",
      title: "Handle the empty list",
      pr: "https://github.example/pull/1",
      summary: "Implemented in round-0.",
      reviseRounds: 0,
      detail: { gate: "Quality gate passed" },
      changedFiles: ["src/list.ts", "test/list.test.ts"],
    },
  ]);
  assert.deepEqual(result.entry, ledger.get("todo-1"));
  assert.deepEqual(checkpoints.items(), []);
  assert.deepEqual(world.state().prs, { "night/todo-1": { number: 1, open: false, merged: true } });
  // Merged: the worktree and the branch of the item are removed, once.
  assert.deepEqual(world.state().released, ["todo-1"]);
  assert.deepEqual(
    runLog.entries().map((entry) => `${entry.event} ${entry.detail?.step ?? ""}`.trim()),
    [
      "item.started",
      ...["plan", "code", "verify", "open_pr"].flatMap((step) => [
        `step.started ${step}`,
        `step.finished ${step}`,
      ]),
      "step.started gate",
      "gate.passed",
      "step.finished gate",
      "step.started merge",
      "pr.merged",
      "step.finished merge",
      "step.started record",
      "step.finished record",
      "item.finished",
    ].toSpliced(8, 0, "pr.opened"),
  );
  const logged = runLog.entries();
  assert.equal(logged.find((entry) => entry.detail?.step === "code")?.role, "coder");
  assert.deepEqual(logged.at(-1)?.detail, {
    outcome: "merged",
    pr: "https://github.example/pull/1",
  });
});

test("the planner reads the item and the coder gets its brief", async (t) => {
  const { world, options } = taskFixture(tempDir(t));

  await runTask(options);

  const [plan] = world.startsOf("plan");
  assert.match(String(plan?.prompt), /Work item todo-1 \(source: todo, priority 2\)/);
  assert.match(String(plan?.prompt), /src\/list\.ts:12 TODO handle the empty list/);
  const [code] = world.startsOf("code");
  assert.equal(code?.label, "round-0");
  assert.equal(code?.resume, null);
  assert.match(String(code?.prompt), /Task brief from the Planner:\nGoal: handle the empty list\./);
  assert.match(String(code?.prompt), /Do not push/);
});

test("the planner is told the files that merged items with a similar title changed", async (t) => {
  const dir = tempDir(t);
  const first = taskFixture(join(dir, "first"));
  await runTask(first.options);
  // The first item had no earlier one: its prompt ends with the item.
  assert.match(String(first.world.startsOf("plan")[0]?.prompt), /handle the empty list$/);

  const similar = { ...ITEM, id: "todo-2", title: "Handle the empty list of users" };
  const second = taskFixture(join(dir, "second"), { item: similar, ledger: first.ledger });
  await runTask(second.options);

  const prompt = String(second.world.startsOf("plan")[0]?.prompt);
  assert.ok(
    prompt.endsWith(
      [
        "src/list.ts:12 TODO handle the empty list",
        "",
        "Similar items merged earlier, with the files each one changed:",
        "- Handle the empty list",
        "  - src/list.ts",
        "  - test/list.test.ts",
      ].join("\n"),
    ),
    prompt,
  );
  // The steps after the Planner read the item out of the same input.
  assert.equal(second.ledger.get("todo-2")?.title, "Handle the empty list of users");

  const other = { ...ITEM, id: "todo-3", title: "Bump zod" };
  const third = taskFixture(join(dir, "third"), { item: other, ledger: first.ledger });
  await runTask(third.options);
  assert.doesNotMatch(String(third.world.startsOf("plan")[0]?.prompt), /Similar items/);
});

test("failed local checks go back to code with the output, in the same session", async (t) => {
  const { world, ledger, options } = taskFixture(tempDir(t), { script: { verify: [false] } });

  await runTask(options);

  assert.deepEqual(world.started(), [
    "plan",
    "code",
    "verify",
    "code",
    "verify",
    "open_pr",
    "gate",
    "merge",
  ]);
  const [, second] = world.startsOf("code");
  assert.equal(second?.label, "round-1");
  assert.equal(second?.resume, "sess_todo-1");
  assert.match(String(second?.prompt), /^Revise round 1 /);
  assert.match(String(second?.prompt), /`npm run check` fails on your branch.*\ncheck failure 1/);
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  assert.equal(ledger.get("todo-1")?.reviseRounds, 1);
});

test("the step.finished of verify says what the local checks found, and on which commit", async (t) => {
  // The checks fail and then pass on one commit, and a third time on a worktree with changes.
  const { runLog, options } = taskFixture(tempDir(t), {
    script: { verify: [false, true], verifySha: [HEAD, HEAD], gate: [false] },
  });

  await runTask(options);

  const finished = runLog.entries().filter((entry) => entry.event === "step.finished");
  assert.deepEqual(
    finished
      .filter((entry) => entry.detail?.step === "verify")
      .map(({ detail }) => ({ passed: detail?.passed, sha: detail?.sha })),
    [
      { passed: false, sha: HEAD },
      { passed: true, sha: HEAD },
      { passed: true, sha: undefined },
    ],
  );
  // No other step says so.
  const others = finished.filter((entry) => entry.detail?.step !== "verify");
  assert.equal(others.length > 0, true);
  for (const { detail } of others) {
    assert.equal(detail && ("passed" in detail || "sha" in detail), false);
  }
});

test("only a verify step that ended with a result says what the checks found", () => {
  const step = (nodeId: string, output?: unknown) =>
    ({ nodeId, output }) as unknown as Parameters<typeof verifiedOf>[0];

  assert.deepEqual(verifiedOf(step("verify", { content: { passed: true, sha: HEAD } })), {
    passed: true,
    sha: HEAD,
  });
  assert.deepEqual(verifiedOf(step("verify", { content: { passed: false, sha: 7 } })), {
    passed: false,
  });
  assert.deepEqual(verifiedOf(step("code", { content: { passed: true, sha: HEAD } })), {});
  // A step that threw has no output, and one that answered something else has no result.
  assert.deepEqual(verifiedOf(step("verify")), {});
  assert.deepEqual(verifiedOf(step("verify", { content: "passed" })), {});
  assert.deepEqual(verifiedOf(step("verify", { content: { output: "ok" } })), {});
  assert.deepEqual(verifiedOf(undefined), {});
});

test("a red gate hands the findings to the coder and reuses the pull request", async (t) => {
  const { world, ledger, runLog, options } = taskFixture(tempDir(t), {
    script: { gate: [false] },
  });

  await runTask(options);

  assert.deepEqual(world.started().slice(4), [
    "gate",
    "code",
    "verify",
    "open_pr",
    "gate",
    "merge",
  ]);
  assert.match(String(world.startsOf("code")[1]?.prompt), /quality gate. Findings:\nfinding 1/);
  assert.equal(world.state().opened, 1);
  // The Gatekeeper is told the round each time: its summary comment counts the revise rounds.
  assert.deepEqual(
    world.startsOf("open_pr").map((call) => call.rounds),
    [0, 1],
  );
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  const events = runLog.entries().map((entry) => entry.event);
  assert.equal(events.filter((event) => event === "pr.opened").length, 1);
  assert.deepEqual(
    events.filter((event) => event.startsWith("gate.")),
    ["gate.failed", "gate.passed"],
  );
});

test("changed lines no test runs send a green gate back to the coder, then the item merges", async (t) => {
  const { world, ledger, runLog, options } = taskFixture(tempDir(t));
  const findings =
    "Changed-lines coverage is 50%, below the required 80%.\n- src/list.ts: uncovered changed lines 12-14, 20";
  const missed = {
    passed: false,
    summary: "changed-lines coverage 50% is below the required 80%",
    findings,
  };
  const met = {
    passed: true,
    summary: "changed-lines coverage 100% meets the required 80%",
    findings: "",
  };
  const asked: string[] = [];
  const changedCoverage = async (worktree: string) => {
    asked.push(worktree);
    return asked.length === 1 ? missed : met;
  };

  await runTask({ ...options, deps: { ...options.deps, changedCoverage } });

  // The Gatekeeper said green both times: the first round is the condition's alone.
  assert.deepEqual(world.started().slice(4), [
    "gate",
    "code",
    "verify",
    "open_pr",
    "gate",
    "merge",
  ]);
  // Each time it was asked of the worktree the Coder worked in.
  assert.deepEqual(asked, ["/worktrees/todo-1", "/worktrees/todo-1"]);
  assert.match(
    String(world.startsOf("code")[1]?.prompt),
    /quality gate\. Findings:\nChanged-lines coverage is 50%, below the required 80%\.\n- src\/list\.ts: uncovered changed lines 12-14, 20\n/,
  );
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  assert.equal(ledger.get("todo-1")?.reviseRounds, 1);
  assert.deepEqual(ledger.get("todo-1")?.detail, { gate: "Quality gate passed" });
  assert.deepEqual(
    runLog
      .entries()
      .filter((entry) => entry.event.startsWith("gate."))
      .map((entry) => [entry.event, entry.detail?.summary]),
    [
      ["gate.failed", `Quality gate passed; ${missed.summary}`],
      ["gate.passed", "Quality gate passed"],
    ],
  );
});

test("after 3 revise rounds the pull request is closed and the item left for a human", async (t) => {
  const { world, ledger, checkpoints, options } = taskFixture(tempDir(t), {
    script: { gate: [false, false, false, false] },
  });

  const result = await runTask(options);

  assert.equal(world.startsOf("code").length, 4);
  assert.equal(world.startsOf("gate").length, 4);
  assert.equal(world.startsOf("merge").length, 0);
  assert.deepEqual(world.startsOf("give_up"), [
    {
      step: "give_up",
      phase: "start",
      pr: 1,
      reason: "Not green after 3 revise rounds: the quality gate did not pass",
    },
  ]);
  assert.deepEqual(world.state().prs["night/todo-1"], { number: 1, open: false, merged: false });
  assert.deepEqual(world.state().needsHuman, ["todo-1"]);
  // Given up: the worktree and the branch of the item are removed all the same, once.
  assert.deepEqual(world.state().released, ["todo-1"]);
  assert.equal(result.entry?.outcome, "needs-human");
  assert.equal(
    result.entry?.reason,
    "Not green after 3 revise rounds: the quality gate did not pass",
  );
  assert.equal(result.entry?.lastError, "finding 4");
  assert.equal(result.entry?.reviseRounds, 3);
  assert.equal(ledger.entries().length, 1);
  assert.deepEqual(checkpoints.items(), []);
});

test("a failed Tirion run counts against the revise limit", async (t) => {
  const { world, ledger, options } = taskFixture(tempDir(t), {
    script: { code: [false, false, false, false] },
  });

  await runTask(options);

  assert.deepEqual(world.started(), ["plan", "code", "code", "code", "code", "give_up"]);
  assert.match(String(world.startsOf("code")[1]?.prompt), /ended with an error:\nTirion exited/);
  assert.equal(world.startsOf("give_up")[0]?.pr, null);
  const entry = ledger.get("todo-1");
  assert.equal(entry?.outcome, "needs-human");
  assert.equal(entry?.reason, "Not green after 3 revise rounds: Tirion failed");
  assert.equal(entry?.pr, undefined);
});

test("one failed Tirion run is revised and the item still merges", async (t) => {
  const { world, ledger, options } = taskFixture(tempDir(t), { script: { code: [false] } });

  await runTask(options);

  assert.deepEqual(world.started(), ["plan", "code", "code", "verify", "open_pr", "gate", "merge"]);
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
});

test("a pull request that cannot be merged is recorded as failed", async (t) => {
  const { ledger, options } = taskFixture(tempDir(t), { script: { merge: [false] } });

  await runTask(options);

  const entry = ledger.get("todo-1");
  assert.equal(entry?.outcome, "failed");
  assert.equal(entry?.reason, "The branch is behind main");
  assert.equal(entry?.pr, "https://github.example/pull/1");
});

test("a worktree that cannot be freed does not change how the item ended", async (t) => {
  const { ledger, checkpoints, runLog, options } = taskFixture(tempDir(t));
  const workspace = {
    ...options.deps.workspace,
    release: async () => {
      throw new Error("git is down");
    },
  };

  const result = await runTask({ ...options, deps: { ...options.deps, workspace } });

  assert.equal(result.status, "finished");
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  assert.equal(ledger.entries().length, 1);
  assert.deepEqual(checkpoints.items(), []);
  // The failure is logged as a warning, before the item is reported finished.
  const [warning, finished] = runLog.entries().slice(-2);
  assert.equal(warning?.event, "worktree.cleanup.failed");
  assert.equal(warning?.item, "todo-1");
  assert.deepEqual(warning?.detail, { error: "Error: git is down" });
  assert.equal(finished?.event, "item.finished");
  assert.deepEqual(finished?.detail, {
    outcome: "merged",
    pr: "https://github.example/pull/1",
  });
});

/** A workspace that notes what the ledger held for the item at each cleanup. */
function releaseSpy(fixture: TaskFixture) {
  const seen: (string | undefined)[] = [];
  const workspace: Workspace = {
    ...fixture.options.deps.workspace,
    release: async (item) => void seen.push(fixture.ledger.get(item.id)?.outcome),
  };
  const options = { ...fixture.options, deps: { ...fixture.options.deps, workspace } };
  return { seen, options };
}

const ENDINGS: readonly { outcome: string; script: WorldScript }[] = [
  { outcome: "merged", script: {} },
  { outcome: "needs-human", script: { gate: [false, false, false, false] } },
  { outcome: "failed", script: { throwAt: "gate" } },
];

for (const { outcome, script } of ENDINGS) {
  test(`an item recorded as ${outcome} is cleaned up once, after its ledger entry`, async (t) => {
    const { seen, options } = releaseSpy(taskFixture(tempDir(t), { script }));

    const result = await runTask(options);

    assert.equal(result.entry?.outcome, outcome);
    // The entry was in the ledger when the cleanup was asked for.
    assert.deepEqual(seen, [outcome]);
  });
}

/** A ledger whose file cannot be written. */
class FullDiskLedger extends Ledger {
  override record(): never {
    throw new Error("disk full");
  }
}

test("an item whose ledger entry cannot be written keeps its worktree and branch", async (t) => {
  const dir = tempDir(t);
  const ledger = new FullDiskLedger({ path: join(dir, "ledger.jsonl") });
  const { world, checkpoints, options } = taskFixture(dir, { ledger });

  await assert.rejects(runTask(options), /disk full/);

  assert.equal(world.state().released, undefined);
  assert.deepEqual(ledger.entries(), []);
  // Not finished: the checkpoint stays, and the item is taken up again.
  assert.deepEqual(checkpoints.items(), ["todo-1"]);
});

test("an item in the ledger is never run again", async (t) => {
  const { world, ledger, checkpoints, options } = taskFixture(tempDir(t));
  const first = await runTask(options);
  const calls = world.calls().length;
  checkpoints.save({
    item: ITEM.id,
    workflowId: "nightshift-task",
    workflowRunId: "workflow_run_old",
    input: null,
    checkpoint: {
      id: "left-over",
      phase: "after_superstep",
      superstep: 1,
      createdAt: "2026-12-22T20:00:00.000Z",
      completedNodeIds: ["plan"],
      scheduledNodeIds: ["plan"],
      matchedEdgeIds: [],
      nextNodeIds: ["code"],
      state: {},
    },
  });

  const again = await runTask(options);

  assert.deepEqual(again, { status: "finished", resumed: false, entry: first.entry });
  // What a killed process may have left is cleaned up again, which is safe to repeat.
  assert.deepEqual(world.state().released, ["todo-1", "todo-1"]);
  assert.equal(world.calls().length, calls);
  assert.equal(ledger.entries().length, 1);
  assert.deepEqual(checkpoints.items(), []);
});

test("a step that throws ends the item as failed, with the step named", async (t) => {
  const { world, ledger, checkpoints, runLog, options } = taskFixture(tempDir(t), {
    script: { throwAt: "gate" },
  });

  const result = await runTask(options);

  assert.equal(result.status, "finished");
  assert.equal(result.entry?.outcome, "failed");
  assert.equal(result.entry?.reason, "The gate step failed");
  assert.match(String(result.entry?.lastError), /gate is down/);
  assert.deepEqual(world.started().slice(-2), ["open_pr", "gate"]);
  assert.equal(ledger.entries().length, 1);
  assert.deepEqual(checkpoints.items(), []);
  const gate = runLog.entries().filter((entry) => entry.detail?.step === "gate");
  assert.deepEqual(
    gate.map((entry) => entry.detail?.status ?? "started"),
    ["started", "failed"],
  );
});

test("a drained run stops after the step in flight and resumes without repeating it", async (t) => {
  const dir = tempDir(t);
  const drain = new AbortController();
  const first = taskFixture(dir, {
    hook: (step, phase) => {
      if (step === "verify" && phase === "effect") drain.abort();
    },
  });

  const stopped = await runTask({ ...first.options, drain: drain.signal });

  assert.deepEqual(stopped, { status: "interrupted", resumed: false });
  assert.deepEqual(first.world.started(), ["plan", "code", "verify"]);
  assert.deepEqual(first.checkpoints.items(), ["todo-1"]);
  assert.deepEqual(first.checkpoints.load("todo-1")?.checkpoint.nextNodeIds, ["open_pr"]);
  assert.equal(first.ledger.entries().length, 0);
  // In flight: the worktree and the branch are what the resumed run goes on with.
  assert.equal(first.world.state().released, undefined);

  const second = taskFixture(dir);
  const resumed = await runTask(second.options);

  assert.equal(resumed.status, "finished");
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.entry?.outcome, "merged");
  assert.deepEqual(second.world.started(), ["plan", "code", "verify", "open_pr", "gate", "merge"]);
  assert.equal(second.ledger.entries().length, 1);
  assert.deepEqual(second.checkpoints.items(), []);
  const started = second.runLog.entries().filter((entry) => entry.event === "item.started");
  assert.deepEqual(
    started.map((entry) => entry.detail?.resumed),
    [false, true],
  );
});

test("a checkpoint of a different workflow graph starts the item again", async (t) => {
  const dir = tempDir(t);
  const drain = new AbortController();
  const first = taskFixture(dir, { hook: () => drain.abort() });
  await runTask({ ...first.options, drain: drain.signal });
  const saved = first.checkpoints.load("todo-1");
  assert.ok(saved);
  assert.deepEqual(saved.checkpoint.nextNodeIds, ["code"]);
  assert.equal(typeof saved.checkpoint.graphFingerprint, "string");
  first.checkpoints.save({
    ...saved,
    checkpoint: { ...saved.checkpoint, graphFingerprint: "another-graph" },
  });

  const second = taskFixture(dir);
  const result = await runTask(second.options);

  assert.equal(result.entry?.outcome, "merged");
  assert.deepEqual(second.world.started(), [
    "plan",
    "plan",
    "code",
    "verify",
    "open_pr",
    "gate",
    "merge",
  ]);
  assert.equal(second.ledger.entries().length, 1);
});

test("what a red gate taught is recalled by the planner on a later item", async (t) => {
  const dir = tempDir(t);
  const memory = new CrewMemory({ dir: join(dir, "memory"), agentId: PLANNER_AGENT_ID });
  const first = taskFixture(join(dir, "first"), { script: { gate: [false] }, memory });

  await runTask(first.options);

  // The first brief was written with no lesson to recall.
  assert.doesNotMatch(String(first.world.startsOf("plan")[0]?.system), /Memory context/);
  const kept = await memory.lessons();
  assert.deepEqual(
    kept.map((record) => [record.metadata?.key, record.tags]),
    [["todo-1:fixed", ["lesson", "fixed", "gate", "todo"]]],
  );
  assert.match(String(kept[0]?.content), /What was reported:\nfinding 1\nHow it was fixed:\n/);

  const similar = { ...ITEM, id: "todo-2", title: "Handle the empty list of users" };
  const second = taskFixture(join(dir, "second"), { item: similar, memory });
  await runTask(second.options);

  const [plan] = second.world.startsOf("plan");
  assert.match(String(plan?.system), /Memory context/);
  assert.match(
    String(plan?.system),
    /was merged after 1 revise round: the quality gate did not pass/,
  );
  assert.match(String(plan?.prompt), /^Work item todo-2 /);
  // One model call for the brief: recalling costs none.
  assert.equal(second.world.startsOf("plan").length, 1);
  // An item that passed at once leaves no lesson.
  assert.equal((await memory.lessons()).length, 1);
});

/** The detail of the `step.finished` lines of the plan step, in the order they were written. */
function planFinished({ runLog }: TaskFixture) {
  return runLog
    .entries()
    .filter((entry) => entry.event === "step.finished" && entry.detail?.step === "plan")
    .map((entry) => entry.detail);
}

test("the brief is kept with the item's evidence and its start is on the plan step's line", async (t) => {
  const dir = tempDir(t);
  const fixture = taskFixture(dir);

  await runTask(fixture.options);

  assert.deepEqual(readdirSync(join(dir, "tirion", "todo-1")), ["brief.md"]);
  assert.equal(readFileSync(join(dir, "tirion", "todo-1", "brief.md"), "utf8"), BRIEF);
  const [plan, ...more] = planFinished(fixture);
  assert.deepEqual(more, []);
  assert.equal(plan?.status, "succeeded");
  assert.equal(plan?.brief, BRIEF);
  assert.equal(typeof plan?.durationMs, "number");
  // The plan step alone has a brief.
  const others = fixture.runLog
    .entries()
    .filter((entry) => entry.event === "step.finished" && entry.detail?.step !== "plan");
  assert.equal(others.length, 6);
  for (const entry of others) assert.equal("brief" in (entry.detail ?? {}), false);
});

test("a long brief is kept whole in its file and cut to 500 characters on the line", async (t) => {
  const dir = tempDir(t);
  const fixture = taskFixture(dir);
  const long = `# Brief\n\n${"Handle the empty list — no crash. ".repeat(40)}\nThe end.\n`;
  const model = { ...fixture.world.model, generate: async () => ({ content: long }) };

  const result = await runTask({ ...fixture.options, providers: [model] });

  assert.equal(result.entry?.outcome, "merged");
  assert.ok(long.length > 500);
  assert.equal(readFileSync(join(dir, "tirion", "todo-1", "brief.md"), "utf8"), long);
  assert.equal(planFinished(fixture)[0]?.brief, long.slice(0, 500));
  // The Coder gets the whole brief, as before.
  assert.ok(String(fixture.world.startsOf("code")[0]?.prompt).includes(long.trimEnd()));
});

test("a plan step repeated after a restart leaves the same one file", async (t) => {
  const dir = tempDir(t);
  const drain = new AbortController();
  const first = taskFixture(dir, { hook: () => drain.abort() });
  await runTask({ ...first.options, drain: drain.signal });
  const file = join(dir, "tirion", "todo-1", "brief.md");
  assert.equal(readFileSync(file, "utf8"), BRIEF);
  const saved = first.checkpoints.load("todo-1");
  assert.ok(saved);
  // A checkpoint that cannot be continued: the restarted item plans again.
  first.checkpoints.save({
    ...saved,
    checkpoint: { ...saved.checkpoint, graphFingerprint: "another-graph" },
  });

  const second = taskFixture(dir);
  const result = await runTask(second.options);

  assert.equal(result.entry?.outcome, "merged");
  assert.equal(second.world.startsOf("plan").length, 2);
  assert.deepEqual(readdirSync(join(dir, "tirion", "todo-1")), ["brief.md"]);
  assert.equal(readFileSync(file, "utf8"), BRIEF);
  assert.deepEqual(
    planFinished(second).map((detail) => detail?.brief),
    [BRIEF, BRIEF],
  );
});

test("a resumed item that does not plan again keeps the brief it has", async (t) => {
  const dir = tempDir(t);
  const drain = new AbortController();
  const first = taskFixture(dir, { hook: () => drain.abort() });
  await runTask({ ...first.options, drain: drain.signal });

  const second = taskFixture(dir);
  const result = await runTask(second.options);

  assert.equal(result.resumed, true);
  assert.equal(second.world.startsOf("plan").length, 1);
  assert.deepEqual(readdirSync(join(dir, "tirion", "todo-1")), ["brief.md"]);
  assert.equal(readFileSync(join(dir, "tirion", "todo-1", "brief.md"), "utf8"), BRIEF);
  assert.equal(planFinished(second).length, 1);
});

test("a brief that cannot be written is said on the line and the item goes on", async (t) => {
  const dir = tempDir(t);
  const fixture = taskFixture(dir);
  // A file where the evidence directory should be: nothing can be created under it.
  writeFileSync(join(dir, "tirion"), "");

  const result = await runTask(fixture.options);

  assert.equal(result.entry?.outcome, "merged");
  const [plan] = planFinished(fixture);
  assert.equal(plan?.brief, BRIEF);
  assert.match(String(plan?.briefError), /ENOTDIR|EEXIST/);
  assert.match(String(fixture.world.startsOf("code")[0]?.prompt), /Goal: handle the empty list\./);
});

test("every finished step is logged with the time it took", async (t) => {
  const { runLog, options } = taskFixture(tempDir(t));

  await runTask(options);

  const finished = runLog.entries().filter((entry) => entry.event === "step.finished");
  assert.equal(finished.length, 7);
  for (const entry of finished) {
    const ms = entry.detail?.durationMs;
    assert.ok(typeof ms === "number" && ms >= 0, `${entry.detail?.step}: ${ms}`);
  }
});

test("the time of a step is the time between the start and the end Omega recorded", () => {
  const step = {
    nodeId: "code",
    kind: "tool",
    status: "succeeded",
    superstep: 2,
    input: null,
  } as const;
  const startedAt = "2026-12-22T20:10:00.000Z";

  assert.deepEqual(stepDuration({ ...step, startedAt, endedAt: "2026-12-22T20:24:00.250Z" }), {
    durationMs: 14 * 60_000 + 250,
  });
  assert.deepEqual(stepDuration({ ...step, startedAt, endedAt: startedAt }), { durationMs: 0 });
  // No step on the event, a time that cannot be read, an end before the start: no duration.
  assert.deepEqual(stepDuration(undefined), {});
  assert.deepEqual(stepDuration({ ...step, startedAt, endedAt: "" }), {});
  assert.deepEqual(stepDuration({ ...step, startedAt: "soon", endedAt: startedAt }), {});
  assert.deepEqual(stepDuration({ ...step, startedAt, endedAt: "2026-12-22T20:09:00.000Z" }), {});
});

/** A fixture in which the step named `during` takes `minutes`, as its line in the run log says. */
function slowStep(dir: string, during: string, minutes: number, script: WorldScript = {}) {
  const fixture: TaskFixture = taskFixture(dir, {
    script,
    hook: (step, phase) => {
      if (step === during && phase === "effect") logWorked(fixture.runLog, minutes);
    },
  });
  return fixture;
}

const OUT_OF_TIME = { step: "give_up", phase: "start", reason: "time budget exceeded" };

test("an item whose time is up at a red gate is given up instead of revised", async (t) => {
  const { world, ledger, checkpoints, options } = slowStep(tempDir(t), "gate", 91, {
    gate: [false],
  });

  const result = await runTask(options);

  // No second round: the give-up of the last revise round, once, with the time as the reason.
  assert.deepEqual(world.started(), ["plan", "code", "verify", "open_pr", "gate", "give_up"]);
  assert.deepEqual(world.startsOf("give_up"), [{ ...OUT_OF_TIME, pr: 1 }]);
  assert.deepEqual(world.state().prs["night/todo-1"], { number: 1, open: false, merged: false });
  assert.deepEqual(world.state().needsHuman, ["todo-1"]);
  assert.deepEqual(world.state().released, ["todo-1"]);
  assert.equal(result.status, "finished");
  assert.equal(result.entry?.outcome, "needs-human");
  assert.equal(result.entry?.reason, "time budget exceeded");
  assert.equal(result.entry?.lastError, "finding 1");
  assert.equal(result.entry?.reviseRounds, 0);
  assert.equal(result.entry?.pr, "https://github.example/pull/1");
  assert.equal(ledger.entries().length, 1);
  assert.deepEqual(checkpoints.items(), []);
});

test("an item under its budget is revised as before", async (t) => {
  const { world, ledger, options } = slowStep(tempDir(t), "gate", 89, { gate: [false] });

  await runTask(options);

  assert.deepEqual(world.started().slice(4), [
    "gate",
    "code",
    "verify",
    "open_pr",
    "gate",
    "merge",
  ]);
  assert.deepEqual(world.startsOf("give_up"), []);
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  assert.equal(ledger.get("todo-1")?.reviseRounds, 1);
});

test("the gate is not waited for once the time of the item is up", async (t) => {
  const { world, runLog, options } = slowStep(tempDir(t), "code", 91);

  const result = await runTask(options);

  // The step that was running finished, and so did the short ones before the gate.
  assert.deepEqual(world.started(), ["plan", "code", "verify", "open_pr", "give_up"]);
  assert.deepEqual(world.startsOf("give_up"), [{ ...OUT_OF_TIME, pr: 1 }]);
  assert.equal(result.entry?.outcome, "needs-human");
  assert.equal(result.entry?.reason, "time budget exceeded");
  assert.equal(result.entry?.summary, "Implemented in round-0.");
  assert.equal(world.state().prs["night/todo-1"]?.open, false);
  const events = runLog.entries().map((entry) => entry.event);
  assert.deepEqual(
    events.filter((event) => event.startsWith("gate.")),
    [],
  );
});

test("Tirion is not started once the time of the item is up", async (t) => {
  const { world, options } = slowStep(tempDir(t), "plan", 91);

  const result = await runTask(options);

  assert.deepEqual(world.started(), ["plan", "give_up"]);
  assert.deepEqual(world.startsOf("give_up"), [{ ...OUT_OF_TIME, pr: null }]);
  assert.equal(result.entry?.outcome, "needs-human");
  assert.equal(result.entry?.reason, "time budget exceeded");
  assert.equal(result.entry?.reviseRounds, 0);
});

test("a fresh process over a log that is past the budget gives the item up without a step", async (t) => {
  const dir = tempDir(t);
  const before = taskFixture(dir);
  logWorked(before.runLog, 50);
  logWorked(before.runLog, 41);
  before.runLog.append("run.resumed", { role: "supervisor", detail: { endAt: "07:00" } });

  // Nothing of the process before but its log.
  const { world, ledger, checkpoints, runLog, options } = taskFixture(dir);
  const result = await runTask(options);

  assert.deepEqual(world.started(), ["give_up"]);
  assert.deepEqual(world.startsOf("give_up"), [{ ...OUT_OF_TIME, pr: null }]);
  assert.deepEqual(result, { status: "finished", resumed: false, entry: ledger.get("todo-1") });
  assert.deepEqual(ledger.entries(), [
    {
      ts: "2026-12-22T20:00:00.000Z",
      item: "todo-1",
      outcome: "needs-human",
      source: "todo",
      title: "Handle the empty list",
      reason: "time budget exceeded",
      reviseRounds: 0,
    },
  ]);
  assert.deepEqual(world.state().needsHuman, ["todo-1"]);
  assert.deepEqual(world.state().released, ["todo-1"]);
  assert.deepEqual(checkpoints.items(), []);
  assert.deepEqual(
    runLog
      .entries()
      .slice(3)
      .map((entry) => [entry.event, entry.detail?.outcome]),
    [
      ["item.started", undefined],
      ["item.finished", "needs-human"],
    ],
  );
});

test("the time an item took is the same after a restart, and the budget is the configured one", async (t) => {
  const dir = tempDir(t);
  const drain = new AbortController();
  const first = taskFixture(dir, { hook: () => drain.abort() });
  // Stopped after `plan`, with 2 minutes of work in the log.
  await runTask({ ...first.options, drain: drain.signal });
  logWorked(first.runLog, 2);
  const spent = activeMinutes(first.runLog.entries(), "todo-1");
  assert.deepEqual(first.checkpoints.load("todo-1")?.checkpoint.nextNodeIds, ["code"]);

  // The process is down for a night: the log of the next one starts hours later.
  const late = () => new Date("2026-12-23T06:00:00.000Z");
  const second = taskFixture(dir, { itemMinutes: 1 });
  second.runLog.append("run.resumed", {
    role: "supervisor",
    detail: { endAt: late().toISOString() },
  });

  assert.ok(spent >= 2 && spent < 2.1);
  assert.equal(activeMinutes(second.runLog.entries(), "todo-1"), spent);

  // With a budget of 1 minute the resumed item is given up before `code`, its next step.
  const result = await runTask(second.options);

  assert.equal(result.resumed, true);
  assert.deepEqual(second.world.started(), ["plan", "give_up"]);
  assert.deepEqual(second.world.startsOf("give_up"), [{ ...OUT_OF_TIME, pr: null }]);
  assert.equal(result.entry?.reason, "time budget exceeded");
});

test("with the default budget the same resumed item goes on to the merge", async (t) => {
  const dir = tempDir(t);
  const drain = new AbortController();
  const first = taskFixture(dir, { hook: () => drain.abort() });
  await runTask({ ...first.options, drain: drain.signal });
  logWorked(first.runLog, 2);

  const second = taskFixture(dir);
  const result = await runTask(second.options);

  assert.equal(result.entry?.outcome, "merged");
  assert.deepEqual(second.world.startsOf("give_up"), []);
});

const CONFLICT: RebaseResult = { status: "conflict", files: ["src/list.ts", "test/list.test.ts"] };

test("a branch on top of origin/main goes to the merge as before, with no push of its own", async (t) => {
  const { world, ledger, options } = taskFixture(tempDir(t), { script: { rebase: [] } });

  await runTask(options);

  // The rebase runs in the item's worktree before open_pr and before merge, and changes nothing.
  assert.deepEqual(world.started(), [
    "plan",
    "code",
    "verify",
    "rebase",
    "open_pr",
    "gate",
    "rebase",
    "merge",
  ]);
  assert.deepEqual(
    world.startsOf("rebase").map((call) => call.worktree),
    ["/worktrees/todo-1", "/worktrees/todo-1"],
  );
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  assert.equal(ledger.get("todo-1")?.reviseRounds, 0);
  assert.equal(world.state().merges, 1);
});

test("a conflict with origin/main before open_pr goes to the coder and opens no pull request", async (t) => {
  const { world, ledger, options } = taskFixture(tempDir(t), { script: { rebase: [CONFLICT] } });

  await runTask(options);

  // No pull request in the round of the conflict: the next round opens the first one.
  assert.deepEqual(world.started().slice(0, 7), [
    "plan",
    "code",
    "verify",
    "rebase",
    "code",
    "verify",
    "rebase",
  ]);
  assert.deepEqual(world.started().slice(7), ["open_pr", "gate", "rebase", "merge"]);
  const prompt = String(world.startsOf("code")[1]?.prompt);
  assert.match(prompt, /^Revise round 1 /);
  assert.match(prompt, /Your branch conflicts with the latest `origin\/main`/);
  assert.ok(
    prompt.includes(
      "Rebasing onto origin/main stops on conflicts in these files:\n- src/list.ts\n- test/list.test.ts\n\nFix this",
    ),
    prompt,
  );
  assert.equal(world.state().opened, 1);
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  assert.equal(ledger.get("todo-1")?.reviseRounds, 1);
});

test("a conflict with origin/main before merge goes to the coder and merges nothing", async (t) => {
  const { world, ledger, options } = taskFixture(tempDir(t), {
    script: { rebase: [UP_TO_DATE, CONFLICT] },
  });

  await runTask(options);

  assert.deepEqual(world.started().slice(3), [
    ...["rebase", "open_pr", "gate", "rebase"],
    ...["code", "verify", "rebase", "open_pr", "gate", "rebase", "merge"],
  ]);
  assert.match(
    String(world.startsOf("code")[1]?.prompt),
    /- src\/list\.ts\n- test\/list\.test\.ts/,
  );
  // The merge was asked for once, after the round that resolved the conflict, on the same PR.
  assert.equal(world.startsOf("merge").length, 1);
  assert.equal(world.state().opened, 1);
  assert.equal(world.state().merges, 1);
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  assert.equal(ledger.get("todo-1")?.reviseRounds, 1);
});

test("a branch the rebase moved before merge is pushed and waits for the gate again", async (t) => {
  const { world, ledger, runLog, options } = taskFixture(tempDir(t), {
    script: { rebase: [UP_TO_DATE, REBASED] },
  });

  await runTask(options);

  assert.deepEqual(world.started().slice(3), [
    "rebase",
    "open_pr",
    "gate",
    "rebase",
    "push",
    "gate",
    "merge",
  ]);
  // Pushed over the commit the gate had analysed, and over no other.
  assert.deepEqual(world.startsOf("push"), [
    { step: "push", phase: "start", branch: "night/todo-1", lease: HEAD },
  ]);
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  assert.equal(ledger.get("todo-1")?.reviseRounds, 0);
  const gates = runLog.entries().filter((entry) => entry.event.startsWith("gate."));
  assert.deepEqual(
    gates.map((entry) => entry.event),
    ["gate.passed", "gate.passed"],
  );
});

test("a rebased branch the gate then refuses is revised, not merged", async (t) => {
  const { world, ledger, options } = taskFixture(tempDir(t), {
    script: { rebase: [UP_TO_DATE, REBASED], gate: [true, false] },
  });

  await runTask(options);

  assert.deepEqual(world.started().slice(6, 11), ["rebase", "push", "gate", "code", "verify"]);
  assert.match(String(world.startsOf("code")[1]?.prompt), /quality gate. Findings:\nfinding 2/);
  assert.equal(world.startsOf("merge").length, 1);
  assert.equal(ledger.get("todo-1")?.outcome, "merged");
  assert.equal(ledger.get("todo-1")?.reviseRounds, 1);
});

test("a conflict at the revise limit leaves the item for a human, its pull request closed", async (t) => {
  const { world, ledger, options } = taskFixture(tempDir(t), {
    // One pull request and a red gate, then a branch that conflicts in every round after it.
    script: { gate: [false], rebase: [UP_TO_DATE, CONFLICT, CONFLICT, CONFLICT] },
  });

  await runTask(options);

  assert.equal(world.startsOf("code").length, 4);
  assert.equal(world.startsOf("open_pr").length, 1);
  assert.equal(world.startsOf("merge").length, 0);
  const reason = "Not green after 3 revise rounds: the branch conflicted with origin/main";
  // The pull request of the first round is closed, though the last rounds never reached it.
  assert.deepEqual(world.startsOf("give_up"), [{ step: "give_up", phase: "start", pr: 1, reason }]);
  assert.deepEqual(world.state().prs["night/todo-1"], { number: 1, open: false, merged: false });
  const entry = ledger.get("todo-1");
  assert.equal(entry?.outcome, "needs-human");
  assert.equal(entry?.reason, reason);
  assert.equal(entry?.pr, "https://github.example/pull/1");
  assert.equal(entry?.reviseRounds, 3);
  assert.match(String(entry?.lastError), /^Rebasing onto origin\/main stops on conflicts/);
});

for (const [step, rebase] of [
  ["open_pr", ["fetch-failed"]],
  ["merge", [UP_TO_DATE, "fetch-failed"]],
] as const) {
  test(`a fetch of main that fails before ${step} fails the step and counts no revise round`, async (t) => {
    const { world, ledger, options } = taskFixture(tempDir(t), { script: { rebase } });

    await runTask(options);

    assert.equal(world.started().at(-1), "rebase");
    assert.equal(world.startsOf("code").length, 1);
    assert.equal(world.startsOf(step).length, 0);
    assert.deepEqual(world.startsOf("give_up"), []);
    const entry = ledger.get("todo-1");
    assert.equal(entry?.outcome, "failed");
    assert.equal(entry?.reason, `The ${step} step failed`);
    assert.match(String(entry?.lastError), /git fetch of origin\/main failed/);
    assert.equal(entry?.reviseRounds, undefined);
  });
}

test("every step has a role for the run log", () => {
  assert.deepEqual(Object.keys(STEP_ROLES), [...TASK_STEPS]);
});

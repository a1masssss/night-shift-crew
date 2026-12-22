import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readRunLog } from "../src/runlog.ts";
import { runTask } from "../src/workflow.ts";
import { type FakeWorld, taskFixture, type WorldScript } from "./fakes.ts";
import { tempDir } from "./helpers.ts";

const CHILD = fileURLToPath(new URL("./fixtures/kill-resume-child.ts", import.meta.url));

interface ChildExit {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the workflow in a process of its own, which kills itself at `killAt` (`step:occurrence`). */
function runChild(dir: string, killAt: string, script: WorldScript): Promise<ChildExit> {
  const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;
  const child = spawn(process.execPath, [CHILD, dir, killAt, JSON.stringify(script)], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

function counts(world: FakeWorld, phase: "start" | "done"): Record<string, number> {
  const byStep: Record<string, number> = {};
  for (const call of world.calls().filter((entry) => entry.phase === phase)) {
    byStep[call.step] = (byStep[call.step] ?? 0) + 1;
  }
  return byStep;
}

interface KillCase {
  readonly killAt: string;
  readonly script?: WorldScript;
  readonly outcome?: string;
  /** False when the kill leaves nothing to resume: no checkpoint yet, or the item already recorded. */
  readonly resumed?: boolean;
}

const CASES: readonly KillCase[] = [
  { killAt: "plan:1", resumed: false },
  { killAt: "code:1" },
  { killAt: "verify:1" },
  { killAt: "open_pr:1" },
  { killAt: "gate:1" },
  { killAt: "merge:1" },
  { killAt: "record:1", resumed: false },
  { killAt: "code:2", script: { gate: [false] } },
  { killAt: "verify:2", script: { verify: [false] } },
  { killAt: "give_up:1", script: { gate: [false, false, false, false] }, outcome: "needs-human" },
];

async function killAndRestart(t: TestContext, { killAt, script = {}, ...expected }: KillCase) {
  // The same item in a process that is never killed: what must have happened exactly once.
  const baseline = taskFixture(tempDir(t), { script });
  await runTask(baseline.options);
  const [step = ""] = killAt.split(":");
  const dir = tempDir(t);

  const killed = await runChild(dir, killAt, script);

  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  const afterKill = taskFixture(dir);
  assert.equal(afterKill.ledger.entries().length, step === "record" ? 1 : 0);
  assert.equal(afterKill.checkpoints.items().length, step === "plan" ? 0 : 1);

  const restarted = await runChild(dir, "none", script);

  assert.equal(restarted.status, 0, restarted.stderr);
  const result = JSON.parse(restarted.stdout);
  assert.equal(result.status, "finished");
  assert.equal(result.resumed, expected.resumed ?? true);
  assert.equal(result.entry.outcome, expected.outcome ?? "merged");

  const { world, ledger, checkpoints } = taskFixture(dir);
  // The ledger has exactly one entry for the item, the one a run without a kill writes.
  assert.deepEqual(ledger.entries(), baseline.ledger.entries());
  // No finished step ran again: only the step that was in flight started twice.
  const starts = counts(baseline.world, "start");
  if (step !== "record") starts[step] = (starts[step] ?? 0) + 1;
  assert.deepEqual(counts(world, "start"), starts);
  assert.deepEqual(counts(world, "done"), counts(baseline.world, "done"));
  // Every outside effect happened once: one pull request, one merge, one worktree.
  assert.deepEqual(world.state(), baseline.world.state());
  assert.deepEqual(checkpoints.items(), []);
}

// Each case is two processes, so the cases run side by side.
describe("kill -9 in the middle of a step, then a restart", { concurrency: true }, () => {
  for (const killCase of CASES) {
    test(`during ${killCase.killAt}: the item finishes once`, (t) => killAndRestart(t, killCase));
  }
});

test("the step that repeats after a kill asks Tirion for the same run", async (t) => {
  const dir = tempDir(t);
  const script = { gate: [false] };

  assert.equal((await runChild(dir, "code:2", script)).signal, "SIGKILL");
  assert.equal((await runChild(dir, "none", script)).status, 0);

  const code = taskFixture(dir).world.startsOf("code");
  assert.deepEqual(
    code.map((call) => [call.label, call.resume]),
    [
      ["round-0", null],
      ["round-1", "sess_todo-1"],
      ["round-1", "sess_todo-1"],
    ],
  );
  assert.equal(code[1]?.prompt, code[2]?.prompt);
  const started = readRunLog(join(dir, "runs", "night-test.jsonl"))
    .filter((entry) => entry.event === "item.started")
    .map((entry) => entry.detail?.resumed);
  assert.deepEqual(started, [false, true]);
});

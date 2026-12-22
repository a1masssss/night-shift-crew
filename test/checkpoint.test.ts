import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  type AgentWorkflowCheckpoint,
  AgentWorkflowRunner,
  type AgentWorkflowStreamEvent,
  type AgentWorkflowStreamEventHandler,
  defineWorkflow,
  OmegaRuntime,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import { CheckpointStore } from "../src/checkpoint.ts";
import { fakeClock, tempDir } from "./helpers.ts";

function checkpoint(overrides: Partial<AgentWorkflowCheckpoint> = {}): AgentWorkflowCheckpoint {
  return {
    id: "workflow_checkpoint_1",
    phase: "after_superstep",
    superstep: 0,
    createdAt: "2026-12-22T20:00:00.000Z",
    completedNodeIds: ["plan"],
    scheduledNodeIds: ["plan"],
    matchedEdgeIds: ["plan-code"],
    nextNodeIds: ["code"],
    state: { nodes: { plan: { brief: "do it" } } },
    ...overrides,
  };
}

function event(overrides: Partial<AgentWorkflowStreamEvent> = {}): AgentWorkflowStreamEvent {
  return {
    kind: "workflow.checkpointed",
    timestamp: "2026-12-22T20:00:00.000Z",
    workflowId: "task",
    workflowRunId: "workflow_run_1",
    traceId: "trace_1",
    checkpoint: checkpoint(),
    ...overrides,
  };
}

test("the saver writes each workflow.checkpointed event to <item-id>.json", async (t) => {
  const store = new CheckpointStore({ dir: join(tempDir(t), "checkpoints"), now: fakeClock() });

  await store.saver("todo-1", { id: "todo-1" })(event());

  assert.equal(store.pathFor("todo-1"), join(store.dir, "todo-1.json"));
  assert.deepEqual(store.load("todo-1"), {
    item: "todo-1",
    workflowId: "task",
    workflowRunId: "workflow_run_1",
    input: { id: "todo-1" },
    checkpoint: checkpoint(),
    savedAt: "2026-12-22T20:00:00.000Z",
  });
});

test("a later checkpoint replaces the earlier one and leaves no .tmp behind", async (t) => {
  const store = new CheckpointStore({ dir: tempDir(t), now: fakeClock() });
  const save = store.saver("todo-1", null);

  await save(event());
  await save(event({ checkpoint: checkpoint({ id: "workflow_checkpoint_2", superstep: 1 }) }));

  assert.equal(store.load("todo-1")?.checkpoint.id, "workflow_checkpoint_2");
  assert.deepEqual(readdirSync(store.dir), ["todo-1.json"]);
});

test("the saver ignores every event that is not this run's checkpoint", async (t) => {
  const store = new CheckpointStore({ dir: tempDir(t) });
  const save = store.saver("todo-1", null);

  await save(event({ kind: "workflow.step.finished" }));
  await save(event({ kind: "workflow.subgraph.checkpointed", path: ["child"] }));
  const { checkpoint: _absent, ...withoutCheckpoint } = event();
  await save(withoutCheckpoint);

  assert.equal(store.load("todo-1"), undefined);
  assert.deepEqual(store.items(), []);
});

test("a kill between the .tmp write and the rename keeps the previous checkpoint", async (t) => {
  const store = new CheckpointStore({ dir: tempDir(t), now: fakeClock() });
  await store.saver("todo-1", null)(event());
  // What a kill in the middle of the next save leaves on disk.
  writeFileSync(`${store.pathFor("todo-1")}.tmp`, '{"item":"todo-1","checkpo');

  assert.equal(store.load("todo-1")?.checkpoint.id, "workflow_checkpoint_1");
  assert.deepEqual(store.items(), ["todo-1"]);

  await store.saver("todo-1", null)(event({ checkpoint: checkpoint({ id: "next" }) }));

  assert.equal(store.load("todo-1")?.checkpoint.id, "next");
  assert.deepEqual(readdirSync(store.dir), ["todo-1.json"]);
});

test("lists the items that have a checkpoint and forgets a removed one", async (t) => {
  const store = new CheckpointStore({ dir: tempDir(t) });
  await store.saver("todo-2", null)(event());
  await store.saver("todo-1", null)(event());
  writeFileSync(`${store.pathFor("todo-3")}.tmp`, "{}");

  assert.deepEqual(store.items(), ["todo-1", "todo-2"]);

  store.remove("todo-1");
  store.remove("todo-3");
  store.remove("never-saved");

  assert.deepEqual(store.items(), ["todo-2"]);
  assert.equal(store.load("todo-1"), undefined);
  assert.deepEqual(readdirSync(store.dir), ["todo-2.json"]);
});

test("has no items before the directory exists", (t) => {
  const store = new CheckpointStore({ dir: join(tempDir(t), "not-yet") });

  assert.deepEqual(store.items(), []);
  assert.equal(store.load("todo-1"), undefined);
  assert.equal(existsSync(store.dir), false);
});

test("an item id cannot name a file outside the directory", async (t) => {
  const dir = join(tempDir(t), "checkpoints");
  const store = new CheckpointStore({ dir });
  const item = "../github/issue#12:fix";

  await store.saver(item, null)(event());

  assert.deepEqual(readdirSync(dir), ["..%2Fgithub%2Fissue%2312%3Afix.json"]);
  assert.deepEqual(store.items(), [item]);
  assert.equal(store.load(item)?.item, item);
  assert.throws(() => store.pathFor(""), /needs an item id/);
});

test("refuses a checkpoint file it cannot trust", (t) => {
  const store = new CheckpointStore({ dir: tempDir(t) });

  writeFileSync(store.pathFor("torn"), '{"item":"torn"');
  writeFileSync(store.pathFor("other"), '{"item":"other","checkpoint":{}}');

  assert.throws(() => store.load("torn"), /is not valid JSON/);
  assert.throws(() => store.load("other"), /is not a checkpoint/);
});

test("does not hide a file system error", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "file");
  writeFileSync(file, "");
  const store = new CheckpointStore({ dir: file });

  assert.throws(() => store.items(), { code: "ENOTDIR" });
  assert.throws(() => store.load("todo-1"), { code: "ENOTDIR" });
});

/**
 * The contract with Omega 1.9.0 itself, with no model: a two-step workflow dies in its second
 * step, and a new runner resumes it from the file the saver wrote.
 */
test("a real Omega run resumes from the saved file without repeating a finished step", async (t) => {
  const store = new CheckpointStore({ dir: tempDir(t) });
  const calls: string[] = [];
  let alive = true;
  const step = (name: string, dies: boolean) =>
    tool({
      name,
      description: `Test step ${name}.`,
      inputSchema: { type: "object", additionalProperties: true },
      execute: () => {
        calls.push(name);
        if (dies && alive) {
          alive = false;
          throw new Error("process killed");
        }
        return { done: name };
      },
    });
  const { workflow, tools } = defineWorkflow({
    name: "checkpoint-contract",
    steps: [
      toolStep("first", step("first_step", false)),
      toolStep("second", step("second_step", true)),
    ],
  });
  const runner = (onEvent: AgentWorkflowStreamEventHandler) => {
    const runtime = new OmegaRuntime();
    for (const definition of tools) runtime.tools.register(definition);
    return new AgentWorkflowRunner({ runtime, journal: false, maxSupersteps: 8, onEvent });
  };
  const input = { id: "todo-1" };
  const save = store.saver("todo-1", input);

  // A killed process writes nothing after it dies, so nothing is saved once the step has died.
  const crashed = await runner((e) => (alive ? save(e) : undefined)).run(workflow, { input });

  assert.equal(crashed.status, "failed");
  const saved = store.load("todo-1");
  assert.ok(saved);
  assert.equal(saved.workflowId, workflow.id);
  assert.deepEqual(saved.checkpoint.nextNodeIds, ["second"]);
  assert.deepEqual(JSON.parse(readFileSync(store.pathFor("todo-1"), "utf8")), saved);

  const resumed = await runner(save).resume(
    workflow,
    { input: saved.input },
    { checkpoint: saved.checkpoint },
  );

  assert.equal(resumed.status, "succeeded");
  assert.deepEqual(resumed.output, { done: "second_step" });
  assert.deepEqual(calls, ["first_step", "second_step", "second_step"]);
  assert.equal(store.load("todo-1")?.checkpoint.phase, "finished");
});

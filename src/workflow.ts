import {
  AgentWorkflowRunner,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStepResult,
  type AgentWorkflowStreamEvent,
  type AgentWorkflowStreamEventHandler,
  agentStep,
  defineWorkflow,
  type JsonObject,
  type MemoryStore,
  type ModelProvider,
  type OmegaAgent,
  OmegaRuntime,
  type OmegaWorkflow,
  type ToolDefinition,
  tool,
  toolStep,
  WorkflowGraphChangedError,
  workflowEdge,
  workflowLoopEdge,
} from "@future-agi/omega-core";
import { type BriefDetail, recordBrief } from "./brief-store.ts";
import type { CheckpointStore, StoredCheckpoint } from "./checkpoint.ts";
import { type BacklogItem, itemToJson } from "./item.ts";
import { isRecord } from "./jsonl.ts";
import type { LedgerEntry } from "./ledger.ts";
import { PLANNER_INPUT_TEMPLATE, plannerInput } from "./roles/planner.ts";
import type { Role } from "./runlog.ts";
import { similarItemsSection } from "./similar-items.ts";
import {
  codeStep,
  gateStep,
  leaveOutOfTime,
  mergeStep,
  openPrStep,
  overBudget,
  recordStep,
  reviseStep,
  type TaskDeps,
  verifyStep,
} from "./steps.ts";

export const TASK_WORKFLOW_ID = "nightshift-task";

/** The steps of the task workflow, in the order of a run with no revision. */
export const TASK_STEPS = [
  "plan",
  "code",
  "verify",
  "open_pr",
  "gate",
  "merge",
  "revise",
  "record",
] as const;

export type TaskStep = (typeof TASK_STEPS)[number];

/** The role that does each step, for the run log. */
export const STEP_ROLES: Record<TaskStep, Role> = {
  plan: "planner",
  code: "coder",
  verify: "gatekeeper",
  open_pr: "gatekeeper",
  gate: "gatekeeper",
  merge: "gatekeeper",
  revise: "gatekeeper",
  record: "supervisor",
};

type StepBody = (deps: TaskDeps, input: JsonObject) => Promise<JsonObject>;

function stepTool(deps: TaskDeps, step: TaskStep, body: StepBody): ToolDefinition {
  return tool({
    name: `nightshift_${step}`,
    description: `The ${step} step of the Night Shift task workflow.`,
    inputSchema: { type: "object", additionalProperties: true },
    execute: (input: JsonObject) => body(deps, input),
  }) as ToolDefinition;
}

// What each step reads from the run's state. A step that has not run yet reads as null.
const ITEM = "{{input}}";
const BRIEF = "{{nodes.plan.content}}";
const CODE = "{{nodes.code.content}}";
const VERIFY = "{{nodes.verify.content}}";
const PR = "{{nodes.open_pr.content}}";
const GATE = "{{nodes.gate.content}}";
const MERGE = "{{nodes.merge.content}}";
const REVISE = "{{nodes.revise.content}}";

const exhausted = { path: "output.content.exhausted", equals: true };

function isTrue(field: string) {
  return { condition: { path: `output.content.${field}`, equals: true } };
}

/**
 * The workflow of one backlog item: plan, code, verify, open_pr, gate, then merge or revise, and
 * record. Omega allows one loop through a step, so every failure (a failed Tirion run, failed
 * local checks, a branch that conflicts with `origin/main` before `open_pr` or before `merge`, a
 * red gate) goes through `revise`, which counts the round and sends the item back to `code` with
 * the failure, or gives up after the limit. Each trip is one revise round.
 */
export function defineTaskWorkflow(deps: TaskDeps, planner: OmegaAgent): OmegaWorkflow {
  const step = (id: TaskStep, body: StepBody, args: JsonObject) =>
    toolStep(id, stepTool(deps, id, body), { arguments: { item: ITEM, ...args } });
  return defineWorkflow({
    id: TASK_WORKFLOW_ID,
    name: "Night Shift task",
    description: "Takes one backlog item to a merged pull request, or records why not.",
    steps: [
      agentStep("plan", planner, { input: PLANNER_INPUT_TEMPLATE }),
      step("code", codeStep, { brief: BRIEF, previous: CODE, feedback: REVISE }),
      step("verify", verifyStep, { code: CODE }),
      step("open_pr", openPrStep, { code: CODE, brief: BRIEF, previous: PR }),
      step("gate", gateStep, { code: CODE, pr: PR }),
      step("merge", mergeStep, { code: CODE, pr: PR }),
      step("revise", reviseStep, {
        code: CODE,
        verify: VERIFY,
        gate: GATE,
        pr: PR,
        merge: MERGE,
        previous: REVISE,
      }),
      step("record", recordStep, { code: CODE, pr: PR, gate: GATE, merge: MERGE, revise: REVISE }),
    ],
    edges: [
      workflowEdge("plan", "code"),
      workflowEdge("code", "verify", isTrue("ok")),
      workflowEdge("code", "revise", { kind: "fallback" }),
      workflowEdge("verify", "open_pr", isTrue("passed")),
      workflowEdge("verify", "revise", { kind: "fallback" }),
      workflowEdge("open_pr", "gate", isTrue("opened")),
      workflowEdge("open_pr", "revise", { kind: "fallback" }),
      workflowEdge("gate", "merge", isTrue("green")),
      workflowEdge("gate", "revise", { kind: "fallback" }),
      workflowLoopEdge("revise", "code", { until: exhausted, maxPasses: deps.reviseRounds + 1 }),
      workflowEdge("revise", "record", { condition: exhausted }),
      workflowEdge("merge", "revise", isTrue("revise")),
      workflowEdge("merge", "record", { kind: "fallback" }),
    ],
    entryNodeIds: ["plan"],
    outputNodeId: "record",
  });
}

export interface TaskRunOptions {
  readonly item: BacklogItem;
  readonly deps: TaskDeps;
  /** The Planner agent (`plannerAgent`). */
  readonly planner: OmegaAgent;
  /** The model providers the Planner's model is served by; tests pass a fake. */
  readonly providers?: readonly ModelProvider[];
  /**
   * The store the Planner recalls the lessons of earlier nights from (`CrewMemory.store`).
   * @default the Planner recalls nothing
   */
  readonly memory?: MemoryStore;
  readonly checkpoints: CheckpointStore;
  /** Superstep budget of the run, across its resumes; Omega's default of 64 is not relied on. */
  readonly maxSupersteps: number;
  /**
   * Stops the run cleanly once it fires: the step in flight finishes, its checkpoint is saved
   * and the run returns `interrupted`.
   */
  readonly drain?: AbortSignal;
}

export interface TaskRunResult {
  /** `finished`: the item is in the ledger. `interrupted`: drained, to be resumed later. */
  readonly status: "finished" | "interrupted";
  /** True when the run continued from a saved checkpoint. */
  readonly resumed: boolean;
  readonly entry?: LedgerEntry;
}

function isTaskStep(id: string | undefined): id is TaskStep {
  return TASK_STEPS.includes(id as TaskStep);
}

/**
 * How long a step ran, from the start and the end Omega recorded for it. It is written with the
 * step's `step.finished`, where the item's time budget reads it (`activeMinutes`); left out when
 * the event has no step or its times cannot be read.
 */
export function stepDuration(step: AgentWorkflowStepResult | undefined): { durationMs?: number } {
  if (!step) return {};
  const durationMs = Date.parse(step.endedAt) - Date.parse(step.startedAt);
  return Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {};
}

/** The text the Planner answered a finished `plan` step with; undefined for any other step. */
function plannedBrief(step: AgentWorkflowStepResult | undefined): string | undefined {
  if (step?.nodeId !== "plan" || !isRecord(step.output)) return undefined;
  const { content } = step.output;
  return typeof content === "string" ? content : undefined;
}

/**
 * Keeps the brief of a finished `plan` step with the item's evidence and returns what its
 * `step.finished` says of it; nothing for another step, or a `plan` that ended without a brief.
 * The Planner writes one brief per item, before the first round, so the round is 0.
 */
function briefOf(
  deps: TaskDeps,
  item: string,
  step: AgentWorkflowStepResult | undefined,
): BriefDetail | undefined {
  const text = plannedBrief(step);
  return text === undefined ? undefined : recordBrief(deps.evidenceDir, { item, round: 0, text });
}

/**
 * What a finished `verify` step says of the local checks on its `step.finished`: whether they
 * passed and, when the worktree was clean, the commit they ran on. Nothing for another step, or a
 * `verify` that ended without a result.
 */
export function verifiedOf(step: AgentWorkflowStepResult | undefined): JsonObject {
  if (step?.nodeId !== "verify" || !isRecord(step.output)) return {};
  const { content } = step.output;
  if (!isRecord(content) || typeof content.passed !== "boolean") return {};
  return {
    passed: content.passed,
    ...(typeof content.sha === "string" ? { sha: content.sha } : {}),
  };
}

/**
 * Writes the workflow's step events to the run log as `step.started` and `step.finished`. On the
 * way the brief of the `plan` step is kept as a file, and its start goes on the line; the line of
 * the `verify` step says what the local checks found, and on which commit.
 */
function stepLogger(item: string, deps: TaskDeps): AgentWorkflowStreamEventHandler {
  return (event: AgentWorkflowStreamEvent) => {
    const step = event.nodeId;
    if (!deps.log || !isTaskStep(step)) return;
    const fields = { item, role: STEP_ROLES[step] };
    if (event.kind === "workflow.step.started") {
      deps.log("step.started", { ...fields, detail: { step } });
    } else if (event.kind === "workflow.step.finished" || event.kind === "workflow.step.failed") {
      const status = event.step?.status ?? "failed";
      const brief = briefOf(deps, item, event.step);
      const detail = {
        step,
        status,
        ...stepDuration(event.step),
        ...brief,
        ...verifiedOf(event.step),
      };
      deps.log("step.finished", { ...fields, detail });
    }
  };
}

interface Session {
  readonly options: TaskRunOptions;
  readonly workflow: OmegaWorkflow;
  readonly runner: AgentWorkflowRunner;
  readonly input: JsonObject;
}

function openSession(options: TaskRunOptions, input: JsonObject): Session {
  const { item, deps } = options;
  const workflow = defineTaskWorkflow(deps, options.planner);
  const runtime = new OmegaRuntime(options.memory ? { memory: options.memory } : {});
  for (const provider of options.providers ?? []) runtime.providers.register(provider);
  for (const definition of workflow.tools) runtime.tools.register(definition);
  const save = options.checkpoints.saver(item.id, input);
  const log = stepLogger(item.id, deps);
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [options.planner.spec],
    // No tool journal: a step that was in flight when the process died runs again on resume,
    // and every step is safe to repeat.
    journal: false,
    maxSupersteps: options.maxSupersteps,
    onEvent: async (event) => {
      await save(event);
      await log(event);
    },
  });
  return { options, workflow, runner, input };
}

function start(session: Session): Promise<AgentWorkflowRunOutput> {
  const { drain } = session.options;
  return session.runner.run(session.workflow.workflow, {
    input: session.input,
    ...(drain ? { drain } : {}),
  });
}

/** Continues from the saved checkpoint. A checkpoint of an older graph cannot be continued. */
async function resume(session: Session, saved: StoredCheckpoint): Promise<AgentWorkflowRunOutput> {
  const { drain } = session.options;
  try {
    return await session.runner.resume(
      session.workflow.workflow,
      { input: session.input, ...(drain ? { drain } : {}) },
      { checkpoint: saved.checkpoint },
    );
  } catch (error) {
    if (!(error instanceof WorkflowGraphChangedError)) throw error;
    // The workflow changed since the checkpoint was written. Every step is safe to repeat, so
    // the item starts again from the top.
    return start(session);
  }
}

/** The ledger entry of a run that ended without one: a step threw, or the run hit a limit. */
function recordFailure(options: TaskRunOptions, output: AgentWorkflowRunOutput): LedgerEntry {
  const failed = output.steps.findLast((step) => step.status === "failed");
  const reason = failed
    ? `The ${failed.nodeId} step failed`
    : (output.stopReason?.message ?? `The workflow run ended ${output.status}`);
  return options.deps.ledger.record({
    item: options.item.id,
    outcome: "failed",
    source: options.item.source,
    title: options.item.title,
    reason,
    ...(failed?.error ? { lastError: failed.error } : {}),
  });
}

/**
 * Removes the worktree and the local branch of an item that is in the ledger, and of that item
 * alone. Every ledger outcome is final, so there is none to keep them for. Housekeeping only: an
 * item ends the same way whether they could be removed or not.
 */
async function release(options: TaskRunOptions): Promise<void> {
  const { item, deps } = options;
  try {
    await deps.workspace.release(item);
  } catch (error) {
    // Left on disk: the next night's worktree of another item does not depend on it.
    deps.log?.("worktree.cleanup.failed", {
      item: item.id,
      role: "supervisor",
      detail: { error: String(error) },
    });
  }
}

async function finish(
  options: TaskRunOptions,
  resumed: boolean,
  entry: LedgerEntry,
): Promise<TaskRunResult> {
  // The ledger first: an item with an entry and a leftover checkpoint is finished all the same.
  options.checkpoints.remove(options.item.id);
  await release(options);
  options.deps.log?.("item.finished", {
    item: options.item.id,
    role: "supervisor",
    detail: { outcome: entry.outcome, ...(entry.pr ? { pr: entry.pr } : {}) },
  });
  return { status: "finished", resumed, entry };
}

/**
 * Runs the workflow of one item, or resumes it from its checkpoint when it has one. Every
 * checkpoint is saved as it is made, so the process can die at any moment: the next call picks
 * the item up at the step that was in flight. An item in the ledger is never run again.
 */
export async function runTask(options: TaskRunOptions): Promise<TaskRunResult> {
  const { item, deps, checkpoints } = options;
  const done = deps.ledger.get(item.id);
  if (done) {
    checkpoints.remove(item.id);
    // A process killed after the ledger entry may have left the worktree and the branch behind.
    await release(options);
    return { status: "finished", resumed: false, entry: done };
  }
  const saved = checkpoints.load(item.id);
  // A finished checkpoint without a ledger entry has nothing left to resume.
  const resumable = saved && saved.checkpoint.phase !== "finished" ? saved : undefined;
  const resumed = resumable !== undefined;
  deps.log?.("item.started", {
    item: item.id,
    role: "supervisor",
    detail: { source: item.source, title: item.title, resumed },
  });
  // The item, and for the Planner the merged items of the ledger with a title like its own.
  const input = plannerInput(itemToJson(item), similarItemsSection(item, deps.ledger.entries()));
  // Before `plan`, the first step of an item that has no checkpoint. A resumed item goes on at
  // `code`, `gate` or `revise`, which ask for themselves.
  if (!resumable && overBudget(deps, item.id)) {
    return finish(options, false, await leaveOutOfTime(deps, input));
  }
  const session = openSession(options, input);
  const output = await (resumable ? resume(session, resumable) : start(session));
  if (output.status === "waiting") return { status: "interrupted", resumed };
  return finish(options, resumed, deps.ledger.get(item.id) ?? recordFailure(options, output));
}

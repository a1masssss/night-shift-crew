import type { JsonObject } from "@future-agi/omega-core";
import { type BacklogItem, itemFromJson } from "./item.ts";
import { isRecord } from "./jsonl.ts";
import type { Ledger, LedgerOutcome, LedgerRecord } from "./ledger.ts";
import type { RunEvent, RunLogFields } from "./runlog.ts";
import type { Coder } from "./tirion.ts";
import type { Workspace } from "./worktree.ts";

export interface PullRequestRef {
  readonly number: number;
  readonly url: string;
}

export interface OpenedPullRequest extends PullRequestRef {
  /** False when an existing pull request of the branch was reused. */
  readonly created: boolean;
}

export interface GateResult {
  /** True when the SonarQube quality gate and the GitHub checks passed. */
  readonly green: boolean;
  /** One line for the ledger and the report. */
  readonly summary: string;
  /** What must be fixed, written for the Coder. Empty when green. */
  readonly findings: string;
}

export interface MergeResult {
  readonly merged: boolean;
  /** Why the pull request was not merged. */
  readonly reason?: string;
}

/** What the workflow needs from the Gatekeeper; every call is safe to repeat. */
export interface Gatekeeper {
  /** Pushes the branch and opens its pull request, or returns the one that exists. */
  openPr(request: {
    readonly item: BacklogItem;
    readonly branch: string;
    readonly worktree: string;
    readonly brief: string;
  }): Promise<OpenedPullRequest>;
  /** Waits for the quality gate and the checks of the pull request, up to its timeout. */
  gate(request: { readonly item: BacklogItem; readonly pr: PullRequestRef }): Promise<GateResult>;
  /** Merges the pull request unless it is merged already. */
  merge(request: { readonly item: BacklogItem; readonly pr: PullRequestRef }): Promise<MergeResult>;
  /** Closes the pull request, when there is one, and labels the item `needs-human`. */
  giveUp(request: {
    readonly item: BacklogItem;
    readonly pr?: PullRequestRef;
    readonly reason: string;
  }): Promise<void>;
}

/** Writes one run log event. */
export type StepLog = (event: RunEvent, fields: RunLogFields) => void;

/** Everything the workflow steps act through. */
export interface TaskDeps {
  readonly coder: Coder;
  readonly workspace: Workspace;
  readonly gatekeeper: Gatekeeper;
  readonly ledger: Ledger;
  /** Revise rounds before an item is left for a human. */
  readonly reviseRounds: number;
  /** Keeps what an item taught the crew, for the briefs of later nights (`CrewMemory.learn`). */
  readonly remember?: (learned: Learned) => Promise<void>;
  readonly log?: StepLog;
}

/** Why an item went back to the Coder. */
export type ReviseCause = "tirion" | "check" | "gate";

/** What an item that needed a revision taught the crew, for its memory. */
export interface Learned {
  readonly item: BacklogItem;
  readonly outcome: LedgerOutcome;
  /** Revise rounds used. */
  readonly rounds: number;
  /** What sent the item back to the Coder last. */
  readonly cause: ReviseCause;
  /** What that step reported. */
  readonly feedback: string;
  /** The Coder's own words on its last run. */
  readonly summary: string;
}

const TEXT_CHARS = 4000;

/** The end of a text: what a log or a tool output says last is what matters. */
function clip(text: string): string {
  return text.length > TEXT_CHARS ? `…${text.slice(-TEXT_CHARS)}` : text;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function count(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function pullRequest(value: unknown): PullRequestRef | undefined {
  const pr = record(value);
  if (typeof pr?.number !== "number" || typeof pr.url !== "string") return undefined;
  return { number: pr.number, url: pr.url };
}

function requirePullRequest(value: unknown, step: string): PullRequestRef {
  const pr = pullRequest(value);
  if (!pr) throw new Error(`The ${step} step needs the pull request of the open_pr step`);
  return pr;
}

const REVISE_INTRO: Record<ReviseCause, string> = {
  tirion: "Your previous run on this item ended with an error:",
  check: "`npm run check` fails on your branch. The end of its output:",
  gate: "The pull request did not pass the quality gate. Findings:",
};

const CODER_RULES = [
  "Rules:",
  "- You work unattended. Nobody can answer questions: decide and carry on.",
  // What ended the first Tirion runs of the crew: `node -e` in one, `npm ci` in the next.
  "- Nobody can approve a command either: one that needs approval is refused and ends your run as failed. Do not run inline code (`node -e`, `python -c`, `bash -c`, `eval`, command substitution, a download piped to a shell). Try things out through the project's tests and scripts instead.",
  "- The dependencies are already installed in this worktree (`node_modules`). A command that reaches the network, such as `npm ci` or `npm install`, is refused the same way: run one only when the work item cannot be done without it.",
  "- Work only in this git worktree, on the branch that is checked out. Do not switch branches.",
  "- Run `npm run check` and fix what it reports until it passes.",
  "- Commit your work with imperative commit messages. Do not push and do not open a pull request.",
].join("\n");

/** What Tirion is asked: the brief on the first round, the reason for the revision after it. */
export function coderPrompt(item: BacklogItem, brief: string, feedback: unknown): string {
  const revise = record(feedback);
  const cause = revise?.cause as ReviseCause | undefined;
  if (!revise || !cause || !(cause in REVISE_INTRO)) {
    return [
      `Implement this work item: ${item.title} (${item.id}).`,
      item.detail,
      `Task brief from the Planner:\n${brief}`,
      CODER_RULES,
    ].join("\n\n");
  }
  return [
    `Revise round ${count(revise.round)} for the work item: ${item.title} (${item.id}).`,
    `${REVISE_INTRO[cause]}\n${text(revise.feedback)}`,
    "Fix this on the same branch, keeping to the task brief.",
    CODER_RULES,
  ].join("\n\n");
}

/** `code`: Tirion implements the brief, or the revision, in the item's worktree. */
export async function codeStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const feedback = record(input.feedback);
  const round = count(feedback?.round);
  // The session of the last finished run, from the checkpoint state: continued, not started over.
  const resume = text(record(input.previous)?.sessionId);
  const { branch, worktree } = await deps.workspace.prepare(item);
  const result = await deps.coder.run({
    item: item.id,
    label: `round-${round}`,
    prompt: coderPrompt(item, text(input.brief), feedback),
    worktree,
    ...(resume === "" ? {} : { resume }),
  });
  const sessionId = result.sessionId ?? resume;
  return {
    ok: result.ok,
    round,
    branch,
    worktree,
    exitCode: result.exitCode,
    attempts: result.attempts,
    summary: clip(result.finalText),
    ...(sessionId === "" ? {} : { sessionId }),
    ...(result.error === undefined ? {} : { error: clip(result.error) }),
  };
}

/** `verify`: the local checks in the worktree. */
export async function verifyStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const result = await deps.workspace.check(text(record(input.code)?.worktree));
  return { passed: result.passed, output: clip(result.output) };
}

/** `open_pr`: push the branch and open the pull request, or reuse the one that exists. */
export async function openPrStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const code = record(input.code);
  const pr = await deps.gatekeeper.openPr({
    item,
    branch: text(code?.branch),
    worktree: text(code?.worktree),
    brief: text(input.brief),
  });
  if (pr.created) {
    deps.log?.("pr.opened", {
      item: item.id,
      role: "gatekeeper",
      detail: { number: pr.number, url: pr.url },
    });
  }
  return { number: pr.number, url: pr.url, created: pr.created };
}

/** `gate`: the SonarQube quality gate and the GitHub checks of the pull request. */
export async function gateStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const pr = requirePullRequest(input.pr, "gate");
  const result = await deps.gatekeeper.gate({ item, pr });
  deps.log?.(result.green ? "gate.passed" : "gate.failed", {
    item: item.id,
    role: "gatekeeper",
    detail: { pr: pr.number, summary: result.summary },
  });
  return { green: result.green, summary: result.summary, findings: clip(result.findings) };
}

/** `merge`: merge the green pull request. */
export async function mergeStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const pr = requirePullRequest(input.pr, "merge");
  const result = await deps.gatekeeper.merge({ item, pr });
  if (result.merged) {
    deps.log?.("pr.merged", {
      item: item.id,
      role: "gatekeeper",
      detail: { number: pr.number, url: pr.url },
    });
  }
  return {
    merged: result.merged,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
  };
}

/**
 * Which step sent the item to `revise`, and what it said. The steps run in order in every pass,
 * so the first one that did not succeed is the one that ran last.
 */
function reviseReason(input: JsonObject): { cause: ReviseCause; feedback: string } {
  const code = record(input.code);
  if (code?.ok !== true) {
    const fallback = `Tirion exited with code ${count(code?.exitCode)}`;
    return { cause: "tirion", feedback: text(code?.error) || fallback };
  }
  const verify = record(input.verify);
  if (verify?.passed !== true) return { cause: "check", feedback: text(verify?.output) };
  const gate = record(input.gate);
  return { cause: "gate", feedback: text(gate?.findings) || text(gate?.summary) };
}

/** Each cause in a few words, for a reason and a lesson. */
export const CAUSE_TEXT: Record<ReviseCause, string> = {
  tirion: "Tirion failed",
  check: "npm run check failed",
  gate: "the quality gate did not pass",
};

/**
 * `revise`: counts the round and hands the failure back to `code`. Past the limit it closes the
 * pull request, labels the item `needs-human` and ends the loop.
 */
export async function reviseStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const round = count(record(input.previous)?.round) + 1;
  const { cause, feedback } = reviseReason(input);
  if (round <= deps.reviseRounds) return { round, exhausted: false, cause, feedback };
  const reason = `Not green after ${deps.reviseRounds} revise rounds: ${CAUSE_TEXT[cause]}`;
  const pr = pullRequest(input.pr);
  await deps.gatekeeper.giveUp({ item, reason, ...(pr ? { pr } : {}) });
  return { round, exhausted: true, cause, feedback, reason };
}

interface Outcome {
  readonly outcome: LedgerOutcome;
  readonly reason?: string;
  readonly lastError?: string;
}

function outcomeOf(input: JsonObject): Outcome {
  const merge = record(input.merge);
  if (merge?.merged === true) return { outcome: "merged" };
  const revise = record(input.revise);
  if (revise?.exhausted === true) {
    return {
      outcome: "needs-human",
      reason: text(revise.reason),
      lastError: text(revise.feedback),
    };
  }
  return { outcome: "failed", reason: text(merge?.reason) || "The pull request was not merged" };
}

/**
 * Keeps the lesson of an item that went through `revise`. The memory is a help for later nights:
 * an item ends the same way whether its lesson could be kept or not.
 */
async function keepLesson(
  deps: TaskDeps,
  revise: Record<string, unknown> | undefined,
  learned: Omit<Learned, "cause" | "feedback">,
): Promise<void> {
  const cause = revise?.cause as ReviseCause | undefined;
  if (!deps.remember || !cause || !(cause in CAUSE_TEXT)) return;
  try {
    await deps.remember({ ...learned, cause, feedback: text(revise?.feedback) });
  } catch {
    // Not kept: the ledger entry below is what the item must leave.
  }
}

/**
 * `record`: append the outcome to the ledger. The ledger keeps one entry per item. The lesson
 * goes to the memory first, by the item's id, so a kill between the two loses neither.
 */
export async function recordStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const result = outcomeOf(input);
  const pr = pullRequest(input.pr);
  const revise = record(input.revise);
  const rounds = Math.min(count(revise?.round), deps.reviseRounds);
  const summary = text(record(input.code)?.summary);
  const gate = text(record(input.gate)?.summary);
  const entry: LedgerRecord = {
    item: item.id,
    outcome: result.outcome,
    source: item.source,
    title: item.title,
    ...(pr ? { pr: pr.url } : {}),
    ...(summary === "" ? {} : { summary }),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.lastError ? { lastError: result.lastError } : {}),
    reviseRounds: rounds,
    ...(gate === "" ? {} : { detail: { gate } }),
  };
  await keepLesson(deps, revise, { item, outcome: result.outcome, rounds, summary });
  const written = deps.ledger.record(entry);
  return { item: written.item, outcome: written.outcome, ts: written.ts };
}

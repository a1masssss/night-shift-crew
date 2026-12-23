import type { JsonObject } from "@future-agi/omega-core";
import { type ChangedCoverageCheck, withChangedCoverage } from "./changed-coverage.ts";
import type { MergedChange } from "./conventions.ts";
import { activeMinutes } from "./duration.ts";
import { type FindingsCap, findingsForPrompt } from "./findings-cap.ts";
import type { GateEvidence } from "./gate.ts";
import { type BacklogItem, itemFromJson } from "./item.ts";
import { isRecord } from "./jsonl.ts";
import type { Ledger, LedgerEntry, LedgerOutcome, LedgerRecord } from "./ledger.ts";
import { MAIN_REF, type RebaseResult } from "./rebase.ts";
import type { RunEvent, RunLogEntry, RunLogFields } from "./runlog.ts";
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

/**
 * A verdict of the gate. What it was measured on (`sha`, `checks`) is for the run log alone: the
 * decision is `green`, and a Gatekeeper that names neither is believed all the same.
 */
export interface GateResult extends Partial<GateEvidence> {
  /**
   * True when the SonarQube quality gate and the GitHub checks passed and, in the result of the
   * `gate` step, the changed lines are covered as far as `limits.changedLinesCoverage` asks.
   */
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

/** What the Gatekeeper opens the pull request of an item from. */
export interface OpenPrRequest {
  readonly item: BacklogItem;
  readonly branch: string;
  readonly worktree: string;
  readonly brief: string;
  /** Revise rounds run so far, 0 on the first pass: the summary comment says how many. */
  readonly rounds: number;
}

/** What the Gatekeeper pushes a branch from once the crew has rebased it. */
export interface PushRequest {
  readonly branch: string;
  readonly worktree: string;
  /** The commit the branch was at before the rebase: what the remote branch must still hold. */
  readonly lease: string;
}

/** What the Gatekeeper waits for the gate of. */
export interface GateRequest {
  readonly item: BacklogItem;
  readonly pr: PullRequestRef;
  /**
   * The worktree the branch of the pull request was pushed from. Its head is the commit the
   * verdict must be on: the gate waits until the pull request is at that commit. Without one the
   * head GitHub names is believed.
   */
  readonly worktree?: string;
}

/** What the workflow needs from the Gatekeeper; every call is safe to repeat. */
export interface Gatekeeper {
  /**
   * Pushes the branch and opens its pull request, or returns the one that exists. Either way the
   * pull request's one summary comment is written or brought up to date.
   */
  openPr(request: OpenPrRequest): Promise<OpenedPullRequest>;
  /** Pushes a branch the crew rebased, over the commit that was pushed before and no other. */
  push(request: PushRequest): Promise<void>;
  /** Waits for the quality gate and the checks of the pull request, up to its timeout. */
  gate(request: GateRequest): Promise<GateResult>;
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

/** The time one item may take, measured on the run log. */
export interface TimeBudget {
  /** Minutes of work before an item is left for a human (`limits.itemMinutes`). */
  readonly itemMinutes: number;
  /**
   * The run log so far. It is read anew at every check and nothing is kept in memory, so the time
   * an item has used is the same after a restart.
   */
  readonly readLog: () => readonly RunLogEntry[];
}

/** Everything the workflow steps act through. */
export interface TaskDeps {
  readonly coder: Coder;
  readonly workspace: Workspace;
  readonly gatekeeper: Gatekeeper;
  readonly ledger: Ledger;
  /** Revise rounds before an item is left for a human. */
  readonly reviseRounds: number;
  /**
   * Rebases the branch checked out in a worktree onto the latest `origin/main`
   * (`rebaseOntoMain`), before `open_pr` and before `merge`. It rejects when it could not tell,
   * as when the fetch fails. Without one a branch is pushed and merged as the Coder left it.
   */
  readonly rebase?: (worktree: string) => Promise<RebaseResult>;
  /**
   * The second condition of the gate, asked of the worktree of the Coder's last run once the
   * Gatekeeper has its verdict (`checkChangedCoverage`): the tests must run the lines the branch
   * changed as far as `limits.changedLinesCoverage` asks. Without one the verdict stands alone.
   */
  readonly changedCoverage?: (worktree: string) => Promise<ChangedCoverageCheck>;
  /** The time budget of an item. Without one, only the revise rounds limit an item. */
  readonly budget?: TimeBudget;
  /**
   * The cap on the findings in a revise prompt, and where their full text goes. Without one the
   * prompt carries the findings as `revise` handed them over.
   */
  readonly findings?: FindingsCap;
  /**
   * Root of Tirion's evidence, `.nightshift/tirion` in production: the Planner's brief is kept in
   * the item's directory under it (`saveBrief`). Without one no brief is written to disk.
   */
  readonly evidenceDir?: string;
  /** Keeps what an item taught the crew, for the briefs of later nights (`CrewMemory.learn`). */
  readonly remember?: (learned: Learned) => Promise<void>;
  /** Keeps the repo conventions a merged item followed, for later briefs (`recordConventions`). */
  readonly conventions?: (merged: MergedChange) => Promise<void>;
  readonly log?: StepLog;
}

/** Why an item went back to the Coder. */
export type ReviseCause = "tirion" | "check" | "conflict" | "gate";

/** What sends an item to `revise`: the cause, and what the Coder is told of it. */
interface SentBack {
  readonly cause: ReviseCause;
  readonly feedback: string;
}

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

/** Why an item is left for a human once its time is up. */
export const TIME_BUDGET_REASON = "time budget exceeded";

/**
 * True when the work on the item has taken more than its time budget: the time of its finished
 * steps in the run log (`activeMinutes`) is past `limits.itemMinutes`. Asked before `plan`, `code`
 * and `gate` start and in `revise`; a step that is running is never stopped.
 */
export function overBudget(deps: TaskDeps, item: string): boolean {
  const { budget } = deps;
  return budget !== undefined && activeMinutes(budget.readLog(), item) > budget.itemMinutes;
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
  conflict: `Your branch conflicts with the latest \`${MAIN_REF}\`. The crew fetched it and tried \`git rebase ${MAIN_REF}\`, which it aborted, so your worktree is as you left it. Rebase the branch onto \`${MAIN_REF}\` yourself, without a fetch, and resolve the conflicts:`,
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

/** Makes the feedback of a revise round fit its prompt; given the text and the round. */
export type FitFeedback = (feedback: string, round: number) => string;

/**
 * What Tirion is asked: the brief on the first round, the reason for the revision after it. `fit`
 * is applied to the feedback of a revision, which goes in whole without it.
 */
export function coderPrompt(
  item: BacklogItem,
  brief: string,
  feedback: unknown,
  fit: FitFeedback = (whole) => whole,
): string {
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
  const round = count(revise.round);
  return [
    `Revise round ${round} for the work item: ${item.title} (${item.id}).`,
    `${REVISE_INTRO[cause]}\n${fit(text(revise.feedback), round)}`,
    "Fix this on the same branch, keeping to the task brief.",
    CODER_RULES,
  ].join("\n\n");
}

/** The cap of the crew on the feedback of an item's revise prompts; none without `deps.findings`. */
function feedbackCap(deps: TaskDeps, item: string): FitFeedback | undefined {
  const { findings } = deps;
  if (!findings) return undefined;
  return (feedback, round) => findingsForPrompt(findings, { item, round, text: feedback });
}

/** `code`: Tirion implements the brief, or the revision, in the item's worktree. */
export async function codeStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const previous = record(input.previous);
  // Out of time: Tirion is not started, and the item goes to `revise`, which gives it up.
  if (overBudget(deps, item.id)) return { ...previous, ok: false, error: TIME_BUDGET_REASON };
  const feedback = record(input.feedback);
  const round = count(feedback?.round);
  // The session of the last finished run, from the checkpoint state: continued, not started over.
  const resume = text(previous?.sessionId);
  const { branch, worktree } = await deps.workspace.prepare(item);
  const result = await deps.coder.run({
    item: item.id,
    label: `round-${round}`,
    prompt: coderPrompt(item, text(input.brief), feedback, feedbackCap(deps, item.id)),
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

/**
 * `verify`: the local checks in the worktree. Its output has `sha`, the commit they ran on, when
 * the workspace names one: the `step.finished` of the step carries it to the run log.
 */
export async function verifyStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const result = await deps.workspace.check(text(record(input.code)?.worktree));
  return {
    passed: result.passed,
    output: clip(result.output),
    ...(result.sha === undefined ? {} : { sha: result.sha }),
  };
}

/** What a step said when it sent the item to `revise` itself; undefined when it did not. */
function sentBack(value: unknown): SentBack | undefined {
  const step = record(value);
  const cause = step?.cause as ReviseCause | undefined;
  if (!step || !cause || !(cause in REVISE_INTRO)) return undefined;
  return { cause, feedback: text(step.feedback) };
}

/** The files of a conflict with `origin/main`, as the Coder is told them. */
export function conflictFeedback(files: readonly string[]): string {
  return [
    `Rebasing onto ${MAIN_REF} stops on conflicts in these files:`,
    ...files.map((file) => `- ${file}`),
  ].join("\n");
}

/** How a branch stands against `origin/main` once `syncWithMain` is done. */
interface Synced {
  /** The commit the branch was at, when the rebase moved it. */
  readonly movedFrom?: string;
  /** The conflict that stopped the rebase, as `revise` hands it to the Coder. */
  readonly conflict?: SentBack;
}

/**
 * The one check `open_pr` and `merge` both start with: the branch of the Coder's last run is
 * rebased onto the latest `origin/main` in its worktree (`deps.rebase`). A branch that conflicts
 * never gets a verdict of the gate, so the conflict goes to the Coder as a revise round. A rebase
 * that could not tell, as when the fetch fails, throws: the step fails and no round is counted.
 */
async function syncWithMain(
  deps: TaskDeps,
  code: Record<string, unknown> | undefined,
): Promise<Synced> {
  if (!deps.rebase) return {};
  const result = await deps.rebase(text(code?.worktree));
  if (result.status === "conflict") {
    return { conflict: { cause: "conflict", feedback: clip(conflictFeedback(result.files)) } };
  }
  return result.status === "rebased" ? { movedFrom: result.previous } : {};
}

/**
 * `open_pr`: rebase the branch onto the latest `origin/main`, push it and open the pull request,
 * or reuse the one that exists. A branch that conflicts is not pushed (`opened: false`) and the
 * item goes to `revise`; the pull request of an earlier pass stays in the output for the steps
 * that close or record it.
 */
export async function openPrStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const code = record(input.code);
  const { conflict } = await syncWithMain(deps, code);
  if (conflict) return { ...pullRequest(input.previous), opened: false, ...conflict };
  const pr = await deps.gatekeeper.openPr({
    item,
    branch: text(code?.branch),
    worktree: text(code?.worktree),
    brief: text(input.brief),
    // The round of the Coder's run that is pushed: 0 at first, one more after each revision.
    rounds: count(code?.round),
  });
  if (pr.created) {
    deps.log?.("pr.opened", {
      item: item.id,
      role: "gatekeeper",
      detail: { number: pr.number, url: pr.url },
    });
  }
  return { number: pr.number, url: pr.url, created: pr.created, opened: true };
}

/**
 * The Gatekeeper's verdict with the changed-lines coverage of the Coder's worktree added to it
 * (`deps.changedCoverage`). The condition is asked once the Gatekeeper has answered, whatever it
 * said: a miss makes a green verdict red, and its findings follow those of a red one.
 */
async function withCoverage(
  deps: TaskDeps,
  input: JsonObject,
  gate: GateResult,
): Promise<GateResult> {
  if (!deps.changedCoverage) return gate;
  const check = await deps.changedCoverage(text(record(input.code)?.worktree));
  return withChangedCoverage(gate, check);
}

/**
 * What a verdict was measured on, as the `detail` of its run log line has it: the commit, and the
 * GitHub checks with the commit of each. Nothing for a verdict that names neither.
 */
function measuredOn(gate: GateResult): JsonObject {
  return {
    ...(gate.sha === undefined ? {} : { sha: gate.sha }),
    ...(gate.checks === undefined ? {} : { checks: gate.checks.map((check) => ({ ...check })) }),
  };
}

/**
 * `gate`: the SonarQube quality gate and the GitHub checks of the pull request, then the coverage
 * of the lines the branch changed. The verdict is waited for on the head of the Coder's worktree,
 * the commit `open_pr` or `merge` pushed just before.
 */
export async function gateStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  // Out of time: the gate is not waited for, and the item goes to `revise`, which gives it up.
  if (overBudget(deps, item.id)) return { green: false, summary: TIME_BUDGET_REASON, findings: "" };
  const pr = requirePullRequest(input.pr, "gate");
  const worktree = text(record(input.code)?.worktree);
  const verdict = await deps.gatekeeper.gate({
    item,
    pr,
    ...(worktree === "" ? {} : { worktree }),
  });
  // The Gatekeeper's findings are clipped on their own, so the coverage findings cut none of them.
  const result = await withCoverage(deps, input, { ...verdict, findings: clip(verdict.findings) });
  deps.log?.(result.green ? "gate.passed" : "gate.failed", {
    item: item.id,
    role: "gatekeeper",
    detail: { pr: pr.number, summary: result.summary, ...measuredOn(result) },
  });
  return { green: result.green, summary: result.summary, findings: result.findings };
}

/** What a gate that is not green hands to the Coder: its findings, or else its one line. */
function gateFeedback(gate: Record<string, unknown> | undefined): string {
  return text(gate?.findings) || text(gate?.summary);
}

/**
 * Brings the branch onto the latest `origin/main` before its merge. A branch the rebase moved is
 * pushed and waits for the gate once more, so no commit is merged that the gate has not analysed.
 * Returns why the item goes to `revise` instead of being merged: a conflict, or that second gate.
 * A step killed after the rebase finds the branch up to date when it runs again and merges the
 * pull request as the gate last saw it, which the Gatekeeper checks for itself.
 */
async function syncBeforeMerge(deps: TaskDeps, input: JsonObject): Promise<SentBack | undefined> {
  const code = record(input.code);
  const { conflict, movedFrom } = await syncWithMain(deps, code);
  if (conflict || movedFrom === undefined) return conflict;
  await deps.gatekeeper.push({
    branch: text(code?.branch),
    worktree: text(code?.worktree),
    lease: movedFrom,
  });
  const gate = await gateStep(deps, input);
  return gate.green === true ? undefined : { cause: "gate", feedback: gateFeedback(gate) };
}

/**
 * `merge`: rebase the branch of the green pull request onto the latest `origin/main`, then merge
 * it. A branch that conflicts, or one the rebase moved and the gate then refused, is not merged
 * and goes to `revise` (`revise: true`).
 */
export async function mergeStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const pr = requirePullRequest(input.pr, "merge");
  const back = await syncBeforeMerge(deps, input);
  if (back) return { merged: false, revise: true, ...back };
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
 * so the first one that did not succeed is the one that ran last: what `merge` said counts only
 * after a green gate, since `merge` did not run in a pass whose gate was red.
 */
function reviseReason(input: JsonObject): SentBack {
  const code = record(input.code);
  if (code?.ok !== true) {
    const fallback = `Tirion exited with code ${count(code?.exitCode)}`;
    return { cause: "tirion", feedback: text(code?.error) || fallback };
  }
  const verify = record(input.verify);
  if (verify?.passed !== true) return { cause: "check", feedback: text(verify?.output) };
  const gate = record(input.gate);
  const merge = gate?.green === true ? sentBack(input.merge) : undefined;
  return sentBack(input.pr) ?? merge ?? { cause: "gate", feedback: gateFeedback(gate) };
}

/** Each cause in a few words, for a reason and a lesson. */
export const CAUSE_TEXT: Record<ReviseCause, string> = {
  tirion: "Tirion failed",
  check: "npm run check failed",
  conflict: `the branch conflicted with ${MAIN_REF}`,
  gate: "the quality gate did not pass",
};

/** How the work on an item that is given up ended. */
interface GivenUp {
  /** Revise rounds used. */
  readonly round: number;
  readonly reason: string;
  /** What the last step that failed said. */
  readonly feedback: string;
  /** Left out when the item's time, and not a step that failed, is why it is given up. */
  readonly cause?: ReviseCause;
}

/**
 * The one way an item is given up, after the last revise round or when its time is up: the
 * Gatekeeper closes the pull request, when there is one, and labels the item `needs-human`. What
 * it returns is the output of `revise` that ends the loop and sends the item to `record`.
 */
async function giveUp(deps: TaskDeps, input: JsonObject, end: GivenUp): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const pr = pullRequest(input.pr);
  await deps.gatekeeper.giveUp({ item, reason: end.reason, ...(pr ? { pr } : {}) });
  return { ...end, exhausted: true };
}

/**
 * `revise`: counts the round and hands the failure back to `code`. Past the limit, or once the
 * item's time is up, it closes the pull request, labels the item `needs-human` and ends the loop.
 */
export async function reviseStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const item = itemFromJson(input.item);
  const used = count(record(input.previous)?.round);
  const { cause, feedback } = reviseReason(input);
  // No new round is counted, and no lesson is kept: the time is the reason, not the failure.
  if (overBudget(deps, item.id)) {
    return giveUp(deps, input, { round: used, reason: TIME_BUDGET_REASON, feedback });
  }
  const round = used + 1;
  if (round <= deps.reviseRounds) return { round, exhausted: false, cause, feedback };
  const reason = `Not green after ${deps.reviseRounds} revise rounds: ${CAUSE_TEXT[cause]}`;
  return giveUp(deps, input, { round, reason, feedback, cause });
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
 * Has the repo conventions a merged item followed kept in the memory. Like its lesson, they are
 * a help for later nights: the item stays merged whether they could be kept or not.
 */
async function keepConventions(
  deps: TaskDeps,
  outcome: LedgerOutcome,
  merged: MergedChange,
): Promise<void> {
  if (!deps.conventions || outcome !== "merged") return;
  try {
    await deps.conventions(merged);
  } catch {
    // Not kept: the ledger entry is what the item must leave.
  }
}

/**
 * The files a merged item changed, from git, for the briefs of later items with a similar title.
 * Like its lesson, they are a help for later nights: when git cannot say, the entry is written
 * without them and the item stays merged.
 */
async function mergedFiles(
  deps: TaskDeps,
  outcome: LedgerOutcome,
  item: BacklogItem,
): Promise<Pick<LedgerRecord, "changedFiles">> {
  if (outcome !== "merged") return {};
  try {
    return { changedFiles: await deps.workspace.changedFiles(item) };
  } catch {
    return {};
  }
}

/**
 * Appends the outcome of an item to the ledger, which keeps one entry per item. The lesson goes
 * to the memory first, by the item's id, so a kill between the two loses neither; so do the
 * conventions of a merged item, by their own text.
 */
async function writeOutcome(deps: TaskDeps, input: JsonObject): Promise<LedgerEntry> {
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
    ...(await mergedFiles(deps, result.outcome, item)),
  };
  await keepLesson(deps, revise, { item, outcome: result.outcome, rounds, summary });
  await keepConventions(deps, result.outcome, { title: item.title, summary });
  return deps.ledger.record(entry);
}

/** `record`: append the outcome to the ledger. */
export async function recordStep(deps: TaskDeps, input: JsonObject): Promise<JsonObject> {
  const written = await writeOutcome(deps, input);
  return { item: written.item, outcome: written.outcome, ts: written.ts };
}

/**
 * Gives up an item whose time is up before `plan`, where no step of the workflow has run: what
 * `revise` and then `record` do for it later in the workflow, with no failure to name. Returns
 * its ledger entry.
 */
export async function leaveOutOfTime(deps: TaskDeps, item: JsonObject): Promise<LedgerEntry> {
  const input = { item };
  const revise = await giveUp(deps, input, { round: 0, reason: TIME_BUDGET_REASON, feedback: "" });
  return writeOutcome(deps, { ...input, revise });
}

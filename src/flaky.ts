import type { JsonObject } from "@future-agi/omega-core";
import { isRecord } from "./jsonl.ts";
import type { RunEvent, RunLogEntry } from "./runlog.ts";

/** The run log event of a check that failed and then passed on the same commit. */
export const FLAKY_EVENT: RunEvent = "check.flaky";

/** The name of the local checks: the step that runs them, as its `step.finished` names it. */
export const LOCAL_CHECK = "verify";

/** Where a check ran: in the worktree of the item (`verify`), or on GitHub (`gate`). */
export type CheckSource = "local" | "github";

/**
 * How one run of a check ended, as far as the crew saw it. Only `pass` and `fail` are verdicts: a
 * check that is still running, and one whose result cannot be read, say nothing.
 */
export type CheckOutcome = "pass" | "fail" | "pending" | "no-verdict";

/** One result of one check, as a step of an item observed it. */
export interface ObservedCheck {
  readonly name: string;
  readonly source: CheckSource;
  /** The commit the check ran on. Left out when it is not known, or the worktree had changes. */
  readonly sha?: string;
  readonly outcome: CheckOutcome;
}

/** A check that failed and then passed on the same commit: the `detail` of a `check.flaky`. */
export interface FlakyCheck {
  readonly check: string;
  readonly source: CheckSource;
  readonly sha: string;
}

/** A commit as a report and a lesson name it: the first seven characters of its SHA. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** What tells one check on one commit from every other: two results match on all three or not at all. */
export function flakyKey(flaky: FlakyCheck): string {
  return JSON.stringify([flaky.source, flaky.check, flaky.sha]);
}

/**
 * The check and the commit a result is a verdict on. Undefined for a result that takes no part in
 * the detection: one without a commit, and one that is neither a pass nor a fail.
 */
function verdictOn(result: ObservedCheck): FlakyCheck | undefined {
  const { sha, outcome } = result;
  if (sha === undefined || sha === "") return undefined;
  if (outcome !== "pass" && outcome !== "fail") return undefined;
  return { check: result.name, source: result.source, sha };
}

/**
 * The flaky checks among the results of one work item, given in the order they were observed: a
 * check that failed and later passed, under the same name, from the same source and on the same
 * commit. The one matcher of the local and the GitHub checks. Each such check is named once, in
 * the order of its first pass after a fail, however often it went back and forth.
 */
export function flakyChecks(results: readonly ObservedCheck[]): FlakyCheck[] {
  const failed = new Set<string>();
  const flaky = new Map<string, FlakyCheck>();
  for (const result of results) {
    const verdict = verdictOn(result);
    if (verdict === undefined) continue;
    const key = flakyKey(verdict);
    if (result.outcome === "fail") failed.add(key);
    else if (failed.has(key) && !flaky.has(key)) flaky.set(key, verdict);
  }
  return [...flaky.values()];
}

/** The outcome each state of a GitHub check stands for (`Check["state"]`). */
const STATE_OUTCOMES: ReadonlyMap<unknown, CheckOutcome> = new Map<unknown, CheckOutcome>([
  ["passed", "pass"],
  ["failed", "fail"],
  ["pending", "pending"],
]);

/** From the outcome that says the least against a check to the one that says the most. */
const SEVERITY: readonly CheckOutcome[] = ["pass", "pending", "no-verdict", "fail"];

function worse(a: CheckOutcome, b: CheckOutcome): CheckOutcome {
  return SEVERITY.indexOf(a) >= SEVERITY.indexOf(b) ? a : b;
}

function observed(
  name: string,
  source: CheckSource,
  sha: unknown,
  outcome: CheckOutcome,
): ObservedCheck {
  return { name, source, outcome, ...(typeof sha === "string" && sha !== "" ? { sha } : {}) };
}

/** The result of the local checks a `step.finished` of the `verify` step carries. */
function localChecks(entry: RunLogEntry, detail: JsonObject): ObservedCheck[] {
  const { passed } = detail;
  if (entry.event !== "step.finished" || detail.step !== LOCAL_CHECK) return [];
  if (typeof passed !== "boolean") return [];
  return [observed(LOCAL_CHECK, "local", detail.sha, passed ? "pass" : "fail")];
}

/**
 * One result for each check of one reading. Checks that share a name and a commit in the same
 * reading are told apart by nothing, so together they failed when one of them did and passed only
 * when all of them did: two jobs of one name are never read as a fail followed by a pass.
 */
function mergedByName(checks: readonly ObservedCheck[]): ObservedCheck[] {
  const merged = new Map<string, ObservedCheck>();
  for (const check of checks) {
    const key = JSON.stringify([check.name, check.sha]);
    const seen = merged.get(key);
    merged.set(key, seen ? { ...seen, outcome: worse(seen.outcome, check.outcome) } : check);
  }
  return [...merged.values()];
}

/** The result of one check a verdict of the gate lists; nothing for an entry that names no check. */
function githubCheck(listed: unknown): ObservedCheck[] {
  if (!isRecord(listed) || typeof listed.name !== "string") return [];
  const outcome = STATE_OUTCOMES.get(listed.state) ?? "no-verdict";
  return [observed(listed.name, "github", listed.sha, outcome)];
}

/** The results of the GitHub checks a `gate.passed` or a `gate.failed` lists. */
function githubChecks(entry: RunLogEntry, detail: JsonObject): ObservedCheck[] {
  const { checks } = detail;
  if (entry.event !== "gate.passed" && entry.event !== "gate.failed") return [];
  return Array.isArray(checks) ? mergedByName(checks.flatMap(githubCheck)) : [];
}

/**
 * The check results of one work item in a run log, in the order of the log: the local checks of
 * each `verify` step and the GitHub checks of each verdict of the gate. A line of a log written
 * before these were logged carries none.
 */
export function observedChecks(entries: readonly RunLogEntry[], item: string): ObservedCheck[] {
  return entries
    .filter((entry) => entry.item === item)
    .flatMap((entry) => {
      const detail = entry.detail ?? {};
      return [...localChecks(entry, detail), ...githubChecks(entry, detail)];
    });
}

/** The flaky check a `check.flaky` line names; undefined for any other line, and a line cut short. */
export function flakyOf(entry: RunLogEntry): FlakyCheck | undefined {
  const { check, source, sha } = entry.detail ?? {};
  if (entry.event !== FLAKY_EVENT || typeof check !== "string" || typeof sha !== "string") {
    return undefined;
  }
  return source === "local" || source === "github" ? { check, source, sha } : undefined;
}

/**
 * The flaky checks of one work item that its run log holds no `check.flaky` of yet. The log is all
 * that is read, so a process that takes the run up again names no check a second time.
 */
export function unrecordedFlaky(entries: readonly RunLogEntry[], item: string): FlakyCheck[] {
  const own = entries.filter((entry) => entry.item === item);
  const recorded = new Set(
    own.flatMap((entry) => {
      const flaky = flakyOf(entry);
      return flaky ? [flakyKey(flaky)] : [];
    }),
  );
  return flakyChecks(observedChecks(own, item)).filter((flaky) => !recorded.has(flakyKey(flaky)));
}

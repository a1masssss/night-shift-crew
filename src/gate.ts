import type { Check } from "./github.ts";
import type {
  GateCondition,
  PullRequestAnalysis,
  SonarHotspot,
  SonarIssue,
  SonarPage,
} from "./sonar.ts";

/** What GitHub and SonarQube say about a pull request at one moment. */
export interface GateReading {
  /** The commit at the head of the pull request, as GitHub names it. */
  readonly headSha: string;
  /**
   * The commit the crew pushed last: the head of the item's branch in its worktree. GitHub can go
   * on naming the commit before as the head for some seconds after a push. Left out when it is
   * not known, and the head GitHub names is then believed.
   */
  readonly pushedSha?: string;
  readonly checks: readonly Check[];
  /** SonarQube's last analysis of the pull request, when it has one. */
  readonly analysis?: PullRequestAnalysis;
}

export type GateVerdict = "green" | "red" | "pending";

/** A GitHub check as a verdict of the gate lists it: its name, its state and the commit it ran on. */
export type GateCheck = Pick<Check, "name" | "state" | "sha">;

/** What a verdict of the gate was measured on, for the run log. */
export interface GateEvidence {
  /**
   * The commit the verdict was measured on: the one SonarQube analysed, or else the one commit the
   * checks ran on. Left out when the analysis names none and the checks name none, or several.
   */
  readonly sha?: string;
  /** The GitHub checks of the reading, each with the commit GitHub names on the check itself. */
  readonly checks: readonly GateCheck[];
}

function listed(check: Check): GateCheck {
  return {
    name: check.name,
    state: check.state,
    ...(check.sha === undefined ? {} : { sha: check.sha }),
  };
}

/**
 * What a reading was measured on. The commits are the ones the analysis and the checks name
 * themselves, never the head of the pull request or of the local branch: a check run GitHub still
 * lists from the commit before keeps the commit it ran on.
 */
export function gateEvidence(reading: GateReading): GateEvidence {
  const sha = reading.analysis?.sha ?? commitOf(reading.checks);
  return { ...(sha === undefined ? {} : { sha }), checks: reading.checks.map(listed) };
}

/** The commit the checks ran on, when those that name one all name the same. */
function commitOf(checks: readonly Check[]): string | undefined {
  const named = new Set(checks.flatMap((check) => (check.sha === undefined ? [] : [check.sha])));
  return named.size === 1 ? [...named][0] : undefined;
}

/**
 * True while GitHub names another head of the pull request than the commit the crew pushed. The
 * checks and the analysis of such a reading are those of the commit before, so they are a verdict
 * on nothing that will be merged.
 */
export function headBehind(reading: GateReading): boolean {
  return reading.pushedSha !== undefined && reading.pushedSha !== reading.headSha;
}

/**
 * The quality gate of the head commit. An analysis of an older commit says nothing about the
 * head, so it reads as pending until SonarQube has analysed the head itself.
 */
export function sonarVerdict(reading: GateReading): GateVerdict {
  const analysis = reading.analysis;
  if (!analysis) return "pending";
  if (analysis.sha !== undefined && analysis.sha !== reading.headSha) return "pending";
  if (analysis.status === "OK") return "green";
  return analysis.status === "ERROR" ? "red" : "pending";
}

function checksIn(reading: GateReading, state: Check["state"]): Check[] {
  return reading.checks.filter((check) => check.state === state);
}

/**
 * Green when the quality gate passed and no check failed or is still running. Pending, whatever
 * the checks and the analysis say, while the pull request is not at the commit that was pushed.
 */
export function gateVerdict(reading: GateReading): GateVerdict {
  if (headBehind(reading)) return "pending";
  const sonar = sonarVerdict(reading);
  if (sonar === "red" || checksIn(reading, "failed").length > 0) return "red";
  if (sonar === "pending" || checksIn(reading, "pending").length > 0) return "pending";
  return "green";
}

function names(checks: readonly Check[]): string {
  return checks.map((check) => check.name).join(", ");
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** What the gate still waits for. */
function waitingFor(reading: GateReading): string {
  if (headBehind(reading)) {
    return `GitHub to show ${reading.pushedSha?.slice(0, 7)} as the head of the pull request`;
  }
  const pending = checksIn(reading, "pending");
  return [
    sonarVerdict(reading) === "pending"
      ? `the SonarQube analysis of ${reading.headSha.slice(0, 7)}`
      : "",
    pending.length > 0 ? `GitHub checks (${names(pending)})` : "",
  ]
    .filter((part) => part !== "")
    .join(" and ");
}

/** One line on a decided gate, for the ledger and the report. */
export function gateSummary(reading: GateReading): string {
  if (gateVerdict(reading) === "green") {
    const passed = checksIn(reading, "passed").length;
    return `SonarQube quality gate passed, ${plural(passed, "GitHub check")} passed`;
  }
  const failed = checksIn(reading, "failed");
  return [
    sonarVerdict(reading) === "red" ? "SonarQube quality gate failed" : "",
    failed.length > 0 ? `GitHub checks failed (${names(failed)})` : "",
  ]
    .filter((part) => part !== "")
    .join("; ");
}

/** How every line on a gate that gave no verdict in time starts. */
export const NO_VERDICT = "No verdict after";

/** One line on a gate that gave no verdict in time. */
export function timeoutSummary(reading: GateReading, timeoutMs: number): string {
  const minutes = Math.round(timeoutMs / 60_000);
  return `${NO_VERDICT} ${plural(minutes, "minute")}: still waiting for ${waitingFor(reading)}`;
}

/** What SonarQube holds against a pull request. */
export interface SonarFindings {
  readonly conditions: readonly GateCondition[];
  readonly issues: SonarPage<SonarIssue>;
  readonly hotspots: SonarPage<SonarHotspot>;
}

const MESSAGE_CHARS = 200;

/** A metric value without the noise of sixteen decimals. */
function rounded(value: string): string {
  const number = Number(value);
  return value === "" || Number.isNaN(number) ? value : String(Math.round(number * 100) / 100);
}

function place(finding: { file: string; line?: number }): string {
  return finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
}

function section(title: string, lines: readonly string[]): string {
  return lines.length === 0 ? "" : [title, ...lines.map((line) => `- ${line}`)].join("\n");
}

/** `(3)`, or `(showing 30 of 41)` when the list is cut. */
function shown(page: SonarPage<unknown>): string {
  const listed = page.items.length;
  return listed < page.total ? `(showing ${listed} of ${page.total})` : `(${listed})`;
}

function sonarSections(sonar: SonarFindings): string[] {
  const failed = sonar.conditions.filter((condition) => condition.status === "ERROR");
  return [
    section(
      "SonarQube quality gate conditions not met:",
      failed.map(
        (condition) =>
          `${condition.metric} is ${rounded(condition.actual)} (fails when ${condition.comparator} ${condition.threshold})`,
      ),
    ),
    section(
      `Open SonarQube issues on the pull request ${shown(sonar.issues)}:`,
      sonar.issues.items.map(
        (issue) =>
          `${place(issue)} [${issue.severity} ${issue.rule}] ${issue.message.slice(0, MESSAGE_CHARS)}`,
      ),
    ),
    section(
      `Security hotspots to review ${shown(sonar.hotspots)}:`,
      sonar.hotspots.items.map(
        (hotspot) =>
          `${place(hotspot)} [${hotspot.probability} ${hotspot.rule}] ${hotspot.message.slice(0, MESSAGE_CHARS)}`,
      ),
    ),
  ];
}

/** What must be fixed on a red pull request, written for the Coder. */
export function gateFindings(reading: GateReading, sonar?: SonarFindings): string {
  const failed = checksIn(reading, "failed").map(
    (check) => `${check.name}: ${check.result}${check.url ? ` (${check.url})` : ""}`,
  );
  return [section("Failed GitHub checks:", failed), ...(sonar ? sonarSections(sonar) : [])]
    .filter((part) => part !== "")
    .join("\n\n");
}

/** What a gate that timed out tells the Coder. */
export function timeoutFindings(reading: GateReading, timeoutMs: number): string {
  return [
    `${timeoutSummary(reading, timeoutMs)}.`,
    "Make sure the branch builds and that its CI workflow, the SonarQube scan included, can finish.",
  ].join("\n");
}

import { type BackoffOptions, backoffDelay } from "./backoff.ts";
import type { NightshiftConfig, Secrets } from "./config.ts";
import {
  type GateReading,
  gateEvidence,
  gateFindings,
  gateSummary,
  gateVerdict,
  type SonarFindings,
  sonarVerdict,
  timeoutFindings,
  timeoutSummary,
} from "./gate.ts";
import {
  GitHubClient,
  githubIssueNumber,
  type MergeMethod,
  NIGHT_SHIFT_LABEL,
  type PullRequest,
  sourceLabel,
} from "./github.ts";
import { type Fetch, HttpError, isTransient, type Sleep, wallSleep } from "./http.ts";
import { closeIssueOfMergedItem } from "./issue-close.ts";
import type { BacklogItem } from "./item.ts";
import { upsertPrSummary } from "./pr-summary.ts";
import type { Reviewer, ReviewRequest } from "./roles/gatekeeper.ts";
import { SonarClient } from "./sonar.ts";
import type {
  Gatekeeper,
  GateRequest,
  GateResult,
  MergeResult,
  OpenedPullRequest,
  OpenPrRequest,
  PullRequestRef,
  PushRequest,
  StepLog,
} from "./steps.ts";
import { outputTail, type RunCommand } from "./worktree.ts";

/** The part of the GitHub client the Gatekeeper uses; tests pass a fake. */
export type GitHubApi = Pick<
  GitHubClient,
  | "findPullRequest"
  | "getPullRequest"
  | "createPullRequest"
  | "checks"
  | "mergePullRequest"
  | "closePullRequest"
  | "issueState"
  | "closeIssue"
  | "addLabels"
  | "applyLabels"
  | "comments"
  | "comment"
  | "listComments"
  | "updateComment"
>;

/** The part of the SonarQube client the Gatekeeper uses; tests pass a fake. */
export type SonarApi = Pick<
  SonarClient,
  "pullRequestAnalysis" | "qualityGate" | "issues" | "hotspots"
>;

export const NEEDS_HUMAN_LABEL = "needs-human";
export const DEFAULT_BASE_BRANCH = "main";
export const DEFAULT_MERGE_METHOD: MergeMethod = "squash";

/** Marks the crew's comment on a pull request it gave up on, so it is written once. */
export const GIVE_UP_MARKER = "<!-- night-shift: needs-human -->";

const PUSH_TIMEOUT_MS = 5 * 60_000;
const PUSH_ATTEMPTS = 3;
const PUSH_RETRY_MS = 10_000;
const REV_PARSE_TIMEOUT_MS = 120_000;

/** The gate is read at a fixed interval: the wait between two readings never grows. */
export const GATE_POLL_BACKOFF: Omit<BackoffOptions, "base"> = {
  factor: 1,
  cap: Number.POSITIVE_INFINITY,
};

/** Issues and hotspots listed in the findings of a red gate. */
const FINDINGS_LIMIT = 20;
// The workflow keeps the last 4000 characters of the findings: the two parts stay under that.
const NOTE_CHARS = 1500;
const RAW_CHARS = 2400;

const TITLE_CHARS = 200;
const BRIEF_CHARS = 60_000;

/**
 * Answers git's request for a credential from `GITHUB_TOKEN` in the environment of that one
 * command, so the token is in no argument, no URL and no git configuration.
 */
const CREDENTIAL_HELPER =
  '!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$GITHUB_TOKEN"; }; f';

/**
 * The git options that make a command answer an HTTPS remote with `GITHUB_TOKEN` from its own
 * environment. An empty value first: no helper of the machine is asked for, or told, a credential.
 */
export function gitCredentialArgs(): string[] {
  return ["-c", "credential.helper=", "-c", `credential.helper=${CREDENTIAL_HELPER}`];
}

/** The environment of a git command that talks to GitHub with the token, and never prompts. */
export function gitCredentialEnv(token: string): Record<string, string> {
  return { GITHUB_TOKEN: token, GIT_TERMINAL_PROMPT: "0" };
}

/** The HTTPS URL of a GitHub repository (`owner/name`), as a git remote. */
export function githubRemote(repo: string): string {
  return `https://github.com/${repo}.git`;
}

/**
 * The `git push` of an item's branch. The branch belongs to the crew and the worktree is its
 * source of truth, so a branch the Coder rewrote replaces what was pushed before. With a `lease`,
 * the commit that was pushed before, the push goes through only while the remote branch is still
 * at that commit: a branch the crew rebased replaces the commits the gate analysed and no others.
 */
export function pushArgs(remote: string, branch: string, lease?: string): string[] {
  const ref = `refs/heads/${branch}`;
  const force = lease === undefined ? "--force" : `--force-with-lease=${ref}:${lease}`;
  return [...gitCredentialArgs(), ...["push", force, remote, `${ref}:${ref}`]];
}

export function pullRequestTitle(item: BacklogItem): string {
  const title = item.title.replace(/\s+/g, " ").trim();
  return (title === "" ? item.id : title).slice(0, TITLE_CHARS);
}

/** The description of an item's pull request: the Planner's brief and where the work came from. */
export function pullRequestBody(item: BacklogItem, brief: string): string {
  const issue = githubIssueNumber(item);
  return [
    brief.trim().slice(0, BRIEF_CHARS),
    "---",
    [
      `Work item \`${item.id}\` (source: ${item.source}).`,
      ...(issue === undefined ? [] : [`Closes #${issue}.`]),
    ].join(" "),
    "Opened by the Night Shift crew. It is merged once the SonarQube quality gate and the GitHub checks pass.",
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

/** The labels of a pull request the crew opens: the crew's own and the work source of its item. */
export function pullRequestLabels(item: BacklogItem): string[] {
  return [NIGHT_SHIFT_LABEL, sourceLabel(item.source)];
}

export interface CrewGatekeeperOptions {
  readonly github: GitHubApi;
  readonly sonar: SonarApi;
  /** Runs `git push`. */
  readonly run: RunCommand;
  /** `GITHUB_TOKEN`: set in the environment of `git push` alone. */
  readonly token: string;
  /** Where branches are pushed: the HTTPS URL of the target repository. */
  readonly remote: string;
  /** How long the gate step waits for a verdict. */
  readonly gateTimeoutMs: number;
  readonly gatePollMs: number;
  /** @default "main" */
  readonly baseBranch?: string;
  /** @default "squash" */
  readonly mergeMethod?: MergeMethod;
  /** The Gatekeeper agent: words the findings of a red gate. Without it they go to the Coder raw. */
  readonly reviewer?: Reviewer;
  /**
   * Writes the run log event of a summary comment or of labels that could not be written, and of
   * the issue of a merged item that could not be closed.
   */
  readonly log?: StepLog;
  /** The clock. @default the wall clock */
  readonly now?: () => Date;
  readonly sleep?: Sleep;
}

function opened(pr: PullRequest, created: boolean): OpenedPullRequest {
  return { number: pr.number, url: pr.url, created };
}

/**
 * The Gatekeeper on the real services: git for the push, GitHub for the pull request and its
 * checks, SonarQube for the quality gate. Every call looks at what is there before it acts, so
 * the step that was running when the process died can run again.
 */
export class CrewGatekeeper implements Gatekeeper {
  readonly #options: CrewGatekeeperOptions;
  readonly #now: () => Date;
  readonly #sleep: Sleep;

  constructor(options: CrewGatekeeperOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    this.#sleep = options.sleep ?? wallSleep;
  }

  async openPr(request: OpenPrRequest): Promise<OpenedPullRequest> {
    const { branch } = request;
    await this.#push(branch, request.worktree);
    const existing = await this.#options.github.findPullRequest(branch);
    // The pull request of an earlier pass: a revise round pushed to it, or the run was restarted.
    if (existing) return this.#summarized(opened(existing, false), request);
    const pr = await this.#create(request);
    // Labelled as it opens, and then only: a pull request that was there keeps the labels it has.
    if (pr.created) await this.#label(pr.number, request.item);
    return this.#summarized(pr, request);
  }

  /**
   * Labels a pull request the crew just opened. The labels are a convenience: a call that fails
   * is logged as a warning, under `pr.summary.failed` with the labels in its error, and changes
   * nothing for the item or its pull request.
   */
  async #label(pr: number, item: BacklogItem): Promise<void> {
    const labels = pullRequestLabels(item);
    try {
      await this.#options.github.applyLabels(pr, labels);
    } catch (error) {
      this.#options.log?.("pr.summary.failed", {
        item: item.id,
        role: "gatekeeper",
        detail: { pr, error: `Labels ${labels.join(", ")} not added: ${String(error)}` },
      });
    }
  }

  async #create(request: OpenPrRequest): Promise<OpenedPullRequest> {
    const { github } = this.#options;
    const { item, branch } = request;
    try {
      const created = await github.createPullRequest({
        branch,
        base: this.#options.baseBranch ?? DEFAULT_BASE_BRANCH,
        title: pullRequestTitle(item),
        body: pullRequestBody(item, request.brief),
      });
      return opened(created, true);
    } catch (error) {
      // GitHub refuses a second pull request of a branch: the list above had not caught up with
      // the one a killed run opened.
      const late = await this.#openedMeanwhile(branch, error);
      if (!late) throw error;
      return opened(late, false);
    }
  }

  /**
   * The pull request, once its one summary comment says where the item stands: written when the
   * pull request opens, and the same comment updated on every later pass.
   */
  async #summarized(pr: OpenedPullRequest, request: OpenPrRequest): Promise<OpenedPullRequest> {
    const { github, log } = this.#options;
    await upsertPrSummary({
      github,
      pr: pr.number,
      item: request.item,
      brief: request.brief,
      rounds: request.rounds,
      ...(log ? { log } : {}),
    });
    return pr;
  }

  async #openedMeanwhile(branch: string, error: unknown): Promise<PullRequest | undefined> {
    if (!(error instanceof HttpError) || error.status !== 422) return undefined;
    return this.#options.github.findPullRequest(branch);
  }

  /** Pushes a branch the crew rebased, over the commit `lease` that was pushed before it. */
  async push(request: PushRequest): Promise<void> {
    await this.#push(request.branch, request.worktree, request.lease);
  }

  async #push(branch: string, worktree: string, lease?: string): Promise<void> {
    const args = pushArgs(this.#options.remote, branch, lease);
    for (let attempt = 1; ; attempt += 1) {
      const result = await this.#options.run("git", args, {
        cwd: worktree,
        timeoutMs: PUSH_TIMEOUT_MS,
        env: gitCredentialEnv(this.#options.token),
      });
      if (result.exitCode === 0) return;
      if (attempt >= PUSH_ATTEMPTS) {
        throw new Error(`git push failed for ${branch}: ${outputTail(result)}`);
      }
      await this.#sleep(PUSH_RETRY_MS * attempt);
    }
  }

  /**
   * The commit checked out in the worktree the branch was pushed from: the one the gate has to
   * give its verdict on. Undefined without a worktree.
   */
  async #pushedSha(worktree: string | undefined): Promise<string | undefined> {
    if (worktree === undefined) return undefined;
    const head = await this.#options.run("git", ["rev-parse", "HEAD"], {
      cwd: worktree,
      timeoutMs: REV_PARSE_TIMEOUT_MS,
    });
    const sha = head.stdout.trim();
    if (head.exitCode !== 0 || sha === "") {
      throw new Error(`git rev-parse HEAD failed in ${worktree}: ${outputTail(head)}`);
    }
    return sha;
  }

  /**
   * What GitHub and SonarQube say about the head of the pull request now. With `pushedSha`, the
   * commit the crew pushed, the reading says whether GitHub has that commit as the head yet.
   */
  async #read(pr: PullRequest, pushedSha?: string): Promise<GateReading> {
    const [checks, analysis] = await Promise.all([
      this.#options.github.checks(pr.headSha),
      this.#options.sonar.pullRequestAnalysis(pr.number),
    ]);
    return {
      headSha: pr.headSha,
      ...(pushedSha === undefined ? {} : { pushedSha }),
      checks,
      ...(analysis ? { analysis } : {}),
    };
  }

  /** One reading, or the failure when a service could not be reached just now. */
  async #poll(
    number: number,
    pushedSha: string | undefined,
  ): Promise<{ reading?: GateReading; failure?: unknown }> {
    try {
      const pr = await this.#options.github.getPullRequest(number);
      return { reading: await this.#read(pr, pushedSha) };
    } catch (failure) {
      if (!isTransient(failure)) throw failure;
      return { failure };
    }
  }

  /**
   * Waits for the verdict on the commit that was pushed. Right after a push GitHub can still name
   * the commit before as the head of the pull request, with its finished checks and analysis: such
   * a reading is no verdict, and the gate reads again until the head is the pushed commit.
   */
  async gate(request: GateRequest): Promise<GateResult> {
    const { gateTimeoutMs, gatePollMs } = this.#options;
    const pushedSha = await this.#pushedSha(request.worktree);
    const deadline = this.#now().getTime() + gateTimeoutMs;
    let last: GateReading | undefined;
    for (let attempt = 0; ; attempt += 1) {
      const { reading, failure } = await this.#poll(request.pr.number, pushedSha);
      const verdict = reading ? gateVerdict(reading) : "pending";
      if (reading && verdict === "green") {
        return {
          green: true,
          summary: gateSummary(reading),
          findings: "",
          ...gateEvidence(reading),
        };
      }
      if (reading && verdict === "red") return this.#red(request.item, request.pr, reading);
      last = reading ?? last;
      if (this.#now().getTime() + gatePollMs > deadline) return this.#timedOut(last, failure);
      await this.#sleep(backoffDelay({ base: gatePollMs, ...GATE_POLL_BACKOFF }, attempt));
    }
  }

  #timedOut(last: GateReading | undefined, failure: unknown): GateResult {
    // Not one reading in the whole wait: the services are down, which no revision fixes.
    if (!last) throw failure ?? new Error("The gate gave no reading");
    const { gateTimeoutMs } = this.#options;
    return {
      green: false,
      summary: timeoutSummary(last, gateTimeoutMs),
      findings: timeoutFindings(last, gateTimeoutMs),
      ...gateEvidence(last),
    };
  }

  async #red(item: BacklogItem, pr: PullRequestRef, reading: GateReading): Promise<GateResult> {
    const summary = gateSummary(reading);
    const sonar =
      sonarVerdict(reading) === "red" ? await this.#sonarFindings(pr.number) : undefined;
    const findings = gateFindings(reading, sonar).slice(0, RAW_CHARS);
    return {
      green: false,
      summary,
      findings: await this.#reviewed({ item, pr: pr.number, summary, findings }),
      ...gateEvidence(reading),
    };
  }

  async #sonarFindings(pullRequest: number): Promise<SonarFindings | undefined> {
    const { sonar } = this.#options;
    try {
      const [gate, issues, hotspots] = await Promise.all([
        sonar.qualityGate({ pullRequest }),
        sonar.issues({ pullRequest }, FINDINGS_LIMIT),
        sonar.hotspots({ pullRequest }, FINDINGS_LIMIT),
      ]);
      return { conditions: gate.conditions, issues, hotspots };
    } catch {
      // The verdict stands without the details: the Coder is told the gate failed.
      return undefined;
    }
  }

  /** The Gatekeeper agent's review note, followed by what the gate reported. */
  async #reviewed(request: ReviewRequest): Promise<string> {
    const { reviewer } = this.#options;
    if (!reviewer || request.findings === "") return request.findings;
    let note = "";
    try {
      note = (await reviewer(request)).trim().slice(0, NOTE_CHARS);
    } catch {
      // The note is a convenience; the findings are the facts and go to the Coder either way.
    }
    return note === "" ? request.findings : `${note}\n\nReported by the gate:\n${request.findings}`;
  }

  /**
   * Merges the pull request unless it is merged already. The gate is read once more for the
   * commit that is merged, and GitHub refuses the merge when the head has moved since. Either way
   * a merged pull request has the GitHub issue of its item closed (`closeIssueOfMergedItem`).
   */
  async merge(request: {
    readonly item: BacklogItem;
    readonly pr: PullRequestRef;
  }): Promise<MergeResult> {
    const { github } = this.#options;
    const pr = await github.getPullRequest(request.pr.number);
    // Merged by an earlier pass, before a restart: the issue is seen to again all the same.
    if (pr.merged) return this.#merged(request.item, pr);
    if (pr.state !== "open") {
      return { merged: false, reason: `Pull request #${pr.number} was closed without a merge` };
    }
    const reading = await this.#read(pr);
    if (gateVerdict(reading) !== "green") {
      const sha = pr.headSha.slice(0, 7);
      return {
        merged: false,
        reason: `The gate is not green for ${sha}, the head of #${pr.number}`,
      };
    }
    const outcome = await github.mergePullRequest(
      pr.number,
      pr.headSha,
      this.#options.mergeMethod ?? DEFAULT_MERGE_METHOD,
    );
    if (outcome.merged) return this.#merged(request.item, pr);
    return { merged: false, reason: outcome.message || "GitHub did not merge the pull request" };
  }

  /** The merge of a pull request, once the GitHub issue its item came from is closed. */
  async #merged(item: BacklogItem, pr: PullRequestRef): Promise<MergeResult> {
    const { github, log } = this.#options;
    await closeIssueOfMergedItem({ github, item, pr, ...(log ? { log } : {}) });
    return { merged: true };
  }

  /**
   * Labels what there is to label `needs-human` (the GitHub issue the item came from, and the
   * pull request), says why on the pull request and closes it. An item with neither has its
   * ledger entry only.
   */
  async giveUp(request: {
    readonly item: BacklogItem;
    readonly pr?: PullRequestRef;
    readonly reason: string;
  }): Promise<void> {
    const { github } = this.#options;
    const issue = githubIssueNumber(request.item);
    if (issue !== undefined) await github.addLabels(issue, [NEEDS_HUMAN_LABEL]);
    if (!request.pr) return;
    const { number } = request.pr;
    await github.addLabels(number, [NEEDS_HUMAN_LABEL]);
    const pr = await github.getPullRequest(number);
    if (pr.state !== "open") return;
    const said = await github.comments(number);
    if (!said.some((comment) => comment.includes(GIVE_UP_MARKER))) {
      await github.comment(
        number,
        `${GIVE_UP_MARKER}\nThe Night Shift crew stopped work on this pull request and left it for a human.\n\n${request.reason}`,
      );
    }
    await github.closePullRequest(number);
  }
}

export interface GatekeeperSetup {
  readonly config: NightshiftConfig;
  readonly secrets: Pick<Secrets, "githubToken" | "sonarqubeToken">;
  /** Runs `git push`, in the sandbox of the target repository. */
  readonly run: RunCommand;
  readonly reviewer?: Reviewer;
  /** Writes the crew's run log events. */
  readonly log?: StepLog;
  readonly fetch?: Fetch;
  readonly now?: () => Date;
  readonly sleep?: Sleep;
}

/** The Gatekeeper of the configured target repository and SonarQube project. */
export function createGatekeeper(setup: GatekeeperSetup): CrewGatekeeper {
  const { config, secrets } = setup;
  const shared = {
    ...(setup.fetch ? { fetch: setup.fetch } : {}),
    ...(setup.sleep ? { sleep: setup.sleep } : {}),
  };
  return new CrewGatekeeper({
    github: new GitHubClient({ repo: config.target.repo, token: secrets.githubToken, ...shared }),
    sonar: new SonarClient({ sonar: config.sonar, token: secrets.sonarqubeToken, ...shared }),
    run: setup.run,
    token: secrets.githubToken,
    remote: githubRemote(config.target.repo),
    gateTimeoutMs: config.limits.gateTimeoutMinutes * 60_000,
    gatePollMs: config.limits.gatePollSeconds * 1000,
    ...(setup.reviewer ? { reviewer: setup.reviewer } : {}),
    ...(setup.log ? { log: setup.log } : {}),
    ...(setup.now ? { now: setup.now } : {}),
    ...(setup.sleep ? { sleep: setup.sleep } : {}),
  });
}

import {
  asRecord,
  asRecords,
  asString,
  type Fetch,
  HttpError,
  JsonApi,
  type Query,
  type Sleep,
} from "./http.ts";
import type { BacklogItem } from "./item.ts";
import { isRecord } from "./jsonl.ts";

export const GITHUB_API_URL = "https://api.github.com";

export interface PullRequest {
  readonly number: number;
  /** The page of the pull request. */
  readonly url: string;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  /** The branch the pull request is from. */
  readonly branch: string;
  /** The commit at the head of that branch. */
  readonly headSha: string;
}

export type CheckState = "pending" | "passed" | "failed";

/** One check run or commit status of a commit. */
export interface Check {
  readonly name: string;
  readonly state: CheckState;
  /** GitHub's own word for the result, such as `failure` or `in_progress`. */
  readonly result: string;
  readonly url?: string;
  /**
   * The commit the check ran on, as GitHub names it on the check itself (`head_sha` of a check
   * run, `sha` of the combined status). Left out when GitHub names none.
   */
  readonly sha?: string;
}

export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;

export type MergeMethod = (typeof MERGE_METHODS)[number];

export interface MergeOutcome {
  readonly merged: boolean;
  /** GitHub's answer, the reason when the pull request was not merged. */
  readonly message: string;
}

/** An open issue of the repository. */
export interface Issue {
  readonly number: number;
  readonly title: string;
  /** The issue's text, "" when it has none. */
  readonly body: string;
  /** The page of the issue. */
  readonly url: string;
  readonly labels: readonly string[];
}

/** Whether an issue is open; anything GitHub does not call `open` is closed. */
export type IssueState = "open" | "closed";

/** One run of a GitHub Actions workflow. */
export interface WorkflowRun {
  readonly id: number;
  readonly workflowId: number;
  /** The name of the workflow, "" when GitHub sent none. */
  readonly workflow: string;
  /** GitHub's own word for where the run is, such as `completed` or `in_progress`. */
  readonly status: string;
  /** GitHub's own word for how the run ended, such as `failure`; "" until it has. */
  readonly conclusion: string;
  /** The commit the run was of. */
  readonly headSha: string;
  /** When the run was created, as ISO 8601. */
  readonly createdAt: string;
  /** The page of the run. */
  readonly url: string;
}

/** One job of a workflow run. */
export interface WorkflowJob {
  readonly name: string;
  /** GitHub's own word for how the job ended, such as `failure`; "" until it has. */
  readonly conclusion: string;
}

/** One comment on an issue or a pull request. */
export interface IssueComment {
  readonly id: number;
  /** The comment's text, "" when it has none. */
  readonly body: string;
}

export interface NewIssue {
  readonly title: string;
  readonly body: string;
  readonly labels?: readonly string[];
}

export interface NewPullRequest {
  readonly branch: string;
  /** The branch the pull request is against. */
  readonly base: string;
  readonly title: string;
  readonly body: string;
}

export interface GitHubClientOptions {
  /** The repository, as `owner/name`. */
  readonly repo: string;
  /** `GITHUB_TOKEN`. */
  readonly token: string;
  /** @default "https://api.github.com" */
  readonly baseUrl?: string;
  readonly fetch?: Fetch;
  readonly sleep?: Sleep;
}

/** The headers of every request to the GitHub REST API, with the credential. */
export function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "night-shift-crew",
  };
}

const PAGE = { per_page: 100 };

/** The pages of a list read at most: a server that never sends a short page ends there. */
const LIST_PAGES = 30;

/** A branch name as the path of its reference: each part encoded, the slashes between them kept. */
function branchPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

/** The label of what the crew works on: the issues handed to it and the pull requests it opens. */
export const NIGHT_SHIFT_LABEL = "night-shift";

/** What the label of a work source starts with, as in `source:github-issues`. */
export const SOURCE_LABEL_PREFIX = "source:";

/** The label that says which work source an item came from: the source's name as it is. */
export function sourceLabel(source: string): string {
  return `${SOURCE_LABEL_PREFIX}${source}`;
}

/** How a label the crew creates looks. One the repository has already keeps its own look. */
export const CREW_LABEL_COLOR = "5319e7";
export const CREW_LABEL_DESCRIPTION = "Set by the Night Shift crew";

/** GitHub's answer to the creation of a label the repository has already. */
const LABEL_EXISTS_STATUS = 422;

/** A check run concluded one of these ways did not fail. */
const PASSED_CONCLUSIONS = ["success", "neutral", "skipped"];

function pullRequestOf(value: unknown): PullRequest {
  const pr = asRecord(value);
  const head = asRecord(pr.head);
  if (typeof pr.number !== "number") throw new Error("GitHub answered without a pull request");
  return {
    number: pr.number,
    url: asString(pr.html_url),
    state: pr.state === "open" ? "open" : "closed",
    // The list of pull requests has `merged_at` only.
    merged: pr.merged === true || typeof pr.merged_at === "string",
    branch: asString(head.ref),
    headSha: asString(head.sha),
  };
}

/** A label is an object with a name, or in old answers the name itself. */
function labelOf(value: unknown): string {
  return asString(isRecord(value) ? value.name : value);
}

function commentOf(comment: Record<string, unknown>): IssueComment {
  return { id: Number(comment.id), body: asString(comment.body) };
}

function issueOf(issue: Record<string, unknown>): Issue {
  return {
    number: Number(issue.number),
    title: asString(issue.title),
    body: asString(issue.body),
    url: asString(issue.html_url),
    labels: (Array.isArray(issue.labels) ? issue.labels : []).map(labelOf),
  };
}

/** A run can be told apart and keyed only with its id, its workflow and its commit. */
function isWorkflowRun(run: Record<string, unknown>): boolean {
  return (
    typeof run.id === "number" &&
    typeof run.workflow_id === "number" &&
    asString(run.head_sha) !== ""
  );
}

function workflowRunOf(run: Record<string, unknown>): WorkflowRun {
  return {
    id: Number(run.id),
    workflowId: Number(run.workflow_id),
    workflow: asString(run.name),
    status: asString(run.status),
    conclusion: asString(run.conclusion),
    headSha: asString(run.head_sha),
    createdAt: asString(run.created_at),
    url: asString(run.html_url),
  };
}

function workflowJobOf(job: Record<string, unknown>): WorkflowJob {
  return { name: asString(job.name), conclusion: asString(job.conclusion) };
}

function urlOf(value: unknown): { url?: string } {
  const url = asString(value);
  return url === "" ? {} : { url };
}

function shaOf(value: unknown): { sha?: string } {
  const sha = asString(value);
  return sha === "" ? {} : { sha };
}

function checkRunOf(run: Record<string, unknown>): Check {
  const conclusion = asString(run.conclusion);
  const ranOn = shaOf(run.head_sha);
  if (run.status !== "completed") {
    return { name: asString(run.name), state: "pending", result: asString(run.status), ...ranOn };
  }
  return {
    name: asString(run.name),
    state: PASSED_CONCLUSIONS.includes(conclusion) ? "passed" : "failed",
    result: conclusion,
    ...urlOf(run.html_url),
    ...ranOn,
  };
}

const STATUS_STATES: Record<string, CheckState> = { success: "passed", pending: "pending" };

/** A commit status, on the commit the combined status that lists it is of. */
function commitStatusOf(status: Record<string, unknown>, commit: unknown): Check {
  const result = asString(status.state);
  return {
    name: asString(status.context),
    state: STATUS_STATES[result] ?? "failed",
    result,
    ...urlOf(status.target_url),
    ...shaOf(commit),
  };
}

/** The GitHub REST API of one repository: pull requests, checks, merges and labels. */
export class GitHubClient {
  readonly #api: JsonApi;
  readonly #repo: string;
  readonly #owner: string;

  constructor(options: GitHubClientOptions) {
    this.#repo = `/repos/${options.repo}`;
    this.#owner = options.repo.split("/")[0] ?? "";
    this.#api = new JsonApi({
      name: "GitHub",
      baseUrl: options.baseUrl ?? GITHUB_API_URL,
      headers: githubHeaders(options.token),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
  }

  /**
   * Every row of a list, read 100 a page until a page is not full, `LIST_PAGES` pages at most.
   * What is not an object is left out.
   */
  async #pages(path: string, query: Query = {}): Promise<Record<string, unknown>[]> {
    const found: Record<string, unknown>[] = [];
    for (let page = 1; page <= LIST_PAGES; page += 1) {
      const rows = asRecords(await this.#api.get(path, { ...query, ...PAGE, page }));
      found.push(...rows);
      if (rows.length < PAGE.per_page) break;
    }
    return found;
  }

  /** The names of the repository's branches that start with `prefix`, read page by page. */
  async branches(prefix: string): Promise<string[]> {
    const rows = await this.#pages(`${this.#repo}/branches`);
    return rows.map((row) => asString(row.name)).filter((name) => name.startsWith(prefix));
  }

  /**
   * Every pull request from a branch of the repository itself, open, closed or merged, read page
   * by page. One whose head is another branch is left out, whatever the filter of the list let in.
   */
  async pullRequests(branch: string): Promise<PullRequest[]> {
    const query = { head: `${this.#owner}:${branch}`, state: "all" };
    const rows = await this.#pages(`${this.#repo}/pulls`, query);
    return rows.map(pullRequestOf).filter((pr) => pr.branch === branch);
  }

  /**
   * Deletes a branch of the repository, with one request. A branch GitHub does not delete, the
   * one that is not there included, is an `HttpError` with the status of its answer.
   */
  async deleteBranch(branch: string): Promise<void> {
    await this.#api.send("DELETE", `${this.#repo}/git/refs/heads/${branchPath(branch)}`);
  }

  /**
   * The pull request of a branch: the open one, or else the one that was merged. A pull request
   * that was closed without a merge is not found, so the branch can get a new one.
   */
  async findPullRequest(branch: string): Promise<PullRequest | undefined> {
    const body = await this.#api.get(`${this.#repo}/pulls`, {
      head: `${this.#owner}:${branch}`,
      state: "all",
      ...PAGE,
    });
    const found = asRecords(body).map(pullRequestOf);
    return found.find((pr) => pr.state === "open") ?? found.find((pr) => pr.merged);
  }

  async getPullRequest(number: number): Promise<PullRequest> {
    return pullRequestOf(await this.#api.get(`${this.#repo}/pulls/${number}`));
  }

  async createPullRequest(request: NewPullRequest): Promise<PullRequest> {
    const body = await this.#api.send("POST", `${this.#repo}/pulls`, {
      title: request.title,
      head: request.branch,
      base: request.base,
      body: request.body,
    });
    return pullRequestOf(body);
  }

  /** The check runs and the commit statuses of a commit. */
  async checks(sha: string): Promise<Check[]> {
    const commit = `${this.#repo}/commits/${sha}`;
    const [runs, statuses] = await Promise.all([
      this.#api.get(`${commit}/check-runs`, PAGE),
      this.#api.get(`${commit}/status`, PAGE),
    ]);
    const combined = asRecord(statuses);
    return [
      ...asRecords(asRecord(runs).check_runs).map(checkRunOf),
      ...asRecords(combined.statuses).map((status) => commitStatusOf(status, combined.sha)),
    ];
  }

  /**
   * Merges the pull request if its head is still `sha`. A pull request GitHub will not merge
   * (not mergeable, or its head moved) is an outcome with `merged: false`, not an error.
   */
  async mergePullRequest(number: number, sha: string, method: MergeMethod): Promise<MergeOutcome> {
    try {
      const body = asRecord(
        await this.#api.send("PUT", `${this.#repo}/pulls/${number}/merge`, {
          sha,
          merge_method: method,
        }),
      );
      return { merged: body.merged === true, message: asString(body.message) };
    } catch (error) {
      if (error instanceof HttpError && [405, 409].includes(error.status)) {
        return { merged: false, message: error.message };
      }
      throw error;
    }
  }

  /**
   * The open issues that carry a label, oldest first, the first hundred. GitHub lists pull
   * requests among the issues; those are left out.
   */
  async issues(label: string): Promise<Issue[]> {
    const body = await this.#api.get(`${this.#repo}/issues`, {
      labels: label,
      state: "open",
      sort: "created",
      direction: "asc",
      ...PAGE,
    });
    return asRecords(body)
      .filter((issue) => issue.pull_request === undefined && typeof issue.number === "number")
      .map(issueOf);
  }

  /** The branch the repository's work is merged into, such as `main`. */
  async defaultBranch(): Promise<string> {
    const branch = asString(asRecord(await this.#api.get(this.#repo)).default_branch);
    if (branch === "") throw new Error("GitHub answered without a default branch");
    return branch;
  }

  /** The GitHub Actions workflow runs of a branch, the newest first, the first hundred. */
  async workflowRuns(branch: string): Promise<WorkflowRun[]> {
    const body = await this.#api.get(`${this.#repo}/actions/runs`, { branch, ...PAGE });
    return asRecords(asRecord(body).workflow_runs).filter(isWorkflowRun).map(workflowRunOf);
  }

  /** The jobs of the latest attempt of a workflow run, the first hundred. */
  async workflowJobs(runId: number): Promise<WorkflowJob[]> {
    const body = await this.#api.get(`${this.#repo}/actions/runs/${runId}/jobs`, PAGE);
    return asRecords(asRecord(body).jobs).map(workflowJobOf);
  }

  /** Opens an issue. A label the repository does not have yet is created with it. */
  async createIssue(issue: NewIssue): Promise<Issue> {
    const body = await this.#api.send("POST", `${this.#repo}/issues`, {
      title: issue.title,
      body: issue.body,
      labels: [...(issue.labels ?? [])],
    });
    return issueOf(asRecord(body));
  }

  /** Replaces the text of an issue. */
  async updateIssue(number: number, body: string): Promise<Issue> {
    return issueOf(
      asRecord(await this.#api.send("PATCH", `${this.#repo}/issues/${number}`, { body })),
    );
  }

  /** Whether an issue is open now. */
  async issueState(number: number): Promise<IssueState> {
    const issue = asRecord(await this.#api.get(`${this.#repo}/issues/${number}`));
    return issue.state === "open" ? "open" : "closed";
  }

  /** Closes an issue. One that is closed already stays closed. */
  async closeIssue(number: number): Promise<void> {
    await this.#api.send("PATCH", `${this.#repo}/issues/${number}`, { state: "closed" });
  }

  async closePullRequest(number: number): Promise<void> {
    await this.#api.send("PATCH", `${this.#repo}/pulls/${number}`, { state: "closed" });
  }

  /** Adds labels to an issue or a pull request. A label it has already stays as it is. */
  async addLabels(number: number, labels: readonly string[]): Promise<void> {
    await this.#api.send("POST", `${this.#repo}/issues/${number}/labels`, { labels: [...labels] });
  }

  /**
   * Creates a label in the repository. One that is there already is left as it is, its colour and
   * its description included: GitHub refuses the second one, and that refusal is not an error.
   */
  async ensureLabel(name: string): Promise<void> {
    try {
      await this.#api.send("POST", `${this.#repo}/labels`, {
        name,
        color: CREW_LABEL_COLOR,
        description: CREW_LABEL_DESCRIPTION,
      });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== LABEL_EXISTS_STATUS) throw error;
    }
  }

  /**
   * Labels an issue or a pull request, with every label created first when the repository lacks
   * it. Safe to repeat: a label that exists, in the repository or on the issue, stays as it is.
   */
  async applyLabels(number: number, labels: readonly string[]): Promise<void> {
    for (const label of labels) await this.ensureLabel(label);
    await this.addLabels(number, labels);
  }

  /** The text of the comments on an issue or a pull request, the first hundred. */
  async comments(number: number): Promise<string[]> {
    const body = await this.#api.get(`${this.#repo}/issues/${number}/comments`, PAGE);
    return asRecords(body).map((comment) => asString(comment.body));
  }

  async comment(number: number, body: string): Promise<void> {
    await this.#api.send("POST", `${this.#repo}/issues/${number}/comments`, { body });
  }

  /**
   * Every comment on an issue or a pull request with its id, read page by page. GitHub lists
   * them by ascending id, so the oldest comes first.
   */
  async listComments(number: number): Promise<IssueComment[]> {
    const rows = await this.#pages(`${this.#repo}/issues/${number}/comments`);
    return rows.filter((row) => typeof row.id === "number").map(commentOf);
  }

  /** Replaces the text of a comment, which keeps its id. */
  async updateComment(id: number, body: string): Promise<void> {
    await this.#api.send("PATCH", `${this.#repo}/issues/comments/${id}`, { body });
  }
}

/** The work source of GitHub issues, as named in the configuration. */
export const GITHUB_ISSUES_SOURCE = "github-issues";

const ISSUE_ITEM_ID = /^github-issue-(\d+)$/;

/** The backlog item id of a GitHub issue. */
export function githubIssueItemId(issue: number): string {
  return `github-issue-${issue}`;
}

/** The number of the GitHub issue an item was made from; undefined for any other item. */
export function githubIssueNumber(item: BacklogItem): number | undefined {
  const match = item.source === GITHUB_ISSUES_SOURCE ? ISSUE_ITEM_ID.exec(item.id) : null;
  return match ? Number(match[1]) : undefined;
}

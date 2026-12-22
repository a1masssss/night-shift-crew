import type { GitHubClient, WorkflowRun } from "../github.ts";
import type { BacklogItem } from "../item.ts";
import { oneLine, type WorkSource } from "./source.ts";

/** The work source of failed CI runs, as named in the configuration. */
export const GITHUB_CI_SOURCE = "github-ci";

/** The part of the GitHub client the source reads; tests pass a fake. */
export type GitHubCiApi = Pick<GitHubClient, "defaultBranch" | "workflowRuns" | "workflowJobs">;

/** A broken default branch weighs as much as what a person asked for. */
const CI_PRIORITY = 1;

/** GitHub's conclusion of a run or a job that failed. */
const FAILURE = "failure";

/**
 * The backlog item id of a failed workflow: its workflow and its commit, and nothing of the run,
 * so a run that is started again on the same commit is the same item.
 */
export function githubCiItemId(run: Pick<WorkflowRun, "workflowId" | "headSha">): string {
  return `github-ci-${run.workflowId}-${run.headSha}`;
}

/** The runs of each workflow, in the order they were given. */
function runsByWorkflow(runs: readonly WorkflowRun[]): WorkflowRun[][] {
  const groups = new Map<number, WorkflowRun[]>();
  for (const run of runs) {
    groups.set(run.workflowId, [...(groups.get(run.workflowId) ?? []), run]);
  }
  return [...groups.values()];
}

/** The run created last. Of runs created at the same time, the first one given. */
function latestRun(runs: readonly WorkflowRun[]): WorkflowRun {
  return runs.reduce((latest, run) =>
    Date.parse(run.createdAt) > Date.parse(latest.createdAt) ? run : latest,
  );
}

/** A run that is not over, was cancelled or was skipped did not fail. */
function hasFailed(run: WorkflowRun): boolean {
  return run.status === "completed" && run.conclusion === FAILURE;
}

async function failedJobNames(github: GitHubCiApi, run: WorkflowRun): Promise<string[]> {
  const jobs = await github.workflowJobs(run.id);
  return jobs.filter((job) => job.conclusion === FAILURE).map((job) => oneLine(job.name));
}

export function githubCiItem(
  run: WorkflowRun,
  branch: string,
  failedJobs: readonly string[],
): BacklogItem {
  const workflow = oneLine(run.workflow) || `workflow ${run.workflowId}`;
  const jobs =
    failedJobs.length > 0
      ? `Failed jobs: ${failedJobs.join(", ")}`
      : "No failed jobs were reported.";
  return {
    id: githubCiItemId(run),
    source: GITHUB_CI_SOURCE,
    title: oneLine(`Fix the failed ${workflow} run on ${branch}`),
    detail: [
      `The latest GitHub Actions run of ${workflow} on ${branch} failed: ${run.url}`,
      `Commit: ${run.headSha}`,
      jobs,
    ].join("\n\n"),
    priority: CI_PRIORITY,
  };
}

export interface GitHubCiSourceOptions {
  readonly github: GitHubCiApi;
}

/**
 * The GitHub Actions workflows whose latest run on the default branch failed, one item for each,
 * with the jobs that failed.
 */
export function githubCiSource(options: GitHubCiSourceOptions): WorkSource {
  const { github } = options;
  return {
    name: GITHUB_CI_SOURCE,
    collect: async () => {
      const branch = await github.defaultBranch();
      const failed = runsByWorkflow(await github.workflowRuns(branch))
        .map(latestRun)
        .filter(hasFailed);
      return Promise.all(
        failed.map(async (run) => githubCiItem(run, branch, await failedJobNames(github, run))),
      );
    },
  };
}

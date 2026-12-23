import { type GitHubClient, githubIssueNumber } from "./github.ts";
import type { BacklogItem } from "./item.ts";
import type { PullRequestRef, StepLog } from "./steps.ts";

/** The part of the GitHub client an issue is closed with; tests pass a fake. */
export type IssueCloseApi = Pick<GitHubClient, "issueState" | "closeIssue" | "comment">;

export interface IssueCloseRequest {
  readonly github: IssueCloseApi;
  readonly item: BacklogItem;
  /** The pull request of the item, which was merged. */
  readonly pr: PullRequestRef;
  /** Writes the run log event of an issue that could not be read, closed or commented on. */
  readonly log?: StepLog;
}

/** What the crew says on an issue it closes: the pull request that was merged for it. */
export function issueClosedComment(pr: PullRequestRef): string {
  return `The Night Shift crew merged pull request #${pr.number} for this issue and closed it: ${pr.url}`;
}

/**
 * Sees to it that the GitHub issue a merged item came from is closed. The `Closes #<n>` of the
 * pull request closes it on GitHub's side as a rule; an issue that is still open is closed here,
 * with one comment that links the pull request. An item of any other source has no issue.
 *
 * Nothing is kept in memory or on disk: the state GitHub returns decides, read once and without
 * waiting, so the step can run again after a restart and a closed issue gets nothing more. The
 * issue is closed before the comment is written: a run killed between the two leaves a closed
 * issue without the comment, and never an issue with two. A call that fails is logged as
 * `pr.summary.failed`, with the issue named in the error, and the item stays merged.
 */
export async function closeIssueOfMergedItem(request: IssueCloseRequest): Promise<void> {
  const { github, item, pr } = request;
  const issue = githubIssueNumber(item);
  if (issue === undefined) return;
  try {
    if ((await github.issueState(issue)) !== "open") return;
    await github.closeIssue(issue);
    await github.comment(issue, issueClosedComment(pr));
  } catch (error) {
    request.log?.("pr.summary.failed", {
      item: item.id,
      role: "gatekeeper",
      detail: {
        pr: pr.number,
        error: `Closing issue #${issue} after the merge failed: ${String(error)}`,
      },
    });
  }
}

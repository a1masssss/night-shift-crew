import { NEEDS_HUMAN_LABEL } from "../gatekeeper.ts";
import {
  GITHUB_ISSUES_SOURCE,
  type GitHubClient,
  githubIssueItemId,
  type Issue,
} from "../github.ts";
import type { BacklogItem } from "../item.ts";
import { oneLine, type WorkSource } from "./source.ts";

/** The part of the GitHub client the source reads; tests pass a fake. */
export type GitHubIssuesApi = Pick<GitHubClient, "issues">;

/** The label that hands an issue to the crew. */
export const NIGHT_SHIFT_LABEL = "night-shift";

/** A person asked for it: before the routine findings of the same weight. */
const ISSUE_PRIORITY = 1;

const BODY_CHARS = 6000;

/**
 * Whether the issue carries the label the Gatekeeper puts on an issue the crew gave up on.
 * GitHub label names ignore case; a longer name such as `needs-human-review` is another label.
 */
export function isNeedsHuman(issue: Pick<Issue, "labels">): boolean {
  const gaveUp = NEEDS_HUMAN_LABEL.toLowerCase();
  return issue.labels.some((label) => label.toLowerCase() === gaveUp);
}

export function githubIssueItem(issue: Issue): BacklogItem {
  const body = issue.body.trim().slice(0, BODY_CHARS);
  return {
    id: githubIssueItemId(issue.number),
    source: GITHUB_ISSUES_SOURCE,
    title: oneLine(issue.title) || `GitHub issue #${issue.number}`,
    detail: [`GitHub issue #${issue.number}: ${issue.url}`, body]
      .filter((part) => part !== "")
      .join("\n\n"),
    priority: ISSUE_PRIORITY,
  };
}

export interface GitHubIssuesSourceOptions {
  readonly github: GitHubIssuesApi;
  /** @default "night-shift" */
  readonly label?: string;
}

/** The open GitHub issues labelled `night-shift`, except those already left for a human. */
export function githubIssuesSource(options: GitHubIssuesSourceOptions): WorkSource {
  return {
    name: GITHUB_ISSUES_SOURCE,
    collect: async () => {
      const issues = await options.github.issues(options.label ?? NIGHT_SHIFT_LABEL);
      return issues.filter((issue) => !isNeedsHuman(issue)).map(githubIssueItem);
    },
  };
}

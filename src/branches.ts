import type { GitHubClient, PullRequest } from "./github.ts";
import { HttpError } from "./http.ts";
import { type BacklogItem, BRANCH_PREFIX, itemBranch } from "./item.ts";
import type { StepLog } from "./steps.ts";

/** The part of the GitHub client a branch is deleted with; tests pass a fake. */
export type BranchDeleteApi = Pick<GitHubClient, "deleteBranch">;

/** The part of the GitHub client `cleanup-branches` uses; tests pass a fake. */
export type BranchCleanupApi = Pick<GitHubClient, "branches" | "pullRequests" | "deleteBranch">;

/** GitHub's answers to the delete of a branch that is not there: nothing is left to delete. */
export const ALREADY_GONE_STATUS: readonly number[] = [404, 422];

const ERROR_CHARS = 500;

/** How the delete of a remote branch ended; `reason` says why it failed. */
export type BranchDeletion =
  | { readonly branch: string; readonly status: "deleted" | "already-gone" }
  | { readonly branch: string; readonly status: "failed"; readonly reason: string };

/** What a failed request said, cut to a line's length. The client's errors carry no header. */
function failureReason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, ERROR_CHARS);
}

/**
 * Deletes a branch of the target repository on GitHub, with one request that is never repeated.
 * It never throws: a branch that is already gone (`ALREADY_GONE_STATUS`) is a success like one
 * that was deleted, and any other answer, a request that threw or one that ran out of time is a
 * failure with its reason.
 */
export async function deleteRemoteBranch(
  client: BranchDeleteApi,
  branch: string,
): Promise<BranchDeletion> {
  try {
    await client.deleteBranch(branch);
    return { branch, status: "deleted" };
  } catch (error) {
    if (error instanceof HttpError && ALREADY_GONE_STATUS.includes(error.status)) {
      return { branch, status: "already-gone" };
    }
    return { branch, status: "failed", reason: failureReason(error) };
  }
}

export interface ItemBranchRequest {
  readonly github: BranchDeleteApi;
  readonly item: BacklogItem;
  /** Writes the run log event of a branch that could not be deleted. */
  readonly log?: StepLog;
}

/**
 * Deletes the remote branch of an item that was merged or given up for a human: the one way both
 * outcomes do it. Housekeeping only, and it never throws: a delete that failed is logged as a
 * warning, `worktree.cleanup.failed` with the branch and the reason in its error, and the item
 * stays as the ledger holds it. `cleanup-branches` deletes a branch that stayed behind.
 */
export async function deleteItemBranch(request: ItemBranchRequest): Promise<BranchDeletion> {
  const { github, item } = request;
  const deletion = await deleteRemoteBranch(github, itemBranch(item.id));
  if (deletion.status === "failed") {
    request.log?.("worktree.cleanup.failed", {
      item: item.id,
      role: "supervisor",
      detail: { error: `Remote branch ${deletion.branch} not deleted: ${deletion.reason}` },
    });
  }
  return deletion;
}

/** Deletes the remote branch of an item that ended, as the supervisor asks for it. */
export type BranchRemover = (item: BacklogItem) => Promise<unknown>;

/** What `cleanup-branches` did with a branch, or with `--dry-run` would do. */
export type CleanupAction = "deleted" | "already-gone" | "would-delete" | "kept" | "failed";

/** One remote branch of the crew and what became of it. */
export interface BranchCleanup {
  readonly branch: string;
  readonly action: CleanupAction;
  /** Why the branch was kept, or why its delete failed. */
  readonly reason?: string;
}

export const NO_PULL_REQUEST = "no pull request";

/**
 * Why a branch is kept, undefined when it may be deleted: only a branch that has a pull request,
 * and none that is open, is deleted. A merged pull request is closed.
 */
export function keepReason(
  pulls: readonly Pick<PullRequest, "number" | "state">[],
): string | undefined {
  if (pulls.length === 0) return NO_PULL_REQUEST;
  const open = pulls.filter((pull) => pull.state === "open").map((pull) => `#${pull.number}`);
  return open.length === 0 ? undefined : `open pull request ${open.join(", ")}`;
}

/** A branch as the first pass leaves it: kept with its reason, or to be deleted. */
async function survey(client: BranchCleanupApi, branch: string): Promise<BranchCleanup> {
  const reason = keepReason(await client.pullRequests(branch));
  return reason === undefined
    ? { branch, action: "would-delete" }
    : { branch, action: "kept", reason };
}

/** The delete of a branch the first pass found no reason to keep. */
async function remove(client: BranchCleanupApi, branch: string): Promise<BranchCleanup> {
  const deletion = await deleteRemoteBranch(client, branch);
  if (deletion.status === "failed") return { branch, action: "failed", reason: deletion.reason };
  return { branch, action: deletion.status };
}

export interface CleanupOptions {
  /** True to only read: what would be deleted is listed, and no delete is sent. */
  readonly dryRun: boolean;
}

/**
 * Deletes the remote branches of the crew, the ones whose name starts with `night/`, that have a
 * pull request and none that is open (`keepReason`), and says what became of each, in the order
 * of their names. Everything is read before anything is deleted: a list that cannot be read
 * throws while the repository is as it was. A delete never throws (`deleteRemoteBranch`).
 */
export async function cleanupBranches(
  client: BranchCleanupApi,
  options: CleanupOptions,
): Promise<BranchCleanup[]> {
  const names = await client.branches(BRANCH_PREFIX);
  const branches = [...new Set(names)].sort((a, b) => a.localeCompare(b));
  const surveyed: BranchCleanup[] = [];
  for (const branch of branches) surveyed.push(await survey(client, branch));
  if (options.dryRun) return surveyed;
  const cleaned: BranchCleanup[] = [];
  for (const found of surveyed) {
    cleaned.push(found.action === "kept" ? found : await remove(client, found.branch));
  }
  return cleaned;
}

/** What a line of `cleanup-branches` calls each action. */
export const CLEANUP_LABELS: Readonly<Record<CleanupAction, string>> = {
  deleted: "deleted",
  "already-gone": "already gone",
  "would-delete": "would delete",
  kept: "kept",
  failed: "failed",
};

/** What `cleanup-branches` prints when the repository has no branch of the crew. */
export const NO_BRANCHES = `No remote branch starts with ${BRANCH_PREFIX}.`;

/** One line for a branch: its name, what became of it, and the reason when there is one. */
export function cleanupLine(cleanup: BranchCleanup): string {
  const reason = cleanup.reason === undefined ? "" : ` (${cleanup.reason})`;
  return `${cleanup.branch}: ${CLEANUP_LABELS[cleanup.action]}${reason}`;
}

/** The lines of `cleanup-branches`: one per branch, or one that says there is none. */
export function cleanupLines(cleaned: readonly BranchCleanup[]): string[] {
  return cleaned.length === 0 ? [NO_BRANCHES] : cleaned.map(cleanupLine);
}

/** True when a delete failed: what makes `cleanup-branches` exit with a failure. */
export function cleanupFailed(cleaned: readonly BranchCleanup[]): boolean {
  return cleaned.some((cleanup) => cleanup.action === "failed");
}

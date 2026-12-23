import { type CommandResult, outputTail, type RunCommand } from "./worktree.ts";

/** The remote and the branch every item is merged into. Fixed, and no configuration. */
export const MAIN_REMOTE = "origin";
export const MAIN_BRANCH = "main";
/** The remote-tracking ref the fetch brings up to date and the rebase goes onto. */
export const MAIN_REF = `${MAIN_REMOTE}/${MAIN_BRANCH}`;

const FETCH_TIMEOUT_MS = 5 * 60_000;
const GIT_TIMEOUT_MS = 120_000;

/** How a branch stands against the latest `origin/main` once `rebaseOntoMain` is done. */
export type RebaseResult =
  | { readonly status: "up-to-date"; readonly head: string }
  /** The branch moved: `previous` is the commit it was at, the one pushed before. */
  | { readonly status: "rebased"; readonly head: string; readonly previous: string }
  /** The rebase was aborted. The files that conflict, sorted. */
  | { readonly status: "conflict"; readonly files: readonly string[] };

/** Where `main` is fetched from, when the remote is not asked by its name alone. */
export interface FetchSource {
  /** The name or the URL of the remote. */
  readonly remote: string;
  /** Git options that go before `fetch`, such as the credential helper of the remote. */
  readonly args: readonly string[];
  /** Variables of the fetch alone, such as the token that helper reads. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface RebaseOptions {
  /** Runs git: a program and its arguments, never a line for a shell. */
  readonly run: RunCommand;
  /** @default the remote `origin`, with no option and no variable added */
  readonly fetch?: FetchSource;
}

const ORIGIN: FetchSource = { remote: MAIN_REMOTE, args: [] };

/** One worktree, and what runs git in it. */
interface Repo {
  readonly run: RunCommand;
  readonly worktree: string;
}

function git(repo: Repo, args: readonly string[]): Promise<CommandResult> {
  return repo.run("git", args, { cwd: repo.worktree, timeoutMs: GIT_TIMEOUT_MS });
}

/** The result of a git command that has to succeed; `what` names it in the error. */
function succeeded(repo: Repo, what: string, result: CommandResult): CommandResult {
  if (result.exitCode === 0) return result;
  throw new Error(`git ${what} failed in ${repo.worktree}: ${outputTail(result)}`);
}

/** Brings `origin/main` up to date, whatever fetch refspec the checkout is configured with. */
async function fetchMain(repo: Repo, from: FetchSource): Promise<void> {
  const refspec = `+refs/heads/${MAIN_BRANCH}:refs/remotes/${MAIN_REF}`;
  const fetched = await repo.run("git", [...from.args, "fetch", from.remote, refspec], {
    cwd: repo.worktree,
    timeoutMs: FETCH_TIMEOUT_MS,
    ...(from.env ? { env: from.env } : {}),
  });
  succeeded(repo, `fetch of ${MAIN_REF}`, fetched);
}

async function headOf(repo: Repo): Promise<string> {
  const head = succeeded(repo, "rev-parse HEAD", await git(repo, ["rev-parse", "HEAD"]));
  return head.stdout.trim();
}

function rebase(repo: Repo): Promise<CommandResult> {
  return git(repo, ["rebase", MAIN_REF]);
}

/** The files a stopped rebase left unmerged, sorted. Asked before the abort, which clears them. */
async function conflictFiles(repo: Repo): Promise<string[]> {
  const unmerged = await git(repo, ["diff", "--name-only", "--diff-filter=U"]);
  return unmerged.stdout
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .sort((a, b) => a.localeCompare(b));
}

function abortRebase(repo: Repo): Promise<CommandResult> {
  return git(repo, ["rebase", "--abort"]);
}

/**
 * What a rebase that did not finish comes to. The abort puts the branch and the worktree back
 * where they were. With no file in conflict the rebase failed for another reason, such as changes
 * that are not committed: that is an error, and there may be no rebase to abort.
 */
async function stopped(repo: Repo, failed: CommandResult): Promise<RebaseResult> {
  const files = await conflictFiles(repo);
  const aborted = await abortRebase(repo);
  if (files.length === 0) succeeded(repo, `rebase onto ${MAIN_REF}`, failed);
  succeeded(repo, "rebase --abort", aborted);
  return { status: "conflict", files };
}

/**
 * Fetches `main` from `origin` and rebases the branch checked out in the worktree onto it. A
 * conflict is a result, not an error: the rebase is aborted, so the branch is at the commit it was
 * at and the worktree is clean, and the files in conflict are returned. A fetch that fails, and a
 * rebase that fails for another reason than a conflict, reject.
 */
export async function rebaseOntoMain(
  worktree: string,
  options: RebaseOptions,
): Promise<RebaseResult> {
  const repo: Repo = { run: options.run, worktree };
  await fetchMain(repo, options.fetch ?? ORIGIN);
  const previous = await headOf(repo);
  const rebased = await rebase(repo);
  if (rebased.exitCode !== 0) return stopped(repo, rebased);
  const head = await headOf(repo);
  return head === previous ? { status: "up-to-date", head } : { status: "rebased", head, previous };
}

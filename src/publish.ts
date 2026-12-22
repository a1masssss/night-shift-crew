import { relative, resolve } from "node:path";
import { gitCredentialArgs, gitCredentialEnv } from "./gatekeeper.ts";
import { type CommandResult, outputTail, type RunCommand } from "./worktree.ts";

export const DEFAULT_PUBLISH_REMOTE = "origin";

const LOCAL_TIMEOUT_MS = 120_000;
const NETWORK_TIMEOUT_MS = 5 * 60_000;

export interface FilePublisherOptions {
  /** The checkout the file is committed in: the crew's own repository. */
  readonly repoPath: string;
  /** Runs git. */
  readonly run: RunCommand;
  /** Where the commit is pushed: a remote's name or URL. @default "origin" */
  readonly remote?: string;
  /** `GITHUB_TOKEN`, for an HTTPS remote: set in the environment of the pull and the push alone. */
  readonly token?: string;
}

/** Commits one file and pushes the commit. Throws, naming the git command, when one fails. */
export type PublishFile = (path: string, message: string) => Promise<void>;

/** A git command that did not succeed. */
export class GitError extends Error {
  constructor(step: string, result: CommandResult) {
    super(`git ${step} failed: ${outputTail(result) || `exit code ${result.exitCode}`}`);
    this.name = "GitError";
  }
}

/**
 * Commits a file of the checkout, such as the run log, on the branch that is checked out, and
 * pushes it. Only that file is committed, whatever else the checkout holds. The branch is rebased
 * on the remote first, because the pull requests the crew merges move it during the night.
 *
 * Safe to repeat: an unchanged file makes no commit, and a commit an earlier call could not push
 * goes out with the next one.
 */
export function createFilePublisher(options: FilePublisherOptions): PublishFile {
  const repo = resolve(options.repoPath);
  const remote = options.remote ?? DEFAULT_PUBLISH_REMOTE;
  const env = options.token === undefined ? undefined : gitCredentialEnv(options.token);

  const local = (args: readonly string[]) =>
    options.run("git", args, { cwd: repo, timeoutMs: LOCAL_TIMEOUT_MS });
  const network = (args: readonly string[]) =>
    options.run("git", [...gitCredentialArgs(), ...args], {
      cwd: repo,
      timeoutMs: NETWORK_TIMEOUT_MS,
      ...(env ? { env } : {}),
    });
  const must = async (step: string, running: Promise<CommandResult>) => {
    const result = await running;
    if (result.exitCode !== 0) throw new GitError(step, result);
    return result;
  };

  return async (path, message) => {
    const file = relative(repo, resolve(path));
    const head = await must("symbolic-ref", local(["symbolic-ref", "--short", "HEAD"]));
    const branch = head.stdout.trim();
    await must("add", local(["add", "--", file]));
    const status = await must("status", local(["status", "--porcelain", "--", file]));
    if (status.stdout.trim() !== "") {
      await must("commit", local(["commit", "-m", message, "--", file]));
    }
    const pulled = await network(["pull", "--rebase", "--autostash", remote, branch]);
    if (pulled.exitCode !== 0) {
      // A rebase that stopped half way must not be what the next command finds.
      await local(["rebase", "--abort"]);
      throw new GitError("pull", pulled);
    }
    await must("push", network(["push", remote, `HEAD:refs/heads/${branch}`]));
  };
}

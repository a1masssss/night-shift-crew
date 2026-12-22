import { existsSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Sandbox } from "@future-agi/omega-core";
import { type BacklogItem, itemBranch, itemSlug } from "./item.ts";

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions {
  /** Absolute path of the directory the command runs in. */
  readonly cwd: string;
  readonly timeoutMs?: number;
  /** Variables set for this command only, such as a credential one program needs. */
  readonly env?: Readonly<Record<string, string>>;
}

/** Runs a program and resolves with its exit code and output; tests pass a fake. */
export type RunCommand = (
  command: string,
  args: readonly string[],
  options: CommandOptions,
) => Promise<CommandResult>;

/** A `RunCommand` that runs each program in an Omega sandbox rooted at `root`. */
export function sandboxCommandRunner(sandbox: Sandbox, root: string): RunCommand {
  return async (command, args, options) => {
    const result = await sandbox.run({
      command,
      args: [...args],
      cwd: relative(resolve(root), resolve(options.cwd)) || ".",
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.env === undefined ? {} : { env: { ...options.env } }),
    });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  };
}

/** Where an item is implemented. */
export interface ItemWorkspace {
  readonly branch: string;
  /** Absolute path of the item's git worktree. */
  readonly worktree: string;
}

export interface CheckResult {
  readonly passed: boolean;
  /** The end of the check's output, enough to act on. */
  readonly output: string;
}

/** What the workflow needs from git and the local checks; tests pass a fake. */
export interface Workspace {
  /**
   * Makes sure the item's worktree exists on its branch, with its dependencies installed. Safe
   * to call again.
   */
  prepare(item: BacklogItem): Promise<ItemWorkspace>;
  /** Runs the local checks in a worktree. */
  check(worktree: string): Promise<CheckResult>;
  /**
   * Frees what a finished item's worktree holds. A merged item's worktree is removed. Any other
   * keeps its files for the human who takes it up, and loses only its installed dependencies.
   * The branch stays either way. Safe to call again.
   */
  release(item: BacklogItem, merged: boolean): Promise<void>;
}

export const DEFAULT_CHECK_COMMAND: readonly string[] = ["npm", "run", "check"];
export const DEFAULT_CHECK_TIMEOUT_MS = 15 * 60_000;
/** As in CI: the lockfile's versions exactly, and no install script runs unattended. */
export const DEFAULT_INSTALL_COMMAND: readonly string[] = [
  "npm",
  "ci",
  "--ignore-scripts",
  "--no-audit",
  "--no-fund",
];
export const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60_000;
/** What makes a worktree an npm project whose dependencies can be installed. */
export const LOCKFILE = "package-lock.json";
export const DEPENDENCIES_DIR = "node_modules";
/** npm writes this file when an install is complete: with it, `node_modules` is whole. */
export const INSTALL_MARKER = join(DEPENDENCIES_DIR, ".package-lock.json");
export const DEFAULT_BASE_REF = "origin/main";
const GIT_TIMEOUT_MS = 120_000;
const OUTPUT_TAIL_CHARS = 6000;

export interface GitWorkspaceOptions {
  /** The target repository's checkout. */
  readonly repoPath: string;
  /** Directory of the worktrees, `.nightshift/worktrees` in production. */
  readonly worktreesDir: string;
  readonly run: RunCommand;
  /** What a new branch starts from. @default "origin/main" */
  readonly baseRef?: string;
  /** The local checks, program first. @default npm run check */
  readonly checkCommand?: readonly string[];
  /** @default 15 minutes */
  readonly checkTimeoutMs?: number;
  /** Installs a worktree's dependencies, program first. @default npm ci --ignore-scripts */
  readonly installCommand?: readonly string[];
  /** @default 10 minutes */
  readonly installTimeoutMs?: number;
  /** Deletes what a killed `git worktree add` left behind; tests pass a fake. */
  readonly removeDir?: (path: string) => void;
  /** Whether a file is there; tests pass a fake. */
  readonly exists?: (path: string) => boolean;
}

/** The end of a command's output, standard output first. */
export function outputTail(result: CommandResult, chars: number = OUTPUT_TAIL_CHARS): string {
  const text = [result.stdout.trim(), result.stderr.trim()].filter((part) => part !== "");
  return text.join("\n").slice(-chars);
}

/**
 * One git worktree per item, on branch `night/<item-id>`. Both names come from the item id, so
 * the step that was running when the process died finds the same worktree when it runs again.
 * Each worktree has its own installed dependencies, which go when the item is finished.
 */
export class GitWorkspace implements Workspace {
  readonly #options: GitWorkspaceOptions;
  readonly #repo: string;

  constructor(options: GitWorkspaceOptions) {
    this.#options = options;
    this.#repo = resolve(options.repoPath);
  }

  pathFor(item: string): string {
    return resolve(this.#options.worktreesDir, itemSlug(item));
  }

  async prepare(item: BacklogItem): Promise<ItemWorkspace> {
    const workspace = { branch: itemBranch(item.id), worktree: this.pathFor(item.id) };
    if (!(await this.#isReady(workspace))) await this.#add(workspace);
    await this.#install(workspace.worktree);
    return workspace;
  }

  async release(item: BacklogItem, merged: boolean): Promise<void> {
    const worktree = this.pathFor(item.id);
    if (merged) await this.#clear(worktree);
    else this.#removeDir(join(worktree, DEPENDENCIES_DIR));
  }

  async #add(workspace: ItemWorkspace): Promise<void> {
    await this.#clear(workspace.worktree);
    const add = (await this.#branchExists(workspace.branch))
      ? ["worktree", "add", workspace.worktree, workspace.branch]
      : [
          "worktree",
          "add",
          "-b",
          workspace.branch,
          workspace.worktree,
          this.#options.baseRef ?? DEFAULT_BASE_REF,
        ];
    const added = await this.#git(add);
    if (added.exitCode !== 0) {
      throw new Error(`git worktree add failed for ${workspace.branch}: ${outputTail(added)}`);
    }
  }

  /**
   * Installs the worktree's own dependencies, unless they are whole already. The Coder then
   * finds `node_modules` where it looks for it, and an item that changes a dependency is checked
   * against that change. An install that was killed has no marker and runs again. One that
   * fails leaves no half-filled `node_modules`: the worktree then resolves the packages of the
   * checkout around it, and the item goes on.
   */
  async #install(worktree: string): Promise<void> {
    const exists = this.#options.exists ?? existsSync;
    if (!exists(join(worktree, LOCKFILE)) || exists(join(worktree, INSTALL_MARKER))) return;
    const [command = "npm", ...args] = this.#options.installCommand ?? DEFAULT_INSTALL_COMMAND;
    const installed = await this.#options.run(command, args, {
      cwd: worktree,
      timeoutMs: this.#options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
    });
    if (installed.exitCode !== 0) this.#removeDir(join(worktree, DEPENDENCIES_DIR));
  }

  #removeDir(path: string): void {
    (this.#options.removeDir ?? removeDirectory)(path);
  }

  async check(worktree: string): Promise<CheckResult> {
    const [command = "npm", ...args] = this.#options.checkCommand ?? DEFAULT_CHECK_COMMAND;
    const result = await this.#options.run(command, args, {
      cwd: worktree,
      timeoutMs: this.#options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
    });
    return { passed: result.exitCode === 0, output: outputTail(result) };
  }

  #git(args: readonly string[], cwd: string = this.#repo): Promise<CommandResult> {
    return this.#options.run("git", args, { cwd, timeoutMs: GIT_TIMEOUT_MS });
  }

  /**
   * True when the directory is a checkout of the item's branch. Git answers from inside the
   * directory: a missing one fails, and a leftover that is not a worktree names the branch of the
   * checkout around it.
   */
  async #isReady(workspace: ItemWorkspace): Promise<boolean> {
    const head = await this.#git(["-C", workspace.worktree, "symbolic-ref", "--short", "HEAD"]);
    return head.exitCode === 0 && head.stdout.trim() === workspace.branch;
  }

  /** Removes a half-made worktree, so `git worktree add` starts from nothing. */
  async #clear(worktree: string): Promise<void> {
    await this.#git(["worktree", "remove", "--force", worktree]);
    this.#removeDir(worktree);
    await this.#git(["worktree", "prune"]);
  }

  async #branchExists(branch: string): Promise<boolean> {
    const found = await this.#git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return found.exitCode === 0;
  }
}

function removeDirectory(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/** The default place of an item's worktree under a state directory. */
export function worktreesDirOf(stateDir: string): string {
  return join(stateDir, "worktrees");
}

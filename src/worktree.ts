import { existsSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Sandbox } from "@future-agi/omega-core";
import { type BacklogItem, BRANCH_PREFIX, itemBranch, itemSlug } from "./item.ts";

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
  /**
   * The commit the checks ran on: the head of the worktree, when git knew of no change besides it
   * as they started. Left out for a worktree with changes, and when git could not tell.
   */
  readonly sha?: string;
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
   * The files the item's branch changed against the base it started from, as git names them from
   * the root of the repository. Asked before `release`. Throws when git cannot say.
   */
  changedFiles(item: BacklogItem): Promise<string[]>;
  /**
   * Removes a finished item's worktree and its local branch, with whatever is left in them:
   * uncommitted changes and commits that were never merged go too. The remote branch and the
   * pull request are not touched. Safe to call again, from any state a kill left behind.
   */
  release(item: BacklogItem): Promise<void>;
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
  /** Told what a cleanup refused to remove or could not remove. @default nobody is told */
  readonly warn?: (message: string) => void;
}

/**
 * The branch and the worktree of an item, from its id alone: the one place both names are made,
 * for the step that creates them and for the cleanup that removes them.
 */
export function itemWorkspace(worktreesDir: string, id: string): ItemWorkspace {
  return { branch: itemBranch(id), worktree: resolve(worktreesDir, itemSlug(id)) };
}

/** True when the path is below the directory, and is not the directory itself. */
function isInside(dir: string, path: string): boolean {
  const below = relative(resolve(dir), resolve(path));
  return below !== "" && below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below);
}

/** The end of a command's output, standard output first. */
export function outputTail(result: CommandResult, chars: number = OUTPUT_TAIL_CHARS): string {
  const text = [result.stdout.trim(), result.stderr.trim()].filter((part) => part !== "");
  return text.join("\n").slice(-chars);
}

/**
 * One git worktree per item, on branch `night/<item-id>`. Both names come from the item id, so
 * the step that was running when the process died finds the same worktree when it runs again.
 * Each worktree has its own installed dependencies. Worktree and branch go when the item is
 * finished.
 */
export class GitWorkspace implements Workspace {
  readonly #options: GitWorkspaceOptions;
  readonly #repo: string;

  constructor(options: GitWorkspaceOptions) {
    this.#options = options;
    this.#repo = resolve(options.repoPath);
  }

  pathFor(item: string): string {
    return itemWorkspace(this.#options.worktreesDir, item).worktree;
  }

  async prepare(item: BacklogItem): Promise<ItemWorkspace> {
    const workspace = itemWorkspace(this.#options.worktreesDir, item.id);
    if (!(await this.#isReady(workspace))) await this.#add(workspace);
    await this.#install(workspace.worktree);
    return workspace;
  }

  async release(item: BacklogItem): Promise<void> {
    await this.remove(itemWorkspace(this.#options.worktreesDir, item.id));
  }

  /**
   * Removes one worktree and one local branch, by force: a given-up item may have uncommitted
   * changes, and a squash-merged branch looks unmerged to git. Anything that is not a directory
   * inside the worktrees directory on a branch of the crew is refused before git is asked. What
   * is gone already is skipped, and what cannot be removed is a warning, never an error.
   */
  async remove(workspace: ItemWorkspace): Promise<void> {
    if (!this.#isOwn(workspace)) {
      this.#options.warn?.(
        `Refused to remove ${workspace.worktree} and branch ${workspace.branch}: not an item's worktree and branch`,
      );
      return;
    }
    await this.#attempt(() => this.#removeWorktree(workspace.worktree));
    await this.#attempt(() => this.#removeBranch(workspace.branch));
  }

  #isOwn(workspace: ItemWorkspace): boolean {
    return (
      isInside(this.#options.worktreesDir, workspace.worktree) &&
      workspace.branch.startsWith(BRANCH_PREFIX) &&
      workspace.branch !== BRANCH_PREFIX
    );
  }

  /** One part of a cleanup: its failure is told and does not stop the part after it. */
  async #attempt(part: () => Promise<void>): Promise<void> {
    try {
      await part();
    } catch (error) {
      this.#options.warn?.(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Removes the directory and git's record of the worktree. `git worktree remove` fails when a
   * kill left only one of the two, so the directory is deleted and the record pruned after it:
   * the prune is what tells whether git could be asked at all.
   */
  async #removeWorktree(worktree: string): Promise<void> {
    const pruned = await this.#clear(worktree);
    if (pruned.exitCode !== 0) {
      throw new Error(`git worktree prune failed for ${worktree}: ${outputTail(pruned)}`);
    }
  }

  async #removeBranch(branch: string): Promise<void> {
    if (!(await this.#branchExists(branch))) return;
    const deleted = await this.#git(["branch", "-D", branch]);
    if (deleted.exitCode !== 0) {
      throw new Error(`git branch -D failed for ${branch}: ${outputTail(deleted)}`);
    }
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
    // Before the checks, which may leave files of their own behind: what they ran on is named.
    const sha = await this.#cleanHead(worktree);
    const [command = "npm", ...args] = this.#options.checkCommand ?? DEFAULT_CHECK_COMMAND;
    const result = await this.#options.run(command, args, {
      cwd: worktree,
      timeoutMs: this.#options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
    });
    return {
      passed: result.exitCode === 0,
      output: outputTail(result),
      ...(sha === undefined ? {} : { sha }),
    };
  }

  /**
   * The commit a worktree is at, when it is clean: `git status --porcelain` names no file, changed
   * or untracked. Undefined for a worktree with changes, whose state no commit names, and when git
   * cannot say.
   */
  async #cleanHead(worktree: string): Promise<string | undefined> {
    const status = await this.#git(["status", "--porcelain"], worktree);
    if (status.exitCode !== 0 || status.stdout.trim() !== "") return undefined;
    const head = await this.#git(["rev-parse", "HEAD"], worktree);
    const sha = head.stdout.trim();
    return head.exitCode === 0 && sha !== "" ? sha : undefined;
  }

  /**
   * Three dots: what the branch changed since it left the base, whatever was merged into the base
   * since, the squashed commit of this very branch included.
   */
  async changedFiles(item: BacklogItem): Promise<string[]> {
    const { branch } = itemWorkspace(this.#options.worktreesDir, item.id);
    const base = this.#options.baseRef ?? DEFAULT_BASE_REF;
    const diff = await this.#git(["diff", "--name-only", `${base}...${branch}`]);
    if (diff.exitCode !== 0) {
      throw new Error(`git diff failed for ${branch}: ${outputTail(diff)}`);
    }
    return diff.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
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

  /**
   * Removes a worktree in whatever state it is, half-made included, so `git worktree add` starts
   * from nothing. Resolves with what the prune answered. The prune deletes no files: it drops
   * git's record of worktrees whose directory is gone.
   */
  async #clear(worktree: string): Promise<CommandResult> {
    await this.#git(["worktree", "remove", "--force", worktree]);
    this.#removeDir(worktree);
    return this.#git(["worktree", "prune"]);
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

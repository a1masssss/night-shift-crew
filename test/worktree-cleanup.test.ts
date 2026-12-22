/**
 * The cleanup of a finished item against git itself, in a repository made for each test: what
 * the fake of `worktree.test.ts` cannot tell is whether git lets go of a dirty worktree, an
 * unmerged branch, and what a kill left half removed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { BacklogItem } from "../src/item.ts";
import { GitWorkspace, type RunCommand } from "../src/worktree.ts";
import { tempDir } from "./helpers.ts";

/** Git with no configuration but its own, and no repository but the one it is run in. */
function gitEnv(): NodeJS.ProcessEnv {
  const own = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
  return {
    ...Object.fromEntries(own),
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Night Shift",
    GIT_AUTHOR_EMAIL: "crew@nightshift.invalid",
    GIT_COMMITTER_NAME: "Night Shift",
    GIT_COMMITTER_EMAIL: "crew@nightshift.invalid",
  };
}

const run: RunCommand = async (command, args, options) => {
  const result = spawnSync(command, [...args], {
    cwd: options.cwd,
    env: gitEnv(),
    encoding: "utf8",
  });
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

function item(id: string): BacklogItem {
  return { id, source: "todo", title: `Item ${id}`, detail: "", priority: 1 };
}

const A = item("todo-a");
const B = item("todo-b");

/** A repository with one commit on `main`, and the workspace of a crew that works in it. */
async function repository(t: TestContext) {
  const repo = join(realpathSync(tempDir(t)), "repo");
  mkdirSync(repo);
  const warnings: string[] = [];
  const git = async (args: readonly string[], cwd: string = repo): Promise<string> => {
    const result = await run("git", args, { cwd });
    assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  await git(["init", "--quiet", "--initial-branch=main"]);
  await git(["commit", "--quiet", "--allow-empty", "-m", "Start"]);
  const worktreesDir = join(repo, ".nightshift", "worktrees");
  const workspace = new GitWorkspace({
    repoPath: repo,
    worktreesDir,
    run,
    baseRef: "main",
    warn: (message) => void warnings.push(message),
  });
  /** What git and the disk hold of the crew's work: the worktrees, then the branches. */
  const state = async () => ({
    dirs: existsSync(worktreesDir)
      ? [A, B].filter(({ id }) => existsSync(join(worktreesDir, id))).map(({ id }) => id)
      : [],
    worktrees: (await git(["worktree", "list", "--porcelain"]))
      .split("\n")
      .filter((line) => line.startsWith("worktree ") && line.includes(worktreesDir))
      .map((line) => line.slice(line.lastIndexOf("/") + 1)),
    branches: (await git(["branch", "--list", "--format=%(refname:short)", "night/*"]))
      .split("\n")
      .filter((line) => line !== ""),
  });
  return { repo, git, workspace, warnings, state };
}

const NOTHING = { dirs: [], worktrees: [], branches: [] };
const ONLY_B = { dirs: ["todo-b"], worktrees: ["todo-b"], branches: ["night/todo-b"] };

test("a finished item leaves no worktree and no branch, however often it is cleaned up", async (t) => {
  const { workspace, warnings, state } = await repository(t);
  await workspace.prepare(A);
  assert.deepEqual(await state(), {
    dirs: ["todo-a"],
    worktrees: ["todo-a"],
    branches: ["night/todo-a"],
  });

  await workspace.release(A);

  assert.deepEqual(await state(), NOTHING);

  await workspace.release(A);

  assert.deepEqual(await state(), NOTHING);
  assert.deepEqual(warnings, []);
});

test("uncommitted changes and unmerged commits do not keep a given-up item on disk", async (t) => {
  const { git, workspace, warnings, state } = await repository(t);
  const { worktree } = await workspace.prepare(A);
  writeFileSync(join(worktree, "committed.ts"), "export {};\n");
  await git(["add", "committed.ts"], worktree);
  await git(["commit", "--quiet", "-m", "Work nobody merged"], worktree);
  writeFileSync(join(worktree, "committed.ts"), "export const dirty = true;\n");
  writeFileSync(join(worktree, "untracked.ts"), "");

  await workspace.release(A);

  assert.deepEqual(await state(), NOTHING);
  assert.deepEqual(warnings, []);
});

test("cleaning up one item leaves the worktree and the branch of another as they were", async (t) => {
  const { git, workspace, warnings, state } = await repository(t);
  await workspace.prepare(A);
  const other = await workspace.prepare(B);
  writeFileSync(join(other.worktree, "in-flight.ts"), "half written");
  const head = await git(["rev-parse", "night/todo-b"]);

  await workspace.release(A);

  assert.deepEqual(await state(), ONLY_B);
  assert.equal(readFileSync(join(other.worktree, "in-flight.ts"), "utf8"), "half written");
  assert.equal(await git(["rev-parse", "night/todo-b"]), head);
  assert.equal(await git(["symbolic-ref", "--short", "HEAD"], other.worktree), "night/todo-b\n");
  assert.deepEqual(warnings, []);
});

test("a directory a kill deleted while git still lists the worktree does not keep the branch", async (t) => {
  const { workspace, warnings, state } = await repository(t);
  const { worktree } = await workspace.prepare(A);
  await workspace.prepare(B);
  rmSync(worktree, { recursive: true });
  assert.deepEqual((await state()).worktrees, ["todo-a", "todo-b"]);

  await workspace.release(A);

  assert.deepEqual(await state(), ONLY_B);
  assert.deepEqual(warnings, []);
});

test("a worktree git removed before the kill does not keep the branch", async (t) => {
  const { git, workspace, warnings, state } = await repository(t);
  const { worktree } = await workspace.prepare(A);
  await git(["worktree", "remove", "--force", worktree]);
  assert.deepEqual((await state()).branches, ["night/todo-a"]);

  await workspace.release(A);

  assert.deepEqual(await state(), NOTHING);
  assert.deepEqual(warnings, []);
});

test("a worktree whose branch is gone already is still removed", async (t) => {
  const { git, workspace, warnings, state } = await repository(t);
  await workspace.prepare(A);
  await git(["update-ref", "-d", "refs/heads/night/todo-a"]);
  assert.deepEqual(await state(), { dirs: ["todo-a"], worktrees: ["todo-a"], branches: [] });

  await workspace.release(A);

  assert.deepEqual(await state(), NOTHING);
  assert.deepEqual(warnings, []);
});

test("a worktree git has locked is a warning, and the item's branch stays with it", async (t) => {
  const { git, workspace, warnings, state } = await repository(t);
  const { worktree } = await workspace.prepare(A);
  await git(["worktree", "lock", worktree]);

  await workspace.release(A);

  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]), /^git branch -D failed for night\/todo-a: /);
  assert.deepEqual((await state()).branches, ["night/todo-a"]);
});

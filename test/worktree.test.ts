import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { Sandbox, SandboxRunCommand } from "@future-agi/omega-core";
import {
  type CommandResult,
  GitWorkspace,
  outputTail,
  sandboxCommandRunner,
  worktreesDirOf,
} from "../src/worktree.ts";
import { tempDir } from "./helpers.ts";

const ITEM = { id: "todo-1", source: "todo", title: "Handle it", detail: "", priority: 2 };

const REPO = resolve("/repo");
const WORKTREES = join(REPO, ".nightshift", "worktrees");
const WORKTREE = join(WORKTREES, "todo-1");

const OK: CommandResult = { exitCode: 0, stdout: "", stderr: "" };
const FAIL: CommandResult = { exitCode: 128, stdout: "", stderr: "fatal: no" };

const LOCKFILE = join(WORKTREE, "package-lock.json");
const MODULES = join(WORKTREE, "node_modules");
const MARKER = join(MODULES, ".package-lock.json");
const INSTALL = "npm ci --ignore-scripts --no-audit --no-fund";
const READY = { "symbolic-ref": { ...OK, stdout: "night/todo-1\n" } };

/**
 * A fake git and npm: answers each command line by the first matching rule, and logs it. Only
 * the paths in `files` exist.
 */
function fakeGit(rules: Record<string, CommandResult>, files: readonly string[] = []) {
  const calls: string[] = [];
  const cwds: string[] = [];
  const removed: string[] = [];
  const workspace = new GitWorkspace({
    repoPath: "/repo",
    worktreesDir: WORKTREES,
    removeDir: (path) => void removed.push(path),
    exists: (path) => files.includes(path),
    run: async (command, args, options) => {
      const line = [command, ...args].join(" ");
      calls.push(line);
      cwds.push(options.cwd);
      const rule = Object.keys(rules).find((key) => line.includes(key));
      return rule === undefined ? OK : (rules[rule] ?? OK);
    },
  });
  return { workspace, calls, cwds, removed };
}

test("a new item gets a worktree on a new branch from origin/main", async () => {
  const { workspace, calls, cwds, removed } = fakeGit({
    "symbolic-ref": FAIL,
    "rev-parse": { ...OK, exitCode: 1 },
  });

  const result = await workspace.prepare(ITEM);

  assert.deepEqual(result, { branch: "night/todo-1", worktree: WORKTREE });
  assert.deepEqual(calls, [
    `git -C ${WORKTREE} symbolic-ref --short HEAD`,
    `git worktree remove --force ${WORKTREE}`,
    "git worktree prune",
    "git rev-parse --verify --quiet refs/heads/night/todo-1",
    `git worktree add -b night/todo-1 ${WORKTREE} origin/main`,
  ]);
  assert.deepEqual(removed, [WORKTREE]);
  assert.deepEqual(new Set(cwds), new Set([REPO]));
});

test("a worktree that is already on the item's branch is reused untouched", async () => {
  const { workspace, calls, removed } = fakeGit({
    "symbolic-ref": { ...OK, stdout: "night/todo-1\n" },
  });

  assert.deepEqual(await workspace.prepare(ITEM), { branch: "night/todo-1", worktree: WORKTREE });
  assert.deepEqual(calls, [`git -C ${WORKTREE} symbolic-ref --short HEAD`]);
  assert.deepEqual(removed, []);
});

test("a leftover directory that is not the item's worktree is replaced", async () => {
  // Git answers from the checkout around the leftover: its branch, not the item's.
  const { workspace, calls, removed } = fakeGit({ "symbolic-ref": { ...OK, stdout: "main\n" } });

  await workspace.prepare(ITEM);

  assert.deepEqual(removed, [WORKTREE]);
  // The branch exists, with the commits of the run that was killed: it is checked out, not reset.
  assert.equal(calls.at(-1), `git worktree add ${WORKTREE} night/todo-1`);
});

test("what a killed git worktree add left on disk is deleted first", async (t) => {
  const worktreesDir = join(tempDir(t), "worktrees");
  const leftover = join(worktreesDir, "todo-1");
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, "half-written.ts"), "");
  const workspace = new GitWorkspace({
    repoPath: "/repo",
    worktreesDir,
    run: async (_command, args) => (args.includes("symbolic-ref") ? FAIL : OK),
  });

  await workspace.prepare(ITEM);

  assert.equal(existsSync(leftover), false);
  assert.equal(existsSync(worktreesDir), true);
});

test("a failed git worktree add is an error with git's words", async () => {
  const { workspace } = fakeGit({ "symbolic-ref": FAIL, "worktree add": FAIL });

  await assert.rejects(
    workspace.prepare(ITEM),
    /git worktree add failed for night\/todo-1: fatal: no/,
  );
});

test("a worktree with a lockfile gets its own dependencies, as CI installs them", async () => {
  const { workspace, calls, cwds, removed } = fakeGit(READY, [LOCKFILE]);

  await workspace.prepare(ITEM);

  assert.deepEqual(calls, [`git -C ${WORKTREE} symbolic-ref --short HEAD`, INSTALL]);
  assert.equal(cwds.at(-1), WORKTREE);
  assert.deepEqual(removed, []);
});

test("dependencies that are whole are not installed again", async () => {
  const { workspace, calls } = fakeGit(READY, [LOCKFILE, MARKER]);

  await workspace.prepare(ITEM);

  assert.deepEqual(calls, [`git -C ${WORKTREE} symbolic-ref --short HEAD`]);
});

test("a failed install leaves no half-filled node_modules and the item goes on", async () => {
  const { workspace, removed } = fakeGit({ ...READY, "npm ci": FAIL }, [LOCKFILE]);

  assert.deepEqual(await workspace.prepare(ITEM), { branch: "night/todo-1", worktree: WORKTREE });
  assert.deepEqual(removed, [MODULES]);
});

test("a merged item's worktree is removed", async () => {
  const { workspace, calls, removed } = fakeGit({});

  await workspace.release(ITEM, true);

  assert.deepEqual(calls, [`git worktree remove --force ${WORKTREE}`, "git worktree prune"]);
  assert.deepEqual(removed, [WORKTREE]);
});

test("an item that was not merged keeps its worktree and loses its dependencies", async () => {
  const { workspace, calls, removed } = fakeGit({});

  await workspace.release(ITEM, false);

  assert.deepEqual(calls, []);
  assert.deepEqual(removed, [MODULES]);
});

test("the worktree path comes from the item id alone", () => {
  const { workspace } = fakeGit({});

  assert.equal(workspace.pathFor("todo-1"), WORKTREE);
  assert.match(workspace.pathFor("../../etc"), /worktrees\/etc-[0-9a-f]{8}$/);
  assert.equal(worktreesDirOf(".nightshift"), join(".nightshift", "worktrees"));
});

test("check runs npm run check in the worktree", async () => {
  const { workspace, calls, cwds } = fakeGit({
    "npm run check": { exitCode: 0, stdout: "ok\n", stderr: "" },
  });

  assert.deepEqual(await workspace.check(WORKTREE), { passed: true, output: "ok" });
  assert.deepEqual(calls, ["npm run check"]);
  assert.deepEqual(cwds, [WORKTREE]);
});

test("a failed check reports the end of its output", async () => {
  const { workspace } = fakeGit({
    "npm run check": { exitCode: 1, stdout: "lint ok\n", stderr: "test/a.test.ts failed\n" },
  });

  assert.deepEqual(await workspace.check(WORKTREE), {
    passed: false,
    output: "lint ok\ntest/a.test.ts failed",
  });
  assert.equal(outputTail({ exitCode: 1, stdout: "abcdef", stderr: "" }, 3), "def");
});

test("the check and install commands can be configured", async () => {
  const calls: string[] = [];
  const workspace = new GitWorkspace({
    repoPath: "/repo",
    worktreesDir: WORKTREES,
    checkCommand: ["make", "check"],
    checkTimeoutMs: 5,
    installCommand: ["make", "deps"],
    installTimeoutMs: 7,
    exists: (path) => path === LOCKFILE,
    run: async (command, args, options) => {
      calls.push(`${command} ${args.join(" ")} ${options.timeoutMs}`);
      return { ...OK, stdout: "night/todo-1\n" };
    },
  });

  await workspace.check(WORKTREE);
  await workspace.prepare(ITEM);

  assert.deepEqual(calls.toSpliced(1, 1), ["make check 5", "make deps 7"]);
});

test("the sandbox runner runs each command in the sandbox, relative to its root", async () => {
  const commands: SandboxRunCommand[] = [];
  const sandbox = {
    mode: "local",
    run: async (command: SandboxRunCommand) => {
      commands.push(command);
      return { exitCode: 3, stdout: "out", stderr: "err", timedOut: false };
    },
  } as unknown as Sandbox;
  const run = sandboxCommandRunner(sandbox, "/repo");

  const result = await run("git", ["status"], { cwd: WORKTREE, timeoutMs: 9 });
  await run("git", ["status"], { cwd: "/repo" });
  await run("git", ["push"], { cwd: "/repo", env: { GIT_TERMINAL_PROMPT: "0" } });

  assert.deepEqual(result, { exitCode: 3, stdout: "out", stderr: "err" });
  assert.deepEqual(commands, [
    {
      command: "git",
      args: ["status"],
      cwd: join(".nightshift", "worktrees", "todo-1"),
      timeoutMs: 9,
    },
    { command: "git", args: ["status"], cwd: "." },
    // Variables of one command go to that command alone.
    { command: "git", args: ["push"], cwd: ".", env: { GIT_TERMINAL_PROMPT: "0" } },
  ]);
});

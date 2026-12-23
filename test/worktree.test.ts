import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { Sandbox, SandboxRunCommand } from "@future-agi/omega-core";
import {
  type CommandResult,
  GitWorkspace,
  itemWorkspace,
  outputTail,
  sandboxCommandRunner,
  worktreesDirOf,
} from "../src/worktree.ts";
import { tempDir } from "./helpers.ts";

const ITEM = { id: "todo-1", source: "todo", title: "Handle it", detail: "", priority: 2 };

const REPO = resolve("/repo");
const WORKTREES = join(REPO, ".nightshift", "worktrees");
const WORKTREE = join(WORKTREES, "todo-1");

const SHA = "abc1234def5678";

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
  const warnings: string[] = [];
  const workspace = new GitWorkspace({
    repoPath: "/repo",
    worktreesDir: WORKTREES,
    removeDir: (path) => void removed.push(path),
    exists: (path) => files.includes(path),
    warn: (message) => void warnings.push(message),
    run: async (command, args, options) => {
      const line = [command, ...args].join(" ");
      calls.push(line);
      cwds.push(options.cwd);
      const rule = Object.keys(rules).find((key) => line.includes(key));
      return rule === undefined ? OK : (rules[rule] ?? OK);
    },
  });
  return { workspace, calls, cwds, removed, warnings };
}

/** What a cleanup of the item asks of git, in order, while its branch is there. */
const CLEANUP = [
  `git worktree remove --force ${WORKTREE}`,
  "git worktree prune",
  "git rev-parse --verify --quiet refs/heads/night/todo-1",
  "git branch -D night/todo-1",
];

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

test("the changed files of an item are those of its branch since it left the base", async () => {
  const stdout = "src/list.ts\n\ntest/list.test.ts\r\n \ndocs/a file.md\n";
  const { workspace, calls, cwds } = fakeGit({ "diff --name-only": { ...OK, stdout } });

  const files = await workspace.changedFiles(ITEM);

  // The paths as git prints them, without the blank lines.
  assert.deepEqual(files, ["src/list.ts", "test/list.test.ts", "docs/a file.md"]);
  assert.deepEqual(calls, ["git diff --name-only origin/main...night/todo-1"]);
  assert.deepEqual(cwds, [REPO]);
});

test("a branch that changed nothing has no changed files", async () => {
  const { workspace } = fakeGit({});

  assert.deepEqual(await workspace.changedFiles(ITEM), []);
});

test("the changed files are asked against the configured base", async () => {
  const calls: string[] = [];
  const workspace = new GitWorkspace({
    repoPath: "/repo",
    worktreesDir: WORKTREES,
    baseRef: "origin/release",
    run: async (command, args) => {
      calls.push([command, ...args].join(" "));
      return OK;
    },
  });

  await workspace.changedFiles(ITEM);

  assert.deepEqual(calls, ["git diff --name-only origin/release...night/todo-1"]);
});

test("a git diff that fails is an error with git's words", async () => {
  const { workspace } = fakeGit({ "diff --name-only": FAIL });

  await assert.rejects(
    workspace.changedFiles(ITEM),
    /git diff failed for night\/todo-1: fatal: no/,
  );
});

test("a finished item's worktree and local branch are removed by force", async () => {
  const { workspace, calls, cwds, removed, warnings } = fakeGit({});

  await workspace.release(ITEM);

  // One path and one branch, the item's own: no pattern, and no other name.
  assert.deepEqual(calls, CLEANUP);
  assert.deepEqual(removed, [WORKTREE]);
  assert.deepEqual(new Set(cwds), new Set([REPO]));
  assert.deepEqual(warnings, []);
});

test("a cleanup that finds the branch gone already asks for nothing more", async () => {
  const { workspace, calls, removed, warnings } = fakeGit({
    "worktree remove": FAIL,
    "rev-parse": { ...OK, exitCode: 1 },
  });

  await workspace.release(ITEM);
  await workspace.release(ITEM);

  // Git refuses to remove a worktree it does not know: that is the state a repeat finds.
  assert.deepEqual(calls, [...CLEANUP.slice(0, 3), ...CLEANUP.slice(0, 3)]);
  assert.deepEqual(removed, [WORKTREE, WORKTREE]);
  assert.deepEqual(warnings, []);
});

test("a path outside the worktrees directory or a branch of somebody else is refused", async () => {
  const { workspace, calls, removed, warnings } = fakeGit({});
  const refused = [
    { branch: "main", worktree: WORKTREE },
    { branch: "feature/night/todo-1", worktree: WORKTREE },
    { branch: "night/", worktree: WORKTREE },
    { branch: "night/todo-1", worktree: join(WORKTREES, "..", "todo-1") },
    { branch: "night/todo-1", worktree: join(WORKTREES, "todo-1", "..", "..", "..") },
    { branch: "night/todo-1", worktree: `${WORKTREES}-old/todo-1` },
    { branch: "night/todo-1", worktree: WORKTREES },
    { branch: "night/todo-1", worktree: REPO },
  ];

  for (const workspaceOfNobody of refused) await workspace.remove(workspaceOfNobody);

  assert.deepEqual(calls, []);
  assert.deepEqual(removed, []);
  assert.equal(warnings.length, refused.length);
  assert.equal(
    warnings[0],
    `Refused to remove ${WORKTREE} and branch main: not an item's worktree and branch`,
  );
});

test("an item id that climbs out of the worktrees directory is cleaned up inside it", async () => {
  const { workspace, calls, removed, warnings } = fakeGit({});

  await workspace.release({ ...ITEM, id: "../../etc" });

  const [path = ""] = removed;
  assert.match(path, /worktrees\/etc-[0-9a-f]{8}$/);
  assert.equal(path, workspace.pathFor("../../etc"));
  assert.equal(calls[0], `git worktree remove --force ${path}`);
  assert.match(String(calls.at(-1)), /^git branch -D night\/etc-[0-9a-f]{8}$/);
  assert.deepEqual(warnings, []);
});

test("a branch that git cannot delete is a warning, not an error", async () => {
  const { workspace, calls, warnings } = fakeGit({ "branch -D": FAIL });

  await workspace.release(ITEM);

  assert.deepEqual(calls, CLEANUP);
  assert.deepEqual(warnings, ["git branch -D failed for night/todo-1: fatal: no"]);
});

test("a worktree that git cannot prune is a warning, and the branch is still tried", async () => {
  const { workspace, calls, removed, warnings } = fakeGit({ "worktree prune": FAIL });

  await workspace.release(ITEM);

  assert.deepEqual(calls, CLEANUP);
  assert.deepEqual(removed, [WORKTREE]);
  assert.deepEqual(warnings, [`git worktree prune failed for ${WORKTREE}: fatal: no`]);
});

test("a cleanup whose commands cannot even be run does not throw", async () => {
  const warnings: unknown[] = [];
  const failures: unknown[] = [new Error("spawn git ENOENT"), "no sandbox"];
  const workspace = new GitWorkspace({
    repoPath: "/repo",
    worktreesDir: WORKTREES,
    removeDir: () => {},
    warn: (message) => void warnings.push(message),
    run: async () => {
      throw failures.shift();
    },
  });

  await workspace.release(ITEM);

  assert.deepEqual(warnings, ["spawn git ENOENT", "no sandbox"]);
});

test("a cleanup with nobody to warn stays silent", async () => {
  const workspace = new GitWorkspace({
    repoPath: "/repo",
    worktreesDir: WORKTREES,
    removeDir: () => {},
    run: async () => FAIL,
  });

  await assert.doesNotReject(workspace.release(ITEM));
  await assert.doesNotReject(workspace.remove({ branch: "main", worktree: WORKTREE }));
});

test("the worktree path and the branch come from the item id alone", () => {
  const { workspace } = fakeGit({});

  assert.equal(workspace.pathFor("todo-1"), WORKTREE);
  assert.match(workspace.pathFor("../../etc"), /worktrees\/etc-[0-9a-f]{8}$/);
  assert.equal(worktreesDirOf(".nightshift"), join(".nightshift", "worktrees"));
  assert.deepEqual(itemWorkspace(WORKTREES, "todo-1"), {
    branch: "night/todo-1",
    worktree: WORKTREE,
  });
});

test("check runs npm run check in the worktree", async () => {
  const { workspace, calls, cwds } = fakeGit({
    "npm run check": { exitCode: 0, stdout: "ok\n", stderr: "" },
  });

  // The fake git names no commit: the result has none.
  assert.deepEqual(await workspace.check(WORKTREE), { passed: true, output: "ok" });
  assert.deepEqual(calls, ["git status --porcelain", "git rev-parse HEAD", "npm run check"]);
  assert.deepEqual(cwds, [WORKTREE, WORKTREE, WORKTREE]);
});

test("check names the commit of a clean worktree, read before the checks run", async () => {
  const { workspace, calls } = fakeGit({
    "rev-parse HEAD": { ...OK, stdout: `${SHA}\n` },
    "npm run check": { exitCode: 1, stdout: "", stderr: "1 test failed\n" },
  });

  assert.deepEqual(await workspace.check(WORKTREE), {
    passed: false,
    output: "1 test failed",
    sha: SHA,
  });
  assert.deepEqual(calls, ["git status --porcelain", "git rev-parse HEAD", "npm run check"]);
});

test("check names no commit for a worktree with changes, tracked or not", async () => {
  const head = { "rev-parse HEAD": { ...OK, stdout: `${SHA}\n` } };
  const changed = fakeGit({ ...head, "status --porcelain": { ...OK, stdout: " M src/list.ts\n" } });
  const untracked = fakeGit({ ...head, "status --porcelain": { ...OK, stdout: "?? notes.txt\n" } });

  for (const { workspace, calls } of [changed, untracked]) {
    assert.deepEqual(await workspace.check(WORKTREE), { passed: true, output: "" });
    // No commit names what the checks ran on, so git is not asked for one.
    assert.deepEqual(calls, ["git status --porcelain", "npm run check"]);
  }
});

test("check names no commit when git cannot tell", async () => {
  const noStatus = fakeGit({ "status --porcelain": FAIL });
  const noHead = fakeGit({ "rev-parse HEAD": FAIL });

  for (const { workspace } of [noStatus, noHead]) {
    assert.deepEqual(await workspace.check(WORKTREE), { passed: true, output: "" });
  }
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

  // Around them git is asked for the state of the worktree, then for its branch.
  assert.deepEqual(calls.toSpliced(2, 1).slice(1), ["make check 5", "make deps 7"]);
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

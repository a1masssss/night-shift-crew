import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { localCommandRunner } from "../src/crew.ts";
import { MAIN_BRANCH, MAIN_REF, MAIN_REMOTE, rebaseOntoMain } from "../src/rebase.ts";
import type { CommandOptions, RunCommand } from "../src/worktree.ts";

const BRANCH = "night/todo-1";

/** A bare origin, the worktree of an item cloned from it, and a second clone that moves `main`. */
interface Repos {
  /** Runs programs the way the crew does, in a sandbox rooted above the three repositories. */
  readonly run: RunCommand;
  readonly origin: string;
  /** The clone whose branch is rebased: the worktree of the item. */
  readonly worktree: string;
  /** Runs git in a repository and returns what it printed; fails the test when git fails. */
  git(cwd: string, ...args: string[]): Promise<string>;
  /** Commits the files to `main` in the second clone, and the origin takes the commit. */
  advanceMain(files: Record<string, string>): Promise<void>;
}

/**
 * Real repositories under a temporary directory that goes when the test ends: `main` has
 * `a.txt`, `b.txt` and `c.txt`, and the item's branch changes `a.txt` and `b.txt` on top of it.
 */
async function repos(t: TestContext): Promise<Repos> {
  const root = await mkdtemp(join(tmpdir(), "nightshift-rebase-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = localCommandRunner(root);
  const [origin, upstream, worktree] = ["origin.git", "upstream", "worktree"].map((name) =>
    join(root, name),
  ) as [string, string, string];
  const git = async (cwd: string, ...args: string[]) => {
    const result = await run("git", args, { cwd });
    assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const init = async (path: string, ...flags: string[]) => {
    await mkdir(path);
    await git(path, "init", "--quiet", `--initial-branch=${MAIN_BRANCH}`, ...flags);
    await git(path, "config", "user.name", "Night Shift");
    await git(path, "config", "user.email", "crew@nightshift.example");
    await git(path, "config", "commit.gpgsign", "false");
  };
  const commit = async (cwd: string, files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) await writeFile(join(cwd, name), content);
    await git(cwd, "add", "--all");
    await git(cwd, "commit", "--quiet", "-m", `Change ${Object.keys(files).join(", ")}`);
  };
  // The origin fetches the commit, where a push would hand it over: a push into a repository on
  // the same disk moves files between directories, which a sandboxed test run may not do.
  const advanceMain = async (files: Record<string, string>) => {
    await commit(upstream, files);
    const main = `refs/heads/${MAIN_BRANCH}`;
    await git(origin, "fetch", "--quiet", upstream, `+${main}:${main}`);
  };
  await init(origin, "--bare");
  await init(upstream);
  await init(worktree);
  await git(worktree, "remote", "add", MAIN_REMOTE, origin);
  await advanceMain({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
  await git(worktree, "fetch", "--quiet", MAIN_REMOTE);
  await git(worktree, "checkout", "--quiet", "-b", BRANCH, MAIN_REF);
  await commit(worktree, { "a.txt": "a of the item\n", "b.txt": "b of the item\n" });
  return { run, origin, worktree, git, advanceMain };
}

/** True while git has a rebase of the worktree in progress. */
function rebasing(worktree: string): boolean {
  return ["rebase-merge", "rebase-apply"].some((dir) => existsSync(join(worktree, ".git", dir)));
}

test("a branch on top of origin/main is up to date and does not move", async (t) => {
  const { run, worktree, git } = await repos(t);
  const head = await git(worktree, "rev-parse", "HEAD");

  const result = await rebaseOntoMain(worktree, { run });

  assert.deepEqual(result, { status: "up-to-date", head });
  assert.equal(await git(worktree, "rev-parse", "HEAD"), head);
});

test("a branch behind origin/main is rebased onto the commit the fetch brought", async (t) => {
  const { run, worktree, git, advanceMain } = await repos(t);
  const previous = await git(worktree, "rev-parse", "HEAD");
  await advanceMain({ "c.txt": "c of main\n" });

  const result = await rebaseOntoMain(worktree, { run });

  const head = await git(worktree, "rev-parse", "HEAD");
  assert.notEqual(head, previous);
  assert.deepEqual(result, { status: "rebased", head, previous });
  // The branch holds the new commit of main, which only the fetch could have brought.
  assert.equal(
    await git(worktree, "rev-parse", "HEAD~1"),
    await git(worktree, "rev-parse", MAIN_REF),
  );
  assert.equal(await git(worktree, "show", "HEAD:c.txt"), "c of main");
  assert.equal(await git(worktree, "show", "HEAD:a.txt"), "a of the item");
  assert.equal(await git(worktree, "symbolic-ref", "--short", "HEAD"), BRANCH);
});

test("a conflict is aborted and names its file, with the worktree as it was", async (t) => {
  const { run, worktree, git, advanceMain } = await repos(t);
  const head = await git(worktree, "rev-parse", "HEAD");
  await advanceMain({ "a.txt": "a of main\n" });

  const result = await rebaseOntoMain(worktree, { run });

  assert.deepEqual(result, { status: "conflict", files: ["a.txt"] });
  assert.equal(rebasing(worktree), false);
  assert.equal(await git(worktree, "status", "--porcelain"), "");
  assert.equal(await git(worktree, "rev-parse", "HEAD"), head);
  assert.equal(await git(worktree, "symbolic-ref", "--short", "HEAD"), BRANCH);
});

test("every file in conflict is listed, in sorted order", async (t) => {
  const { run, worktree, git, advanceMain } = await repos(t);
  await advanceMain({ "b.txt": "b of main\n", "a.txt": "a of main\n", "c.txt": "c of main\n" });

  const result = await rebaseOntoMain(worktree, { run });

  assert.deepEqual(result, { status: "conflict", files: ["a.txt", "b.txt"] });
  assert.equal(await git(worktree, "status", "--porcelain"), "");
});

test("a fetch that fails rejects and is no conflict", async (t) => {
  const { run, origin, worktree, git, advanceMain } = await repos(t);
  const head = await git(worktree, "rev-parse", "HEAD");
  await advanceMain({ "a.txt": "a of main\n" });
  await git(worktree, "remote", "set-url", MAIN_REMOTE, `${origin}.missing`);

  await assert.rejects(
    rebaseOntoMain(worktree, { run }),
    /^Error: git fetch of origin\/main failed in .*worktree: /,
  );

  // Nothing was rebased onto the main the clone knew before.
  assert.equal(await git(worktree, "rev-parse", "HEAD"), head);
  assert.equal(rebasing(worktree), false);
});

test("main is fetched from the source it is given, with its options and variables", async (t) => {
  const { run, origin, worktree, git, advanceMain } = await repos(t);
  await advanceMain({ "c.txt": "c of main\n" });
  // The remote named origin is of no use: the fetch has to go to the URL it is handed.
  await git(worktree, "remote", "set-url", MAIN_REMOTE, `${origin}.missing`);
  const fetches: { args: readonly string[]; options: CommandOptions }[] = [];
  const spy: RunCommand = (command, args, options) => {
    if (args.includes("fetch")) fetches.push({ args, options });
    return run(command, args, options);
  };
  const fetch = {
    remote: origin,
    args: ["-c", "fetch.prune=false"],
    env: { GIT_TERMINAL_PROMPT: "0" },
  };

  const result = await rebaseOntoMain(worktree, { run: spy, fetch });

  assert.equal(result.status, "rebased");
  assert.equal(await git(worktree, "show", "HEAD:c.txt"), "c of main");
  assert.deepEqual(fetches, [
    {
      args: [...fetch.args, "fetch", origin, "+refs/heads/main:refs/remotes/origin/main"],
      options: { cwd: worktree, timeoutMs: 300_000, env: fetch.env },
    },
  ]);
});

test("a rebase that fails without a conflict rejects and is no conflict", async (t) => {
  const { run, worktree, git, advanceMain } = await repos(t);
  const head = await git(worktree, "rev-parse", "HEAD");
  await advanceMain({ "c.txt": "c of main\n" });
  // A change that is not committed: git refuses to start the rebase.
  await writeFile(join(worktree, "a.txt"), "a that was never committed\n");

  await assert.rejects(
    rebaseOntoMain(worktree, { run }),
    /^Error: git rebase onto origin\/main failed in .*worktree: /,
  );

  assert.equal(await git(worktree, "rev-parse", "HEAD"), head);
  assert.equal(await git(worktree, "status", "--porcelain"), "M a.txt");
  assert.equal(rebasing(worktree), false);
});

test("a conflict whose rebase cannot be aborted rejects", async (t) => {
  const { run, worktree, advanceMain } = await repos(t);
  await advanceMain({ "a.txt": "a of main\n" });
  const stuck: RunCommand = async (command, args, options) =>
    args.includes("--abort")
      ? { exitCode: 128, stdout: "", stderr: "fatal: could not move back" }
      : run(command, args, options);

  await assert.rejects(
    rebaseOntoMain(worktree, { run: stuck }),
    /^Error: git rebase --abort failed in .*worktree: fatal: could not move back$/,
  );
});

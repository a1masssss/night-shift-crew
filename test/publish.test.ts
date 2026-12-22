import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { gitCredentialArgs } from "../src/gatekeeper.ts";
import { createFilePublisher, GitError } from "../src/publish.ts";
import type { CommandOptions, CommandResult } from "../src/worktree.ts";

const REPO = resolve("/crew");
const LOG = "runs/night-1.jsonl";
/** The file as the supervisor names it: a path of its own, not one inside the checkout. */
const FILE = resolve(REPO, LOG);
const OK: CommandResult = { exitCode: 0, stdout: "", stderr: "" };
const CREDENTIAL = gitCredentialArgs().join(" ");

/** A fake git: answers each command line by the first matching rule, and logs it. */
function fakeGit(rules: Record<string, CommandResult> = {}, token?: string) {
  const calls: string[] = [];
  const options: CommandOptions[] = [];
  const publish = createFilePublisher({
    repoPath: "/crew",
    ...(token === undefined ? {} : { token }),
    run: async (command, args, given) => {
      const line = [command, ...args].join(" ").replace(CREDENTIAL, "<credential>");
      calls.push(line);
      options.push(given);
      const rule = Object.keys(rules).find((key) => line.includes(key));
      return rule === undefined ? OK : (rules[rule] ?? OK);
    },
  });
  return { publish, calls, options };
}

const ON_MAIN = { "symbolic-ref": { ...OK, stdout: "main\n" } };
const CHANGED = { ...ON_MAIN, "status --porcelain": { ...OK, stdout: `A  ${LOG}\n` } };

test("a changed file is committed alone, rebased on the remote and pushed", async () => {
  const { publish, calls, options } = fakeGit(CHANGED, "t0ken-value");

  await publish(FILE, "Log night shift run night-1");

  assert.deepEqual(calls, [
    "git symbolic-ref --short HEAD",
    `git add -- ${LOG}`,
    `git status --porcelain -- ${LOG}`,
    `git commit -m Log night shift run night-1 -- ${LOG}`,
    "git <credential> pull --rebase --autostash origin main",
    "git <credential> push origin HEAD:refs/heads/main",
  ]);
  assert.deepEqual(new Set(options.map((given) => given.cwd)), new Set([REPO]));
  // The token reaches the pull and the push alone, through their environment.
  assert.deepEqual(
    options.map((given) => given.env?.GITHUB_TOKEN),
    [undefined, undefined, undefined, undefined, "t0ken-value", "t0ken-value"],
  );
  assert.ok(!calls.join("\n").includes("t0ken-value"));
});

test("an unchanged file makes no commit, and what was not pushed before still goes out", async () => {
  const { publish, calls, options } = fakeGit(ON_MAIN);

  await publish(FILE, "Log night shift run night-1");

  assert.deepEqual(calls.slice(2), [
    `git status --porcelain -- ${LOG}`,
    "git <credential> pull --rebase --autostash origin main",
    "git <credential> push origin HEAD:refs/heads/main",
  ]);
  assert.equal(options.at(-1)?.env, undefined);
});

test("a pull that fails is undone and reported with what git said", async () => {
  const { publish, calls } = fakeGit({
    ...CHANGED,
    "pull --rebase": { exitCode: 1, stdout: "", stderr: "CONFLICT (content)" },
  });

  await assert.rejects(publish(FILE, "Log"), (error: unknown) => {
    assert.ok(error instanceof GitError);
    assert.equal(error.message, "git pull failed: CONFLICT (content)");
    return true;
  });
  assert.equal(calls.at(-1), "git rebase --abort");
  assert.ok(!calls.some((line) => line.includes(" push ")));
});

test("each failing git command is named", async () => {
  const failed = { exitCode: 128, stdout: "", stderr: "" };
  const cases: [string, Record<string, CommandResult>][] = [
    ["symbolic-ref", { "symbolic-ref": failed }],
    ["add", { ...ON_MAIN, "git add": failed }],
    ["commit", { ...CHANGED, "git commit": failed }],
    ["push", { ...ON_MAIN, " push ": failed }],
  ];

  for (const [step, rules] of cases) {
    await assert.rejects(
      fakeGit(rules).publish(FILE, "Log"),
      new GitError(step, failed),
      `git ${step} failed: exit code 128`,
    );
  }
  assert.equal(new GitError("add", failed).message, "git add failed: exit code 128");
});

test("the commit can go to another remote", async () => {
  const calls: string[] = [];
  const publish = createFilePublisher({
    repoPath: "/crew",
    remote: "https://github.com/acme/app.git",
    run: async (_command, args) => {
      calls.push(args.slice(4).join(" "));
      return { ...OK, stdout: "main\n" };
    },
  });

  await publish(FILE, "Log");

  assert.deepEqual(calls.slice(-2), [
    "pull --rebase --autostash https://github.com/acme/app.git main",
    "push https://github.com/acme/app.git HEAD:refs/heads/main",
  ]);
});

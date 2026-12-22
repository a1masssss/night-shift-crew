import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_OMEGA_MODEL, parseConfig } from "../src/config.ts";
import {
  createCrew,
  fetchBaseArgs,
  localCommandRunner,
  RUNS_DIR,
  STATE_DIR,
  statePaths,
} from "../src/crew.ts";
import { gitCredentialArgs } from "../src/gatekeeper.ts";
import type { RunEvent } from "../src/runlog.ts";
import type { CommandOptions } from "../src/worktree.ts";
import { FakeWorld, ITEM } from "./fakes.ts";
import { fakeClock, fakeFetch, tempDir } from "./helpers.ts";

const SECRETS = {
  anthropicApiKey: "model-credential",
  githubToken: "github-credential",
  sonarqubeToken: "sonar-credential",
};
const SHA = "abc1234def";
const URL = "https://github.com/acme/app/pull/7";
const REMOTE = "https://github.com/acme/app.git";

function configFor(repoPath: string) {
  return parseConfig({
    target: { repo: "acme/app", path: repoPath },
    sonar: { projectKey: "acme_app" },
    sources: ["todo"],
  });
}

test("the state of the crew has one place each under the state directory", () => {
  assert.deepEqual(statePaths(STATE_DIR), {
    run: join(".nightshift", "run.json"),
    ledger: join(".nightshift", "ledger.jsonl"),
    checkpoints: join(".nightshift", "checkpoints"),
    tirion: join(".nightshift", "tirion"),
    memory: join(".nightshift", "memory"),
  });
  assert.equal(RUNS_DIR, "runs");
});

test("the base is fetched into origin/main with a credential that is in no argument", () => {
  assert.deepEqual(fetchBaseArgs(REMOTE), [
    ...gitCredentialArgs(),
    "fetch",
    REMOTE,
    "+refs/heads/main:refs/remotes/origin/main",
  ]);
});

test("a crew takes an item from the fetch of the base to the merge and the ledger", async (t) => {
  const dir = tempDir(t);
  const repo = join(dir, "repo");
  const stateDir = join(dir, "state");
  const world = new FakeWorld(dir);
  const apiPr = {
    number: 7,
    html_url: URL,
    state: "open",
    head: { ref: "night/todo-1", sha: SHA },
  };
  const { fetch, requests } = fakeFetch({
    "/pulls/7/merge": { json: { merged: true } },
    "/pulls?": { json: [apiPr] },
    "/pulls/7": { json: apiPr },
    "/check-runs": {
      json: { check_runs: [{ name: "check", status: "completed", conclusion: "success" }] },
    },
    "/status": { json: { statuses: [] } },
    "/api/project_pull_requests/list": {
      json: {
        pullRequests: [{ key: "7", status: { qualityGateStatus: "OK" }, commit: { sha: SHA } }],
      },
    },
  });
  const commands: { line: string; options: CommandOptions }[] = [];
  const events: RunEvent[] = [];
  const crew = createCrew({
    config: configFor(repo),
    secrets: SECRETS,
    settings: { model: "fake", reportIssue: false },
    env: {},
    stateDir,
    log: (event) => void events.push(event),
    providers: [world.model],
    coder: world.coder,
    fetch,
    sleep: async () => {},
    now: fakeClock(),
    run: async (command, args, options) => {
      const line = [command, ...args].join(" ");
      commands.push({ line, options });
      const ready = line.includes("symbolic-ref") ? "night/todo-1\n" : "";
      return { exitCode: 0, stdout: ready, stderr: "" };
    },
  });

  const result = await crew.runItem(ITEM, new AbortController().signal);

  assert.equal(result.status, "finished");
  assert.equal(result.entry?.outcome, "merged");
  assert.equal(result.entry?.pr, URL);
  assert.deepEqual(crew.ledger.entries(), [result.entry]);
  assert.equal(crew.ledger.path, join(stateDir, "ledger.jsonl"));
  assert.deepEqual(crew.checkpoints.items(), []);
  // The base is fetched first, with the token in the environment of that command alone.
  assert.equal(commands[0]?.line, ["git", ...fetchBaseArgs(REMOTE)].join(" "));
  assert.deepEqual(commands[0]?.options, {
    cwd: repo,
    timeoutMs: 300_000,
    env: { GITHUB_TOKEN: "github-credential", GIT_TERMINAL_PROMPT: "0" },
  });
  // The worktree is inside the target checkout, and the local checks run there.
  const worktree = join(repo, ".nightshift", "worktrees", "todo-1");
  assert.equal(commands[1]?.line, `git -C ${worktree} symbolic-ref --short HEAD`);
  const check = commands.find(({ line }) => line === "npm run check");
  assert.equal(check?.options.cwd, worktree);
  assert.deepEqual(world.started(), ["plan", "code"]);
  assert.ok(requests.some((request) => request.method === "PUT"));
  assert.ok(events.includes("pr.merged"));
  assert.equal(events.at(-1), "item.finished");

  // The Scout of the same crew reads the same checkout.
  assert.deepEqual(await crew.scout.backlog(), { items: [], failures: [] });
  assert.match(String(commands.at(-1)?.line), /^git grep /);
  crew.dispose();
});

test("by default the crew is on the configured model, Tirion and a sandbox of the checkout", async (t) => {
  const dir = tempDir(t);
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
  });
  // Omega keeps the key of the subagent session store in its home directory.
  process.env.OMEGA_HOME = join(dir, "omega-home");
  const events: string[] = [];

  const crew = createCrew({
    config: configFor(dir),
    secrets: SECRETS,
    settings: { model: DEFAULT_OMEGA_MODEL, reportIssue: false },
    env: { ANTHROPIC_API_KEY: "model-credential" },
    stateDir: join(dir, STATE_DIR),
    log: (event) => void events.push(event),
  });
  t.after(() => crew.dispose());

  assert.deepEqual(crew.ledger.entries(), []);
  assert.equal(crew.checkpoints.dir, join(dir, STATE_DIR, "checkpoints"));
  // The command runner is a real local sandbox: a program runs in the directory it is given.
  const printed = await localCommandRunner(dir)(process.execPath, ["-p", "process.cwd()"], {
    cwd: dir,
  });
  assert.equal(printed.exitCode, 0, printed.stderr);
  assert.match(printed.stdout, /nightshift-test-/);
});

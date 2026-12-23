import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CHANGED_LINES_DIFF } from "../src/changed-coverage.ts";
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
import { givenUpComment } from "../src/issue-comment.ts";
import { CrewMemory } from "../src/memory.ts";
import { REPORT_LABEL } from "../src/reporter.ts";
import { PLANNER_AGENT_ID } from "../src/roles/planner.ts";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";
import type { CommandOptions } from "../src/worktree.ts";
import { CONVENTION, FakeWorld, ITEM } from "./fakes.ts";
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
    "/issues/7/comments": { json: [] },
    "/api/project_pull_requests/list": {
      json: {
        pullRequests: [{ key: "7", status: { qualityGateStatus: "OK" }, commit: { sha: SHA } }],
      },
    },
    "/api/issues/search": { json: { issues: [], paging: { total: 4 } } },
    "/api/measures/component": {
      json: { component: { measures: [{ metric: "coverage", value: "80.5" }] } },
    },
    "/app/issues?labels=": { json: [] },
    "POST https://api.github.com/repos/acme/app/issues": { json: { number: 9 } },
  });
  const commands: { line: string; options: CommandOptions }[] = [];
  const events: RunEvent[] = [];
  const published: string[] = [];
  const crew = createCrew({
    config: configFor(repo),
    secrets: SECRETS,
    settings: { model: "fake", reportIssue: true },
    env: {},
    stateDir,
    runsDir: join(dir, "runs"),
    reportsDir: join(dir, "reports"),
    publish: async (path, message) => void published.push(`${message}: ${path}`),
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
      // The worktree is at the commit GitHub has as the head of the pull request.
      const stdout = line === "git rev-parse HEAD" ? `${SHA}\n` : ready;
      return { exitCode: 0, stdout, stderr: "" };
    },
  });
  // The report the local checks leave in the worktree: without it the gate is not green.
  const worktree = join(repo, ".nightshift", "worktrees", "todo-1");
  mkdirSync(join(worktree, "coverage"), { recursive: true });
  writeFileSync(
    join(worktree, "coverage", "lcov.info"),
    "SF:src/list.ts\nDA:12,1\nend_of_record\n",
  );

  const result = await crew.runItem(ITEM, new AbortController().signal);

  assert.equal(result.status, "finished");
  assert.equal(result.entry?.outcome, "merged");
  assert.equal(result.entry?.reviseRounds, 0);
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
  assert.equal(commands[1]?.line, `git -C ${worktree} symbolic-ref --short HEAD`);
  const check = commands.find(({ line }) => line === "npm run check");
  assert.equal(check?.options.cwd, worktree);
  // Before open_pr and before merge the branch is rebased there, onto a main fetched like the base.
  const inWorktree = commands.filter(({ options }) => options.cwd === worktree);
  const fetches = inWorktree.filter(({ line }) => line.includes(" fetch "));
  assert.deepEqual(
    fetches.map(({ line }) => line),
    Array(2).fill(["git", ...fetchBaseArgs(REMOTE)].join(" ")),
  );
  assert.deepEqual(fetches[0]?.options.env, commands[0]?.options.env);
  assert.equal(inWorktree.filter(({ line }) => line === "git rebase origin/main").length, 2);
  // At the gate git is asked there, once, for the lines the branch changed against origin/main.
  const diff = ["git", ...CHANGED_LINES_DIFF].join(" ");
  assert.equal(inWorktree.filter(({ line }) => line === diff).length, 1);
  // Once merged, the Gatekeeper agent was asked for the conventions the change followed.
  assert.deepEqual(world.started(), ["plan", "code", "conventions"]);
  const [asked] = world.startsOf("conventions");
  assert.match(String(asked?.prompt), /^Merged work item: Handle the empty list\n/);
  assert.match(String(asked?.prompt), /Implemented in round-0\./);
  const memory = new CrewMemory({ dir: statePaths(stateDir).memory, agentId: PLANNER_AGENT_ID });
  assert.deepEqual(
    (await memory.lessons()).map((lesson) => [lesson.content, lesson.tags]),
    [[`Repo convention: ${CONVENTION}`, ["lesson", "convention"]]],
  );
  assert.ok(requests.some((request) => request.method === "PUT"));
  // The pull request got its summary comment, and nothing about it had to be logged.
  assert.ok(requests.some((request) => request.url.endsWith("/issues/7/comments")));
  assert.ok(!events.includes("pr.summary.failed"));
  assert.ok(events.includes("pr.merged"));
  assert.equal(events.at(-1), "item.finished");

  // The Scout of the same crew reads the same checkout.
  assert.deepEqual(await crew.scout.backlog(), { items: [], failures: [] });
  assert.match(String(commands.at(-1)?.line), /^git grep /);

  // Its Reporter reads the same ledger, SonarQube and the model, and posts the issue asked for.
  const run = {
    runId: "night-test",
    startedAt: "2026-12-22T19:00:00.000Z",
    endAt: new Date(2026, 11, 23, 7, 0).toISOString(),
    restarts: 0,
  };
  // It finds what Tirion used for the item among Tirion's evidence under the state directory.
  const evidence = join(statePaths(stateDir).tirion, ITEM.id);
  mkdirSync(evidence, { recursive: true });
  writeFileSync(
    join(evidence, "round-0-1.result.json"),
    JSON.stringify({ usage: { turn: { input_tokens: 1200, output_tokens: 340 } } }),
  );
  await crew.reporter.baseline(run);
  const path = await crew.reporter.write(run);

  assert.equal(path, join(dir, "reports", "2026-12-23.md"));
  const report = readFileSync(path, "utf8");
  assert.match(report, /- Merged: 1\n/);
  assert.ok(report.includes(`- Pull request: ${URL}\n`));
  assert.equal(
    report.match(/- Tirion usage: 1 run, 1200 input tokens, 340 output tokens\n/g)?.length,
    2,
  );
  assert.match(
    report,
    /\| Open SonarQube issues \| n\/a \| 4 \|\n\| Coverage \| n\/a \| 80\.5% \|/,
  );
  assert.deepEqual(published, [`Add the night shift report of 2026-12-23: ${path}`]);
  assert.deepEqual(events.slice(-3), ["quality.measured", "quality.measured", "report.written"]);
  // The Reporter agent was asked on the same model as the Planner.
  assert.deepEqual(world.started(), ["plan", "code", "conventions", "plan"]);
  const posted = requests.find(
    (request) => request.method === "POST" && /issues$/.test(request.url),
  );
  assert.deepEqual(posted?.body, {
    title: "Night shift report 2026-12-23 (night-test)",
    body: report,
    labels: [REPORT_LABEL],
  });
  crew.dispose();
});

test("what an item taught is kept under the state directory", async (t) => {
  const dir = tempDir(t);
  const stateDir = join(dir, "state");
  const world = new FakeWorld(dir, { verify: [false] });
  const crew = createCrew({
    config: configFor(join(dir, "repo")),
    secrets: SECRETS,
    settings: { model: "fake", reportIssue: false },
    env: {},
    stateDir,
    runsDir: join(dir, "runs"),
    reportsDir: join(dir, "reports"),
    log: () => {},
    providers: [world.model],
    coder: world.coder,
    fetch: fakeFetch({}).fetch,
    sleep: async () => {},
    now: fakeClock(),
    // The local checks fail once, then everything is refused: the push ends the item.
    run: async (command) => ({ exitCode: command === "npm" ? 1 : 0, stdout: "", stderr: "no" }),
  });
  t.after(() => crew.dispose());

  await crew.runItem(ITEM, new AbortController().signal);

  const memory = new CrewMemory({ dir: statePaths(stateDir).memory, agentId: PLANNER_AGENT_ID });
  const [lesson] = await memory.lessons();
  assert.equal(lesson?.metadata?.key, "todo-1:unresolved");
  assert.match(
    String(lesson?.content),
    /was left for a human after 3 revise rounds: npm run check failed/,
  );
  // The supervisor keeps the lesson of a flaky check in the same memory, once for its key.
  const flaky = {
    key: "flaky:local:verify:abc1234",
    content: "c",
    tags: ["lesson"],
    importance: 0.7,
  };
  assert.equal(await crew.remember(flaky), true);
  assert.equal(await crew.remember(flaky), false);
  assert.equal((await memory.lessons()).length, 2);
});

test("a crew gives an item up once its time in the run log is past limits.itemMinutes", async (t) => {
  const dir = tempDir(t);
  const world = new FakeWorld(dir);
  const spent: RunLogEntry = {
    ts: "2026-12-22T20:00:00.000Z",
    run: "night-1",
    event: "step.finished",
    item: ITEM.id,
    role: "coder",
    detail: { step: "code", status: "succeeded", durationMs: 61_000 },
  };
  const crew = createCrew({
    config: parseConfig({
      target: { repo: "acme/app", path: join(dir, "repo") },
      sonar: { projectKey: "acme_app" },
      limits: { itemMinutes: 1 },
    }),
    secrets: SECRETS,
    settings: { model: "fake", reportIssue: false },
    env: {},
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    reportsDir: join(dir, "reports"),
    log: () => {},
    readLog: () => [spent],
    providers: [world.model],
    coder: world.coder,
    fetch: fakeFetch({}).fetch,
    sleep: async () => {},
    now: fakeClock(),
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });
  t.after(() => crew.dispose());

  const result = await crew.runItem(ITEM, new AbortController().signal);

  assert.equal(result.entry?.outcome, "needs-human");
  assert.equal(result.entry?.reason, "time budget exceeded");
  // Neither the Planner nor Tirion was asked.
  assert.deepEqual(world.started(), []);
});

test("a crew comments on the GitHub issue of an item left for a human, with its token", async (t) => {
  const dir = tempDir(t);
  const world = new FakeWorld(dir);
  const comments = "https://api.github.com/repos/acme/app/issues/42/comments";
  const { fetch, requests } = fakeFetch({
    [`GET ${comments}`]: { json: [] },
    [`POST ${comments}`]: { status: 201, json: { id: 1 } },
  });
  const events: RunEvent[] = [];
  const crew = createCrew({
    config: configFor(join(dir, "repo")),
    secrets: SECRETS,
    settings: { model: "fake", reportIssue: false },
    env: {},
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    reportsDir: join(dir, "reports"),
    log: (event) => void events.push(event),
    providers: [world.model],
    coder: world.coder,
    fetch,
    sleep: async () => {},
    now: fakeClock(),
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });
  t.after(() => crew.dispose());
  const end = { reason: "time budget exceeded", reviseRounds: 0 };

  await crew.issueComment({ ...ITEM, id: "github-issue-42", source: "github-issues" }, end);
  // An item of another source has no issue.
  await crew.issueComment(ITEM, end);

  assert.deepEqual(
    requests.map((request) => `${request.method} ${request.url}`),
    [`GET ${comments}?per_page=100&page=1`, `POST ${comments}`],
  );
  assert.equal(requests[1]?.headers.Authorization, "Bearer github-credential");
  assert.deepEqual(requests[1]?.body, { body: givenUpComment(end) });
  assert.deepEqual(events, []);
});

test("a crew deletes the remote branch of an item with its token, and logs the one it cannot", async (t) => {
  const dir = tempDir(t);
  const world = new FakeWorld(dir);
  const ref = "https://api.github.com/repos/acme/app/git/refs/heads/night/todo-1";
  const { fetch, requests } = fakeFetch({
    [`DELETE ${ref}`]: [
      { status: 204 },
      { status: 422, json: { message: "Reference does not exist" } },
      { status: 502, text: "bad gateway" },
    ],
  });
  const logged: unknown[] = [];
  const crew = createCrew({
    config: configFor(join(dir, "repo")),
    secrets: SECRETS,
    settings: { model: "fake", reportIssue: false },
    env: {},
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    reportsDir: join(dir, "reports"),
    log: (event, fields) => void logged.push([event, fields]),
    providers: [world.model],
    coder: world.coder,
    fetch,
    sleep: async () => {},
    now: fakeClock(),
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  });
  t.after(() => crew.dispose());

  // Deleted, then already gone: both are a success, and neither is logged.
  await crew.deleteBranch(ITEM);
  await crew.deleteBranch(ITEM);
  assert.deepEqual(logged, []);
  await crew.deleteBranch(ITEM);

  assert.deepEqual(
    requests.map((request) => `${request.method} ${request.url}`),
    Array(3).fill(`DELETE ${ref}`),
  );
  assert.equal(requests[0]?.headers.Authorization, "Bearer github-credential");
  assert.deepEqual(logged, [
    [
      "worktree.cleanup.failed",
      {
        item: "todo-1",
        role: "supervisor",
        detail: {
          error:
            "Remote branch night/todo-1 not deleted: GitHub DELETE /repos/acme/app/git/refs/heads/night/todo-1 failed: 502 bad gateway",
        },
      },
    ],
  ]);
});

test("what the cleanup of a finished item cannot remove is in the run log", async (t) => {
  const dir = tempDir(t);
  const logged: { event: RunEvent; detail: unknown }[] = [];
  const world = new FakeWorld(dir);
  const crew = createCrew({
    config: configFor(join(dir, "repo")),
    secrets: SECRETS,
    settings: { model: "fake", reportIssue: false },
    env: {},
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    reportsDir: join(dir, "reports"),
    log: (event, fields) => void logged.push({ event, detail: fields.detail }),
    providers: [world.model],
    coder: world.coder,
    fetch: fakeFetch({}).fetch,
    sleep: async () => {},
    now: fakeClock(),
    // The local checks never pass, and git keeps the branch of the item that is given up.
    run: async (command, args) => {
      const refused = command === "npm" || args.includes("-D");
      return { exitCode: refused ? 1 : 0, stdout: "", stderr: "no" };
    },
  });
  t.after(() => crew.dispose());

  const result = await crew.runItem(ITEM, new AbortController().signal);

  assert.equal(result.entry?.outcome, "needs-human");
  assert.deepEqual(crew.ledger.entries(), [result.entry]);
  assert.deepEqual(logged.slice(-2), [
    {
      event: "worktree.cleanup.failed",
      detail: { error: "git branch -D failed for night/todo-1: no" },
    },
    { event: "item.finished", detail: { outcome: "needs-human" } },
  ]);
});

test("a crew caps the findings of a revise round at limits.findingsMaxChars", async (t) => {
  const dir = tempDir(t);
  const world = new FakeWorld(dir);
  const output = `HEAD-${"a failing test ".repeat(20)}-TAIL`;
  const crew = createCrew({
    config: parseConfig({
      target: { repo: "acme/app", path: join(dir, "repo") },
      sonar: { projectKey: "acme_app" },
      limits: { reviseRounds: 1, findingsMaxChars: 10 },
    }),
    secrets: SECRETS,
    settings: { model: "fake", reportIssue: false },
    env: {},
    stateDir: join(dir, STATE_DIR),
    runsDir: join(dir, RUNS_DIR),
    reportsDir: join(dir, "reports"),
    log: () => {},
    providers: [world.model],
    coder: world.coder,
    fetch: fakeFetch({}).fetch,
    sleep: async () => {},
    now: fakeClock(),
    // The local checks never pass: the one revise round gets their output.
    run: async (command) => ({ exitCode: command === "npm" ? 1 : 0, stdout: output, stderr: "" }),
  });
  t.after(() => crew.dispose());

  await crew.runItem(ITEM, new AbortController().signal);

  const path = ".nightshift/tirion/todo-1/round-1-findings.txt";
  const marker = `[... ${output.length - 10} characters cut; full text: ${path} ...]`;
  const prompts = world.startsOf("code").map((call) => String(call.prompt));
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]?.includes(`HEAD-\n${marker}\n-TAIL`), prompts[1]);
  assert.equal(readFileSync(join(dir, path), "utf8"), output);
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
    runsDir: join(dir, RUNS_DIR),
    reportsDir: join(dir, "reports"),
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

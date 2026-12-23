import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { unrecordedFlaky } from "../src/flaky.ts";
import {
  CrewGatekeeper,
  createGatekeeper,
  GIVE_UP_MARKER,
  type GitHubApi,
  gitCredentialArgs,
  gitCredentialEnv,
  githubRemote,
  pullRequestBody,
  pullRequestLabels,
  pullRequestTitle,
  pushArgs,
  type SonarApi,
} from "../src/gatekeeper.ts";
import {
  type Check,
  githubIssueItemId,
  type IssueState,
  type MergeOutcome,
  type NewPullRequest,
  type PullRequest,
} from "../src/github.ts";
import { HttpError } from "../src/http.ts";
import { type BacklogItem, itemToJson } from "../src/item.ts";
import { PR_SUMMARY_MARKER, renderPrSummary } from "../src/pr-summary.ts";
import type { Reviewer, ReviewRequest } from "../src/roles/gatekeeper.ts";
import type { RunEvent, RunLogFields } from "../src/runlog.ts";
import type { PullRequestAnalysis } from "../src/sonar.ts";
import { gateStep } from "../src/steps.ts";
import { runTask } from "../src/workflow.ts";
import type { CommandOptions } from "../src/worktree.ts";
import { ITEM, taskFixture } from "./fakes.ts";
import { fakeFetch, tempDir } from "./helpers.ts";

const SHA = "abc1234def";
const BRANCH = "night/todo-1";
const WORKTREE = "/repo/.nightshift/worktrees/todo-1";
const REMOTE = "https://github.com/acme/app.git";
const URL = "https://github.com/acme/app/pull/7";
const PR: PullRequest = {
  number: 7,
  url: URL,
  state: "open",
  merged: false,
  branch: BRANCH,
  headSha: SHA,
};
const REF = { number: 7, url: URL };
const TOKEN = "t0ken-value";
const ISSUE_ITEM: BacklogItem = {
  ...ITEM,
  id: githubIssueItemId(42),
  source: "github-issues",
};

const PASSED: Check = { name: "check", state: "passed", result: "success" };
const RUNNING: Check = { name: "check", state: "pending", result: "in_progress" };
const FAILED: Check = { name: "lint", state: "failed", result: "failure" };
/** `PASSED` as a verdict of the gate lists it: GitHub named no commit on it. */
const LISTED = { name: "check", state: "passed" };

function analysis(status: string, sha = SHA): PullRequestAnalysis {
  return { pullRequest: 7, status, sha };
}

const RAW_FINDINGS = [
  "SonarQube quality gate conditions not met:",
  "- new_coverage is 61.5 (fails when LT 80)",
  "",
  "Open SonarQube issues on the pull request (1):",
  "- src/list.ts:12 [MINOR typescript:S1481] Remove this unused variable.",
].join("\n");

/** Each call gets the next entry; the last one repeats. An `Error` entry is thrown. */
type Script<T> = readonly (T | Error)[];

interface Scenario {
  /** The pull requests GitHub holds at the start. */
  readonly prs?: readonly PullRequest[];
  readonly checks?: Script<Check[]>;
  readonly analyses?: Script<PullRequestAnalysis | undefined>;
  /** Exit codes of `git push`, in order; 0 when absent. */
  readonly pushes?: readonly number[];
  /** The head GitHub names for a pull request, read by read. @default the head it holds */
  readonly heads?: Script<string>;
  /** What `git rev-parse HEAD` prints in a worktree; an `Error` makes git fail with its message. */
  readonly worktreeHead?: string | Error;
  readonly merge?: MergeOutcome;
  readonly createError?: Error;
  /** The first lookup by branch does not see the pull request yet. */
  readonly lateList?: boolean;
  readonly comments?: readonly string[];
  /** The comments of a pull request cannot be listed. */
  readonly commentsDown?: boolean;
  /** What labelling a pull request fails with. */
  readonly labelError?: Error;
  /** The state of the issue an item came from. @default "open" */
  readonly issue?: IssueState;
  /** The issue cannot be read. */
  readonly issueDown?: boolean;
  /** The Gatekeeper has no run log to write to. */
  readonly silent?: boolean;
  readonly reviewer?: Reviewer;
  /** The message of the one issue SonarQube reports. */
  readonly issueMessage?: string;
  readonly sonarDown?: boolean;
  readonly gateTimeoutMs?: number;
}

function served<T>(script: Script<T>, counter: { n: number }): T {
  const entry = script[Math.min(counter.n, script.length - 1)] as T | Error;
  counter.n += 1;
  if (entry instanceof Error) throw entry;
  return entry;
}

/** A Gatekeeper on an in-memory GitHub and SonarQube, a fake `git push` and a clock that only sleeps move. */
function setup(scenario: Scenario = {}) {
  const prs = [...(scenario.prs ?? [])];
  const calls: string[] = [];
  const created: NewPullRequest[] = [];
  const labelled: { number: number; labels: readonly string[] }[] = [];
  // The id of a comment is its place in the list, counted from 1.
  const comments = [...(scenario.comments ?? [])];
  const issue = { state: scenario.issue ?? "open" };
  const logged: { event: RunEvent; fields: RunLogFields }[] = [];
  const pushes: { args: readonly string[]; options: CommandOptions }[] = [];
  /** The directories `git rev-parse HEAD` ran in. */
  const headsAsked: string[] = [];
  const sleeps: number[] = [];
  const sonarCalls: string[] = [];
  const counters = { checks: { n: 0 }, analyses: { n: 0 }, finds: { n: 0 }, heads: { n: 0 } };
  const revParse = (cwd: string) => {
    headsAsked.push(cwd);
    const head = scenario.worktreeHead ?? SHA;
    return head instanceof Error
      ? { exitCode: 128, stdout: "", stderr: head.message }
      : { exitCode: 0, stdout: `${head}\n`, stderr: "" };
  };
  let time = Date.parse("2026-12-22T20:00:00.000Z");

  const change = (number: number, fields: Partial<PullRequest>) => {
    const index = prs.findIndex((pr) => pr.number === number);
    prs[index] = { ...(prs[index] as PullRequest), ...fields };
  };
  const github: GitHubApi = {
    findPullRequest: async (branch) => {
      calls.push(`find ${branch}`);
      counters.finds.n += 1;
      if (scenario.lateList && counters.finds.n === 1) return undefined;
      return prs.find((pr) => pr.branch === branch);
    },
    getPullRequest: async (number) => {
      const pr = prs.find((entry) => entry.number === number);
      if (!pr) throw new HttpError(`GitHub GET /pulls/${number}`, 404, "");
      return scenario.heads ? { ...pr, headSha: served(scenario.heads, counters.heads) } : pr;
    },
    createPullRequest: async (request) => {
      calls.push(`create ${request.branch}`);
      created.push(request);
      if (scenario.createError) throw scenario.createError;
      prs.push({ ...PR, branch: request.branch });
      return prs.at(-1) as PullRequest;
    },
    checks: async (sha) => {
      calls.push(`checks ${sha}`);
      return served(scenario.checks ?? [[PASSED]], counters.checks);
    },
    mergePullRequest: async (number, sha, method) => {
      calls.push(`merge ${number} ${sha} ${method}`);
      const outcome = scenario.merge ?? {
        merged: true,
        message: "Pull Request successfully merged",
      };
      if (outcome.merged) change(number, { state: "closed", merged: true });
      return outcome;
    },
    closePullRequest: async (number) => {
      calls.push(`close ${number}`);
      change(number, { state: "closed" });
    },
    issueState: async (number) => {
      calls.push(`issue ${number}`);
      if (scenario.issueDown) throw new HttpError(`GitHub GET /issues/${number}`, 503, "");
      return issue.state;
    },
    closeIssue: async (number) => {
      calls.push(`close issue ${number}`);
      issue.state = "closed";
    },
    addLabels: async (number, labels) => void calls.push(`label ${number} ${labels.join(",")}`),
    applyLabels: async (number, labels) => {
      labelled.push({ number, labels });
      if (scenario.labelError) throw scenario.labelError;
    },
    comments: async () => [...comments],
    comment: async (number, body) => {
      calls.push(`comment ${number}`);
      comments.push(body);
    },
    listComments: async (number) => {
      if (scenario.commentsDown) {
        throw new HttpError(`GitHub GET /issues/${number}/comments`, 503, "");
      }
      return comments.map((body, index) => ({ id: index + 1, body }));
    },
    updateComment: async (id, body) => {
      calls.push(`update ${id}`);
      comments[id - 1] = body;
    },
  };
  const sonar: SonarApi = {
    pullRequestAnalysis: async () =>
      served(scenario.analyses ?? [analysis("OK")], counters.analyses),
    qualityGate: async (scope) => {
      sonarCalls.push(`gate ${scope?.pullRequest}`);
      if (scenario.sonarDown) throw new Error("SonarQube is down");
      return {
        status: "ERROR",
        conditions: [
          {
            metric: "new_coverage",
            status: "ERROR",
            comparator: "LT",
            threshold: "80",
            actual: "61.5",
          },
        ],
      };
    },
    issues: async (scope, limit) => {
      sonarCalls.push(`issues ${scope?.pullRequest} ${limit}`);
      const issue = {
        key: "k1",
        rule: "typescript:S1481",
        severity: "MINOR",
        type: "CODE_SMELL",
        file: "src/list.ts",
        line: 12,
        message: scenario.issueMessage ?? "Remove this unused variable.",
      };
      return { total: 1, items: [issue] };
    },
    hotspots: async (scope, limit) => {
      sonarCalls.push(`hotspots ${scope?.pullRequest} ${limit}`);
      return { total: 0, items: [] };
    },
  };
  const gatekeeper = new CrewGatekeeper({
    github,
    sonar,
    token: TOKEN,
    remote: REMOTE,
    gateTimeoutMs: scenario.gateTimeoutMs ?? 90_000,
    gatePollMs: 30_000,
    run: async (command, args, options) => {
      assert.equal(command, "git");
      if (args[0] === "rev-parse") return revParse(options.cwd);
      pushes.push({ args, options });
      const exitCode = scenario.pushes?.[pushes.length - 1] ?? 0;
      return { exitCode, stdout: "", stderr: exitCode === 0 ? "" : "fatal: unable to access" };
    },
    now: () => new Date(time),
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
    ...(scenario.reviewer ? { reviewer: scenario.reviewer } : {}),
    ...(scenario.silent ? {} : { log: (event, fields) => void logged.push({ event, fields }) }),
  });
  return {
    gatekeeper,
    prs,
    calls,
    created,
    labelled,
    comments,
    logged,
    pushes,
    headsAsked,
    sleeps,
    sonarCalls,
  };
}

const BRIEF = "Goal: fix it.\nAcceptance criteria:\n- no crash";
const OPEN_REQUEST = { item: ITEM, branch: BRANCH, worktree: WORKTREE, brief: BRIEF, rounds: 0 };

test("the push sends the branch with a credential that is in no argument", () => {
  const args = pushArgs(REMOTE, BRANCH);

  assert.deepEqual(args.slice(-4), [
    "push",
    "--force",
    REMOTE,
    `refs/heads/${BRANCH}:refs/heads/${BRANCH}`,
  ]);
  // The helpers of the machine are dropped first, then the one that reads the environment.
  assert.deepEqual(args.slice(0, 3), ["-c", "credential.helper=", "-c"]);
  assert.match(String(args[3]), /^credential\.helper=!f\(\) \{ .*"\$GITHUB_TOKEN"; \}; f$/);
  assert.deepEqual(args.slice(0, 4), gitCredentialArgs());
});

test("the push of a rebased branch goes over the commit that was pushed before, and no other", async () => {
  const { gatekeeper, calls, pushes } = setup();
  const ref = `refs/heads/${BRANCH}`;

  await gatekeeper.push({ branch: BRANCH, worktree: WORKTREE, lease: "abc1234" });

  assert.deepEqual(pushArgs(REMOTE, BRANCH, "abc1234"), [
    ...gitCredentialArgs(),
    "push",
    `--force-with-lease=${ref}:abc1234`,
    REMOTE,
    `${ref}:${ref}`,
  ]);
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0]?.args, pushArgs(REMOTE, BRANCH, "abc1234"));
  assert.deepEqual(pushes[0]?.options, {
    cwd: WORKTREE,
    timeoutMs: 300_000,
    env: { GITHUB_TOKEN: TOKEN, GIT_TERMINAL_PROMPT: "0" },
  });
  // A push and nothing else: the pull request is not looked for and its comment is not touched.
  assert.deepEqual(calls, []);
});

test("a git command reaches GitHub with the token in its environment only", () => {
  assert.deepEqual(gitCredentialEnv(TOKEN), { GITHUB_TOKEN: TOKEN, GIT_TERMINAL_PROMPT: "0" });
  assert.ok(!gitCredentialArgs().join(" ").includes(TOKEN));
  assert.equal(githubRemote("acme/app"), REMOTE);
});

test("open_pr pushes the branch and opens its pull request against main", async () => {
  const { gatekeeper, calls, created, pushes } = setup();

  const pr = await gatekeeper.openPr(OPEN_REQUEST);

  assert.deepEqual(pr, { number: 7, url: URL, created: true });
  assert.deepEqual(calls, [`find ${BRANCH}`, `create ${BRANCH}`, "comment 7"]);
  assert.deepEqual(created, [
    {
      branch: BRANCH,
      base: "main",
      title: "Handle the empty list",
      body: pullRequestBody(ITEM, BRIEF),
    },
  ]);
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0]?.args, pushArgs(REMOTE, BRANCH));
  assert.deepEqual(pushes[0]?.options, {
    cwd: WORKTREE,
    timeoutMs: 300_000,
    env: { GITHUB_TOKEN: TOKEN, GIT_TERMINAL_PROMPT: "0" },
  });
  // The token reaches git through the environment only.
  assert.ok(!pushes[0]?.args.join(" ").includes(TOKEN));
});

test("open_pr reuses the pull request the branch has", async () => {
  const { gatekeeper, calls, pushes } = setup({ prs: [PR] });

  assert.deepEqual(await gatekeeper.openPr(OPEN_REQUEST), { number: 7, url: URL, created: false });
  // The new commits of a revision are pushed all the same.
  assert.equal(pushes.length, 1);
  assert.deepEqual(calls, [`find ${BRANCH}`, "comment 7"]);
});

test("an opened pull request gets one summary comment, with no revise round run", async () => {
  const { gatekeeper, comments, logged } = setup();

  await gatekeeper.openPr(OPEN_REQUEST);

  assert.deepEqual(comments, [renderPrSummary({ item: ITEM, brief: BRIEF, rounds: 0 })]);
  assert.ok(comments[0]?.includes(PR_SUMMARY_MARKER));
  assert.ok(comments[0]?.includes("- Revise rounds run: 0"));
  assert.ok(comments[0]?.includes("- [ ] no crash"));
  assert.deepEqual(logged, []);
});

test("a revise round on a pull request updates its summary comment with the new count", async () => {
  const { gatekeeper, calls, comments } = setup();

  await gatekeeper.openPr(OPEN_REQUEST);
  await gatekeeper.openPr({ ...OPEN_REQUEST, rounds: 1 });

  assert.deepEqual(calls, [
    `find ${BRANCH}`,
    `create ${BRANCH}`,
    "comment 7",
    `find ${BRANCH}`,
    "update 1",
  ]);
  assert.deepEqual(comments, [renderPrSummary({ item: ITEM, brief: BRIEF, rounds: 1 })]);
});

test("a restarted run finds the summary comment among the others and updates it", async () => {
  const earlier = renderPrSummary({ item: ITEM, brief: BRIEF, rounds: 1 });
  const { gatekeeper, calls, comments } = setup({
    prs: [PR],
    comments: ["A reviewer's note.", earlier],
  });

  await gatekeeper.openPr({ ...OPEN_REQUEST, rounds: 2 });

  assert.deepEqual(calls, [`find ${BRANCH}`, "update 2"]);
  assert.deepEqual(comments, [
    "A reviewer's note.",
    renderPrSummary({ item: ITEM, brief: BRIEF, rounds: 2 }),
  ]);
});

test("a summary comment that cannot be written is logged and the pull request stands", async () => {
  const { gatekeeper, calls, comments, logged } = setup({ commentsDown: true });

  const pr = await gatekeeper.openPr(OPEN_REQUEST);

  assert.deepEqual(pr, { number: 7, url: URL, created: true });
  assert.deepEqual(calls, [`find ${BRANCH}`, `create ${BRANCH}`]);
  assert.deepEqual(comments, []);
  assert.deepEqual(logged, [
    {
      event: "pr.summary.failed",
      fields: {
        item: "todo-1",
        role: "gatekeeper",
        detail: { pr: 7, error: "HttpError: GitHub GET /issues/7/comments failed: 503" },
      },
    },
  ]);
});

test("an opened pull request is labelled night-shift and with the source of its item", async () => {
  const todo = setup();
  const issue = setup();

  await todo.gatekeeper.openPr(OPEN_REQUEST);
  await issue.gatekeeper.openPr({ ...OPEN_REQUEST, item: ISSUE_ITEM });

  assert.deepEqual(todo.labelled, [{ number: 7, labels: ["night-shift", "source:todo"] }]);
  assert.deepEqual(issue.labelled, [
    { number: 7, labels: ["night-shift", "source:github-issues"] },
  ]);
  assert.deepEqual(pullRequestLabels(ISSUE_ITEM), ["night-shift", "source:github-issues"]);
  assert.deepEqual(todo.logged, []);
});

test("labels that cannot be added are logged and the pull request stands as it would", async () => {
  const fine = setup();
  const expected = await fine.gatekeeper.openPr(OPEN_REQUEST);
  const failures = [
    new HttpError("GitHub POST /labels", 403, '{"message":"Resource not accessible"}'),
    new HttpError("GitHub POST /issues/7/labels", 404, '{"message":"Not Found"}'),
    new HttpError("GitHub POST /labels", 500, "oops"),
    new Error("socket hang up"),
  ];

  for (const labelError of failures) {
    const { gatekeeper, calls, comments, labelled, logged } = setup({ labelError });

    assert.deepEqual(await gatekeeper.openPr(OPEN_REQUEST), expected);
    // One attempt, and the summary comment is written after it all the same.
    assert.equal(labelled.length, 1);
    assert.deepEqual(calls, fine.calls);
    assert.deepEqual(comments, fine.comments);
    assert.deepEqual(logged, [
      {
        event: "pr.summary.failed",
        fields: {
          item: "todo-1",
          role: "gatekeeper",
          detail: {
            pr: 7,
            error: `Labels night-shift, source:todo not added: ${String(labelError)}`,
          },
        },
      },
    ]);
  }
  assert.deepEqual(expected, { number: 7, url: URL, created: true });
});

test("labels that cannot be added change nothing without a run log either", async () => {
  const { gatekeeper, labelled } = setup({ labelError: new Error("offline"), silent: true });

  assert.deepEqual(await gatekeeper.openPr(OPEN_REQUEST), { number: 7, url: URL, created: true });
  assert.equal(labelled.length, 1);
});

test("a pull request that was not opened by this call is not labelled", async () => {
  const exists = new HttpError("GitHub POST /pulls", 422, '{"message":"Validation Failed"}');
  const reused = setup({ prs: [PR] });
  const late = setup({ prs: [PR], lateList: true, createError: exists });
  const refused = setup({ createError: new HttpError("GitHub POST /pulls", 500, "oops") });
  const unpushed = setup({ pushes: [1, 1, 1] });

  await reused.gatekeeper.openPr(OPEN_REQUEST);
  await late.gatekeeper.openPr(OPEN_REQUEST);
  await assert.rejects(refused.gatekeeper.openPr(OPEN_REQUEST), /500 oops/);
  await assert.rejects(unpushed.gatekeeper.openPr(OPEN_REQUEST), /git push failed/);

  for (const { labelled } of [reused, late, refused, unpushed]) assert.deepEqual(labelled, []);
});

test("a failed push is tried again, then it is an error with git's words", async () => {
  const flaky = setup({ pushes: [1, 128, 0] });
  const down = setup({ pushes: [1, 1, 1, 0] });

  assert.equal((await flaky.gatekeeper.openPr(OPEN_REQUEST)).created, true);
  assert.deepEqual(flaky.sleeps, [10_000, 20_000]);
  await assert.rejects(
    down.gatekeeper.openPr(OPEN_REQUEST),
    /git push failed for night\/todo-1: fatal: unable to access/,
  );
  assert.equal(down.pushes.length, 3);
  assert.deepEqual(down.calls, []);
});

test("a pull request GitHub says exists already is found and reused", async () => {
  const exists = new HttpError("GitHub POST /pulls", 422, '{"message":"Validation Failed"}');
  const late = setup({ prs: [PR], lateList: true, createError: exists });
  const absent = setup({ createError: exists });
  const down = setup({ createError: new HttpError("GitHub POST /pulls", 500, "oops") });

  assert.deepEqual(await late.gatekeeper.openPr(OPEN_REQUEST), {
    number: 7,
    url: URL,
    created: false,
  });
  assert.deepEqual(late.calls, [
    `find ${BRANCH}`,
    `create ${BRANCH}`,
    `find ${BRANCH}`,
    "comment 7",
  ]);
  // Refused for another reason, such as a branch with no commits: the error stands.
  await assert.rejects(absent.gatekeeper.openPr(OPEN_REQUEST), /422 Validation Failed/);
  await assert.rejects(down.gatekeeper.openPr(OPEN_REQUEST), /500 oops/);
  assert.deepEqual(down.calls, [`find ${BRANCH}`, `create ${BRANCH}`]);
});

test("the pull request carries the brief and where the work came from", () => {
  assert.equal(
    pullRequestBody(ITEM, "  Goal: fix it.\n"),
    [
      "Goal: fix it.",
      "---",
      "Work item `todo-1` (source: todo).",
      "Opened by the Night Shift crew. It is merged once the SonarQube quality gate and the GitHub checks pass.",
    ].join("\n\n"),
  );
  assert.match(
    pullRequestBody(ISSUE_ITEM, ""),
    /^---\n\nWork item `github-issue-42` \(source: github-issues\)\. Closes #42\.\n\n/,
  );
  assert.equal(pullRequestBody(ITEM, "x".repeat(70_000)).indexOf("\n\n---"), 60_000);
  assert.equal(pullRequestTitle({ ...ITEM, title: "  Fix\n the   list " }), "Fix the list");
  assert.equal(pullRequestTitle({ ...ITEM, title: " " }), "todo-1");
  assert.equal(pullRequestTitle({ ...ITEM, title: "x".repeat(300) }).length, 200);
});

test("a green gate is reported at once", async () => {
  const { gatekeeper, calls, sleeps, sonarCalls } = setup({ prs: [PR] });

  assert.deepEqual(await gatekeeper.gate({ item: ITEM, pr: REF }), {
    green: true,
    summary: "SonarQube quality gate passed, 1 GitHub check passed",
    findings: "",
    // What the verdict was measured on: the commit SonarQube analysed, and the checks as read.
    sha: SHA,
    checks: [LISTED],
  });
  assert.deepEqual(calls, [`checks ${SHA}`]);
  assert.deepEqual(sleeps, []);
  assert.deepEqual(sonarCalls, []);
});

test("the gate waits for the checks and for the analysis of the head commit", async () => {
  const { gatekeeper, sleeps } = setup({
    prs: [PR],
    checks: [[RUNNING], [RUNNING], [PASSED]],
    // No analysis yet, then the one of the commit before the revision, then the head's.
    analyses: [undefined, analysis("ERROR", "older"), analysis("OK", "older"), analysis("OK")],
  });

  const result = await gatekeeper.gate({ item: ITEM, pr: REF });

  assert.equal(result.green, true);
  assert.deepEqual(sleeps, [30_000, 30_000, 30_000]);
});

/** The commit a revise round pushed, while `SHA` is the one that was pushed before it. */
const PUSHED = "fedcba98765";

test("the gate takes no verdict of the commit before while GitHub still names it as the head", async () => {
  // Right after the push of a revision: the pull request is read at the commit before twice, with
  // its failed check and its red analysis, then at the commit that was pushed.
  const { gatekeeper, calls, headsAsked, sleeps, sonarCalls } = setup({
    prs: [PR],
    worktreeHead: PUSHED,
    heads: [SHA, SHA, PUSHED],
    checks: [[FAILED], [FAILED], [{ ...PASSED, sha: PUSHED }]],
    analyses: [analysis("ERROR"), analysis("ERROR"), analysis("OK", PUSHED)],
  });

  const result = await gatekeeper.gate({ item: ITEM, pr: REF, worktree: WORKTREE });

  assert.deepEqual(result, {
    green: true,
    summary: "SonarQube quality gate passed, 1 GitHub check passed",
    findings: "",
    sha: PUSHED,
    checks: [{ ...LISTED, sha: PUSHED }],
  });
  // The pushed commit is asked of the worktree once, and no findings of the stale red reading.
  assert.deepEqual(headsAsked, [WORKTREE]);
  assert.deepEqual(sleeps, [30_000, 30_000]);
  assert.deepEqual(sonarCalls, []);
  assert.equal(calls.at(-1), `checks ${PUSHED}`);
});

test("a green verdict of the commit before does not pass the commit that was pushed", async () => {
  const { gatekeeper, sleeps } = setup({
    prs: [PR],
    worktreeHead: PUSHED,
    heads: [SHA, PUSHED],
    checks: [[PASSED]],
    analyses: [analysis("OK"), analysis("ERROR", PUSHED)],
  });

  const result = await gatekeeper.gate({ item: ITEM, pr: REF, worktree: WORKTREE });

  assert.equal(result.green, false);
  assert.equal(result.summary, "SonarQube quality gate failed");
  assert.equal(result.sha, PUSHED);
  assert.deepEqual(sleeps, [30_000]);
});

test("a pull request that never shows the pushed commit as its head gets no verdict", async () => {
  const { gatekeeper, sleeps } = setup({ prs: [PR], worktreeHead: PUSHED });

  const result = await gatekeeper.gate({ item: ITEM, pr: REF, worktree: WORKTREE });

  assert.equal(result.green, false);
  assert.equal(
    result.summary,
    "No verdict after 2 minutes: still waiting for GitHub to show fedcba9 as the head of the pull request",
  );
  assert.deepEqual(sleeps, [30_000, 30_000, 30_000]);
});

test("a worktree whose head cannot be read fails the gate before anything is asked", async () => {
  const { gatekeeper, calls, pushes } = setup({
    prs: [PR],
    worktreeHead: new Error("fatal: not a git repository"),
  });

  await assert.rejects(
    gatekeeper.gate({ item: ITEM, pr: REF, worktree: WORKTREE }),
    /^Error: git rev-parse HEAD failed in \/repo\/\.nightshift\/worktrees\/todo-1: fatal: not a git repository$/,
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(pushes, []);
});

test("a red quality gate comes back with the agent's note and the findings", async () => {
  const asked: ReviewRequest[] = [];
  const { gatekeeper, sonarCalls, sleeps } = setup({
    prs: [PR],
    analyses: [analysis("ERROR")],
    reviewer: async (request) => {
      asked.push(request);
      return "  1. src/list.ts:12: remove the unused variable.\n";
    },
  });

  const result = await gatekeeper.gate({ item: ITEM, pr: REF });

  assert.deepEqual(result, {
    green: false,
    summary: "SonarQube quality gate failed",
    findings: `1. src/list.ts:12: remove the unused variable.\n\nReported by the gate:\n${RAW_FINDINGS}`,
    sha: SHA,
    checks: [LISTED],
  });
  assert.deepEqual(asked, [
    { item: ITEM, pr: 7, summary: "SonarQube quality gate failed", findings: RAW_FINDINGS },
  ]);
  assert.deepEqual(sonarCalls, ["gate 7", "issues 7 20", "hotspots 7 20"]);
  assert.deepEqual(sleeps, []);
});

test("without a usable note the findings go to the Coder as they are", async () => {
  const red = { prs: [PR], analyses: [analysis("ERROR")] };
  const none = setup(red);
  const broken = setup({
    ...red,
    reviewer: async () => {
      throw new Error("the model is down");
    },
  });
  const silent = setup({ ...red, reviewer: async () => "  " });

  for (const { gatekeeper } of [none, broken, silent]) {
    assert.equal((await gatekeeper.gate({ item: ITEM, pr: REF })).findings, RAW_FINDINGS);
  }
});

test("the findings stay within what the workflow keeps", async () => {
  const { gatekeeper } = setup({
    prs: [PR],
    analyses: [analysis("ERROR")],
    issueMessage: "y".repeat(200),
    checks: [
      Array.from({ length: 60 }, (_, n) => ({ ...FAILED, name: `lint-${"n".repeat(40)}-${n}` })),
    ],
    reviewer: async () => "n".repeat(5000),
  });

  const { findings } = await gatekeeper.gate({ item: ITEM, pr: REF });

  assert.ok(findings.length <= 4000, String(findings.length));
  assert.match(findings, /^n{1500}\n\nReported by the gate:\nFailed GitHub checks:\n- lint-/);
});

test("a failed check alone is red without asking SonarQube for findings", async () => {
  const asked: ReviewRequest[] = [];
  const { gatekeeper, sonarCalls } = setup({
    prs: [PR],
    checks: [[PASSED, FAILED]],
    analyses: [undefined],
    reviewer: async (request) => {
      asked.push(request);
      return "Fix lint.";
    },
  });

  assert.deepEqual(await gatekeeper.gate({ item: ITEM, pr: REF }), {
    green: false,
    summary: "GitHub checks failed (lint)",
    findings: "Fix lint.\n\nReported by the gate:\nFailed GitHub checks:\n- lint: failure",
    // No analysis, and GitHub named no commit on a check: the verdict names none either.
    checks: [LISTED, { name: "lint", state: "failed" }],
  });
  assert.deepEqual(sonarCalls, []);
  assert.equal(asked.length, 1);
});

test("a red gate whose details cannot be read is still red", async () => {
  let asked = 0;
  const { gatekeeper } = setup({
    prs: [PR],
    analyses: [analysis("ERROR")],
    sonarDown: true,
    reviewer: async () => {
      asked += 1;
      return "note";
    },
  });

  assert.deepEqual(await gatekeeper.gate({ item: ITEM, pr: REF }), {
    green: false,
    summary: "SonarQube quality gate failed",
    findings: "",
    sha: SHA,
    checks: [LISTED],
  });
  // Nothing to word.
  assert.equal(asked, 0);
});

test("a gate with no verdict in time is not green and says what it waited for", async () => {
  const { gatekeeper, sleeps, calls } = setup({
    prs: [PR],
    checks: [[RUNNING]],
    analyses: [undefined],
  });

  const result = await gatekeeper.gate({ item: ITEM, pr: REF });

  assert.equal(result.green, false);
  assert.equal(
    result.summary,
    "No verdict after 2 minutes: still waiting for the SonarQube analysis of abc1234 and GitHub checks (check)",
  );
  assert.match(result.findings, /^No verdict after 2 minutes: .*\.\nMake sure the branch builds/);
  assert.deepEqual(sleeps, [30_000, 30_000, 30_000]);
  assert.equal(calls.length, 4);
});

test("a gate with no verdict in time lists the checks of its last reading, and no commit it does not know", async () => {
  const { gatekeeper } = setup({
    prs: [PR],
    checks: [[{ ...RUNNING, sha: SHA }], [RUNNING]],
    analyses: [undefined],
  });

  const result = await gatekeeper.gate({ item: ITEM, pr: REF });

  assert.equal(result.sha, undefined);
  assert.deepEqual(result.checks, [{ name: "check", state: "pending" }]);
});

test("the gate logs the commit of each check run itself, so a stale run of the commit before is no flaky check", async (t) => {
  const NEW = "fedcba98765";
  const passed: Check = { name: "lint", state: "passed", result: "success", sha: NEW };
  const input = { item: itemToJson(ITEM), pr: REF };
  /** The two verdicts of a gate that reads `lint` failed on `sha`, then passed on the new head. */
  const twice = async (sha: string) => {
    const { gatekeeper } = setup({
      prs: [{ ...PR, headSha: NEW }],
      checks: [[{ ...FAILED, sha }], [passed]],
      analyses: [undefined, analysis("OK", NEW)],
    });
    const { runLog, options } = taskFixture(tempDir(t));
    const deps = { ...options.deps, gatekeeper };
    assert.equal((await gateStep(deps, input)).green, false);
    assert.equal((await gateStep(deps, input)).green, true);
    return runLog.entries();
  };

  // GitHub listed the run of the commit before for the new head: it keeps the commit it ran on.
  const stale = await twice(SHA);

  assert.deepEqual(
    stale.map((entry) => [entry.event, entry.detail]),
    [
      [
        "gate.failed",
        {
          pr: 7,
          summary: "GitHub checks failed (lint)",
          sha: SHA,
          checks: [{ name: "lint", state: "failed", sha: SHA }],
        },
      ],
      [
        "gate.passed",
        {
          pr: 7,
          summary: "SonarQube quality gate passed, 1 GitHub check passed",
          sha: NEW,
          checks: [{ name: "lint", state: "passed", sha: NEW }],
        },
      ],
    ],
  );
  assert.deepEqual(unrecordedFlaky(stale, ITEM.id), []);
  // The same two readings of one commit are a flaky check.
  assert.deepEqual(unrecordedFlaky(await twice(NEW), ITEM.id), [
    { check: "lint", source: "github", sha: NEW },
  ]);
});

test("the gate rides out a service that is down for a while", async () => {
  const outage = new HttpError("GitHub GET /check-runs", 503, "");
  const { gatekeeper, sleeps } = setup({
    prs: [PR],
    checks: [outage, new Error("ECONNRESET"), [PASSED]],
  });

  assert.equal((await gatekeeper.gate({ item: ITEM, pr: REF })).green, true);
  assert.deepEqual(sleeps, [30_000, 30_000]);
});

test("the gate keeps the last reading through an outage, and fails with none at all", async () => {
  const outage = new HttpError("SonarQube GET /api/project_pull_requests/list", 503, "");
  const late = setup({ prs: [PR], checks: [[RUNNING]], analyses: [undefined, outage] });
  const never = setup({ prs: [PR], analyses: [outage] });

  assert.match(
    (await late.gatekeeper.gate({ item: ITEM, pr: REF })).summary,
    /^No verdict after 2 minutes: still waiting for the SonarQube analysis/,
  );
  await assert.rejects(never.gatekeeper.gate({ item: ITEM, pr: REF }), /failed: 503/);
  assert.equal(never.sleeps.length, 3);
});

test("the gate does not wait on an answer that will not change", async () => {
  const denied = new HttpError("SonarQube GET /api/project_pull_requests/list", 401, "");
  const refused = setup({ prs: [PR], analyses: [denied] });
  const missing = setup();

  await assert.rejects(refused.gatekeeper.gate({ item: ITEM, pr: REF }), /failed: 401/);
  await assert.rejects(missing.gatekeeper.gate({ item: ITEM, pr: REF }), /failed: 404/);
  assert.deepEqual([...refused.sleeps, ...missing.sleeps], []);
});

test("merge squashes the commit the gate is green for", async () => {
  const { gatekeeper, calls, prs } = setup({ prs: [PR] });

  assert.deepEqual(await gatekeeper.merge({ item: ITEM, pr: REF }), { merged: true });
  assert.deepEqual(calls, [`checks ${SHA}`, `merge 7 ${SHA} squash`]);
  assert.equal(prs[0]?.merged, true);
});

test("a merged pull request is not merged again", async () => {
  const { gatekeeper, calls } = setup({ prs: [{ ...PR, state: "closed", merged: true }] });

  assert.deepEqual(await gatekeeper.merge({ item: ITEM, pr: REF }), { merged: true });
  assert.deepEqual(calls, []);
});

test("a pull request that was closed is not merged", async () => {
  const { gatekeeper, calls } = setup({ prs: [{ ...PR, state: "closed" }] });

  assert.deepEqual(await gatekeeper.merge({ item: ITEM, pr: REF }), {
    merged: false,
    reason: "Pull request #7 was closed without a merge",
  });
  assert.deepEqual(calls, []);
});

test("nothing merges unless the gate is green for the head", async () => {
  const red = setup({ prs: [PR], analyses: [analysis("ERROR")] });
  const moved = setup({ prs: [PR], analyses: [analysis("OK", "older")] });
  const running = setup({ prs: [PR], checks: [[RUNNING]] });

  for (const { gatekeeper, calls } of [red, moved, running]) {
    assert.deepEqual(await gatekeeper.merge({ item: ITEM, pr: REF }), {
      merged: false,
      reason: "The gate is not green for abc1234, the head of #7",
    });
    assert.deepEqual(calls, [`checks ${SHA}`]);
  }
});

test("a merge GitHub refuses comes back with its reason", async () => {
  const blocked = setup({
    prs: [PR],
    merge: { merged: false, message: "405 Pull Request is not mergeable" },
  });
  const mute = setup({ prs: [PR], merge: { merged: false, message: "" } });

  assert.deepEqual(await blocked.gatekeeper.merge({ item: ITEM, pr: REF }), {
    merged: false,
    reason: "405 Pull Request is not mergeable",
  });
  assert.deepEqual(await mute.gatekeeper.merge({ item: ITEM, pr: REF }), {
    merged: false,
    reason: "GitHub did not merge the pull request",
  });
});

test("the merge of an item from a GitHub issue closes the issue with a link to the pull request", async () => {
  const { gatekeeper, calls, comments, logged } = setup({ prs: [PR] });

  assert.deepEqual(await gatekeeper.merge({ item: ISSUE_ITEM, pr: REF }), { merged: true });

  assert.deepEqual(calls, [
    `checks ${SHA}`,
    `merge 7 ${SHA} squash`,
    "issue 42",
    "close issue 42",
    "comment 42",
  ]);
  assert.deepEqual(comments, [
    `The Night Shift crew merged pull request #7 for this issue and closed it: ${URL}`,
  ]);

  // The step runs again after a restart: the pull request is merged and the issue closed.
  assert.deepEqual(await gatekeeper.merge({ item: ISSUE_ITEM, pr: REF }), { merged: true });

  assert.deepEqual(calls.slice(5), ["issue 42"]);
  assert.equal(comments.length, 1);
  assert.deepEqual(logged, []);
});

test("a pull request merged before a restart still has its open issue closed", async () => {
  const merged = { ...PR, state: "closed", merged: true } as const;
  const open = setup({ prs: [merged] });
  const closed = setup({ prs: [merged], issue: "closed" });

  assert.deepEqual(await open.gatekeeper.merge({ item: ISSUE_ITEM, pr: REF }), { merged: true });
  assert.deepEqual(await closed.gatekeeper.merge({ item: ISSUE_ITEM, pr: REF }), { merged: true });

  assert.deepEqual(open.calls, ["issue 42", "close issue 42", "comment 42"]);
  // GitHub closed it for the `Closes #42` of the pull request: nothing is said on it.
  assert.deepEqual(closed.calls, ["issue 42"]);
  assert.deepEqual(closed.comments, []);
});

test("an issue that cannot be closed is logged and the item stays merged", async () => {
  const { gatekeeper, calls, logged } = setup({ prs: [PR], issueDown: true });
  const mute = setup({ prs: [PR], issueDown: true, silent: true });

  assert.deepEqual(await gatekeeper.merge({ item: ISSUE_ITEM, pr: REF }), { merged: true });
  assert.deepEqual(await mute.gatekeeper.merge({ item: ISSUE_ITEM, pr: REF }), { merged: true });

  assert.deepEqual(calls, [`checks ${SHA}`, `merge 7 ${SHA} squash`, "issue 42"]);
  assert.equal(logged.length, 1);
  assert.equal(logged[0]?.event, "pr.summary.failed");
  assert.equal(logged[0]?.fields.item, "github-issue-42");
  assert.equal(logged[0]?.fields.role, "gatekeeper");
  assert.equal(logged[0]?.fields.detail?.pr, 7);
  assert.match(
    String(logged[0]?.fields.detail?.error),
    /^Closing issue #42 after the merge failed: .*GitHub GET \/issues\/42/,
  );
});

test("a pull request that did not merge leaves the issue of its item alone", async () => {
  const closed = setup({ prs: [{ ...PR, state: "closed" }] });
  const red = setup({ prs: [PR], analyses: [analysis("ERROR")] });
  const refused = setup({ prs: [PR], merge: { merged: false, message: "405 Not mergeable" } });

  for (const { gatekeeper, calls } of [closed, red, refused]) {
    assert.equal((await gatekeeper.merge({ item: ISSUE_ITEM, pr: REF })).merged, false);
    assert.ok(!calls.some((call) => call.includes("issue")));
  }
});

test("giving up labels the pull request, says why once and closes it", async () => {
  const { gatekeeper, calls, comments, prs } = setup({ prs: [PR] });
  const request = { item: ITEM, pr: REF, reason: "Not green after 3 revise rounds" };

  await gatekeeper.giveUp(request);

  assert.deepEqual(calls, ["label 7 needs-human", "comment 7", "close 7"]);
  assert.equal(prs[0]?.state, "closed");
  assert.equal(comments.length, 1);
  assert.ok(comments[0]?.startsWith(`${GIVE_UP_MARKER}\nThe Night Shift crew stopped work`));
  assert.ok(comments[0]?.endsWith("\n\nNot green after 3 revise rounds"));

  // The step runs again after a kill: nothing is said or closed twice.
  await gatekeeper.giveUp(request);

  assert.deepEqual(calls.slice(3), ["label 7 needs-human"]);
  assert.equal(comments.length, 1);
});

test("a run killed between the comment and the close only closes", async () => {
  const { gatekeeper, calls } = setup({ prs: [PR], comments: [`${GIVE_UP_MARKER}\nearlier`] });

  await gatekeeper.giveUp({ item: ITEM, pr: REF, reason: "r" });

  assert.deepEqual(calls, ["label 7 needs-human", "close 7"]);
});

test("giving up labels the GitHub issue an item came from", async () => {
  const both = setup({ prs: [PR] });
  const issueOnly = setup();
  const nothing = setup();

  await both.gatekeeper.giveUp({ item: ISSUE_ITEM, pr: REF, reason: "r" });
  await issueOnly.gatekeeper.giveUp({ item: ISSUE_ITEM, reason: "r" });
  await nothing.gatekeeper.giveUp({ item: ITEM, reason: "r" });

  assert.deepEqual(both.calls, [
    "label 42 needs-human",
    "label 7 needs-human",
    "comment 7",
    "close 7",
  ]);
  assert.deepEqual(issueOnly.calls, ["label 42 needs-human"]);
  assert.deepEqual(nothing.calls, []);
});

test("in the workflow a red gate goes back to the Coder and the green one merges", async (t) => {
  const { gatekeeper, calls, comments, pushes } = setup({
    analyses: [analysis("ERROR"), analysis("OK")],
  });
  const { world, options } = taskFixture(tempDir(t));

  const result = await runTask({ ...options, deps: { ...options.deps, gatekeeper } });

  assert.equal(result.entry?.outcome, "merged");
  assert.equal(result.entry?.pr, URL);
  assert.equal(result.entry?.reviseRounds, 1);
  assert.deepEqual(result.entry?.detail, {
    gate: "SonarQube quality gate passed, 1 GitHub check passed",
  });
  assert.match(
    String(world.startsOf("code")[1]?.prompt),
    /did not pass the quality gate\. Findings:\nSonarQube quality gate conditions not met:\n- new_coverage is 61\.5/,
  );
  // One pull request for both rounds, pushed to twice and merged once. Its one summary comment
  // is written when it opens and updated after the revise round.
  assert.equal(pushes.length, 2);
  assert.deepEqual(
    calls.filter((call) => !call.startsWith("checks")),
    [
      `find ${BRANCH}`,
      `create ${BRANCH}`,
      "comment 7",
      `find ${BRANCH}`,
      "update 1",
      `merge 7 ${SHA} squash`,
    ],
  );
  assert.equal(comments.length, 1);
  assert.ok(comments[0]?.includes("- Revise rounds run: 1"));
  assert.ok(comments[0]?.includes("- [ ] no crash"));
});

test("the gatekeeper of a configuration talks to its repository and its project", async () => {
  const config = parseConfig({
    target: { repo: "acme/app" },
    sonar: { projectKey: "acme_app" },
    limits: { gateTimeoutMinutes: 1, gatePollSeconds: 30 },
  });
  const apiPr = { number: 7, html_url: URL, state: "open", head: { ref: BRANCH, sha: SHA } };
  const { fetch, requests } = fakeFetch({
    "/pulls?": { json: [apiPr] },
    "/pulls/7": { json: apiPr },
    "/check-runs": { json: { check_runs: [{ name: "check", status: "queued" }] } },
    "/status": { json: { statuses: [] } },
    "GET https://api.github.com/repos/acme/app/issues/7/comments": { json: [] },
    "POST https://api.github.com/repos/acme/app/issues/7/comments": { status: 201, json: {} },
    "/api/project_pull_requests/list": { json: { pullRequests: [] } },
  });
  const logged: RunEvent[] = [];
  const pushed: string[] = [];
  const sleeps: number[] = [];
  let time = 0;
  const gatekeeper = createGatekeeper({
    config,
    secrets: { githubToken: "gh-credential", sonarqubeToken: "sq-credential" },
    fetch,
    run: async (_command, args) => {
      pushed.push(String(args.at(-2)));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    log: (event) => void logged.push(event),
    now: () => new Date(time),
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
  });

  const pr = await gatekeeper.openPr(OPEN_REQUEST);
  const gate = await gatekeeper.gate({ item: ITEM, pr });

  assert.deepEqual(pr, { number: 7, url: URL, created: false });
  // The summary comment goes to the pull request of that repository.
  const posted = requests.find((request) => request.method === "POST");
  assert.equal(posted?.url, "https://api.github.com/repos/acme/app/issues/7/comments");
  assert.deepEqual(posted?.body, { body: renderPrSummary(OPEN_REQUEST) });
  assert.deepEqual(logged, []);
  assert.deepEqual(pushed, ["https://github.com/acme/app.git"]);
  assert.match(gate.summary, /^No verdict after 1 minute: /);
  assert.deepEqual(sleeps, [30_000, 30_000]);
  const authorization = (host: string) =>
    new Set(
      requests
        .filter((request) => request.url.startsWith(host))
        .map((request) => request.headers.Authorization),
    );
  assert.deepEqual(
    authorization("https://api.github.com/repos/acme/app/"),
    new Set(["Bearer gh-credential"]),
  );
  assert.deepEqual(
    authorization("https://sonarcloud.io/api/project_pull_requests/list?project=acme_app"),
    new Set(["Bearer sq-credential"]),
  );
});

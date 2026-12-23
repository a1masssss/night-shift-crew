import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CREW_LABEL_COLOR,
  CREW_LABEL_DESCRIPTION,
  GITHUB_ISSUES_SOURCE,
  GitHubClient,
  githubIssueItemId,
  githubIssueNumber,
  NIGHT_SHIFT_LABEL,
  SOURCE_LABEL_PREFIX,
  sourceLabel,
} from "../src/github.ts";
import { type Fetch, HttpError } from "../src/http.ts";
import { type FakeReply, fakeFetch } from "./helpers.ts";

const REPO = "https://api.github.com/repos/acme/app";

function client(routes: Record<string, FakeReply | readonly FakeReply[]>) {
  const { fetch, requests } = fakeFetch(routes);
  const github = new GitHubClient({
    repo: "acme/app",
    token: "credential",
    fetch,
    sleep: async () => {},
  });
  return { github, requests };
}

function apiPr(number: number, fields: Record<string, unknown> = {}) {
  return {
    number,
    html_url: `https://github.com/acme/app/pull/${number}`,
    state: "open",
    merged_at: null,
    head: { ref: "night/todo-1", sha: `sha${number}` },
    ...fields,
  };
}

const OPEN = {
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  state: "open",
  merged: false,
  branch: "night/todo-1",
  headSha: "sha7",
};

test("the pull request of a branch is looked up by its head, with the credential", async () => {
  const { github, requests } = client({ "/pulls?": { json: [apiPr(7)] } });

  assert.deepEqual(await github.findPullRequest("night/todo-1"), OPEN);
  assert.deepEqual(requests, [
    {
      method: "GET",
      url: `${REPO}/pulls?head=acme%3Anight%2Ftodo-1&state=all&per_page=100`,
      headers: {
        Authorization: "Bearer credential",
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "night-shift-crew",
      },
    },
  ]);
});

test("an open pull request wins over a merged one, and a closed one does not count", async () => {
  const closed = apiPr(5, { state: "closed" });
  const merged = apiPr(6, { state: "closed", merged_at: "2026-12-22T21:00:00Z" });
  const both = client({ "/pulls?": { json: [closed, merged, apiPr(7)] } });
  const past = client({ "/pulls?": { json: [closed, merged] } });
  const none = client({ "/pulls?": { json: [closed] } });

  assert.equal((await both.github.findPullRequest("night/todo-1"))?.number, 7);
  assert.deepEqual(await past.github.findPullRequest("night/todo-1"), {
    ...OPEN,
    number: 6,
    url: "https://github.com/acme/app/pull/6",
    state: "closed",
    merged: true,
    headSha: "sha6",
  });
  assert.equal(await none.github.findPullRequest("night/todo-1"), undefined);
});

test("the branches under a prefix are listed by name, page after page", async () => {
  const full = Array.from({ length: 100 }, (_, index) => ({ name: `night/item-${index}` }));
  const { github, requests } = client({
    "&page=1": { json: full },
    // What has no name, or another start, is left out.
    "&page=2": { json: [{ name: "main" }, { name: "night/last" }, {}, "noise", { name: "night" }] },
  });

  const branches = await github.branches("night/");

  assert.equal(branches.length, 101);
  assert.deepEqual(branches.slice(-2), ["night/item-99", "night/last"]);
  assert.deepEqual(
    requests.map((request) => [request.method, request.url]),
    [
      ["GET", `${REPO}/branches?per_page=100&page=1`],
      ["GET", `${REPO}/branches?per_page=100&page=2`],
    ],
  );
});

test("every pull request of a branch is listed, whatever its state, and no other branch's", async () => {
  const closed = apiPr(5, { state: "closed" });
  const merged = apiPr(6, { state: "closed", merged_at: "2026-12-22T21:00:00Z" });
  const other = apiPr(8, { head: { ref: "night/todo-10", sha: "sha8" } });
  const { github, requests } = client({ "/pulls?": { json: [closed, merged, apiPr(7), other] } });

  const pulls = await github.pullRequests("night/todo-1");

  assert.deepEqual(
    pulls.map((pr) => [pr.number, pr.state, pr.merged]),
    [
      [5, "closed", false],
      [6, "closed", true],
      [7, "open", false],
    ],
  );
  assert.deepEqual(
    requests.map((request) => request.url),
    [`${REPO}/pulls?head=acme%3Anight%2Ftodo-1&state=all&per_page=100&page=1`],
  );
});

test("a branch is deleted by its reference, and a refusal is an error with its status", async () => {
  const ref = "/git/refs/heads/night/todo-1";
  const { github, requests } = client({
    [`DELETE ${REPO}${ref}`]: [
      { status: 204 },
      { status: 422, json: { message: "Reference does not exist" } },
    ],
  });

  assert.equal(await github.deleteBranch("night/todo-1"), undefined);
  await assert.rejects(
    github.deleteBranch("night/todo-1"),
    (error) => error instanceof HttpError && error.status === 422,
  );
  // Each part of the name is encoded, and the slash between two parts is not.
  await assert.rejects(github.deleteBranch("night/a b"), /heads\/night\/a%20b failed: 404/);

  assert.deepEqual(
    requests.map((request) => [request.method, request.url, request.body]),
    [
      ["DELETE", `${REPO}${ref}`, undefined],
      ["DELETE", `${REPO}${ref}`, undefined],
      ["DELETE", `${REPO}/git/refs/heads/night/a%20b`, undefined],
    ],
  );
});

test("one pull request is read by its number", async () => {
  const { github } = client({
    "/pulls/7": { json: apiPr(7, { state: "closed", merged: true }) },
    "/pulls/8": { json: { message: "odd" } },
  });

  assert.deepEqual(await github.getPullRequest(7), { ...OPEN, state: "closed", merged: true });
  await assert.rejects(github.getPullRequest(8), /GitHub answered without a pull request/);
});

test("a pull request is created from the branch against the base", async () => {
  const { github, requests } = client({ "POST ": { status: 201, json: apiPr(7) } });

  const created = await github.createPullRequest({
    branch: "night/todo-1",
    base: "main",
    title: "Handle the empty list",
    body: "The brief.",
  });

  assert.deepEqual(created, OPEN);
  assert.equal(requests[0]?.url, `${REPO}/pulls`);
  assert.deepEqual(requests[0]?.body, {
    title: "Handle the empty list",
    head: "night/todo-1",
    base: "main",
    body: "The brief.",
  });
});

test("the checks of a commit are its check runs and its commit statuses", async () => {
  const run = (name: string, status: string, conclusion: string | null) => ({
    name,
    status,
    conclusion,
    html_url: `https://github.com/acme/app/runs/${name}`,
  });
  const { github, requests } = client({
    "/check-runs": {
      json: {
        check_runs: [
          run("check", "completed", "success"),
          run("docs", "completed", "skipped"),
          run("scan", "in_progress", null),
          run("lint", "completed", "failure"),
          run("old", "completed", "cancelled"),
        ],
      },
    },
    "/status": {
      json: {
        state: "failure",
        statuses: [
          { context: "sonar", state: "success", target_url: "https://sonarcloud.io/x" },
          { context: "deploy", state: "pending" },
          { context: "legacy", state: "error" },
        ],
      },
    },
  });

  assert.deepEqual(await github.checks("abc1234"), [
    {
      name: "check",
      state: "passed",
      result: "success",
      url: "https://github.com/acme/app/runs/check",
    },
    {
      name: "docs",
      state: "passed",
      result: "skipped",
      url: "https://github.com/acme/app/runs/docs",
    },
    { name: "scan", state: "pending", result: "in_progress" },
    {
      name: "lint",
      state: "failed",
      result: "failure",
      url: "https://github.com/acme/app/runs/lint",
    },
    {
      name: "old",
      state: "failed",
      result: "cancelled",
      url: "https://github.com/acme/app/runs/old",
    },
    { name: "sonar", state: "passed", result: "success", url: "https://sonarcloud.io/x" },
    { name: "deploy", state: "pending", result: "pending" },
    { name: "legacy", state: "failed", result: "error" },
  ]);
  assert.deepEqual(requests.map((request) => request.url).sort(), [
    `${REPO}/commits/abc1234/check-runs?per_page=100`,
    `${REPO}/commits/abc1234/status?per_page=100`,
  ]);
});

test("a check carries the commit GitHub names on it, not the one that was asked for", async () => {
  const { github } = client({
    "/check-runs": {
      json: {
        check_runs: [
          // A run GitHub still lists from the commit before.
          { name: "lint", status: "completed", conclusion: "failure", head_sha: "older00" },
          { name: "scan", status: "queued", conclusion: null, head_sha: "abc1234" },
        ],
      },
    },
    "/status": {
      json: { sha: "abc1234", statuses: [{ context: "sonar", state: "success" }] },
    },
  });

  assert.deepEqual(await github.checks("abc1234"), [
    { name: "lint", state: "failed", result: "failure", sha: "older00" },
    { name: "scan", state: "pending", result: "queued", sha: "abc1234" },
    // A commit status has no commit of its own: the combined status that lists it names one.
    { name: "sonar", state: "passed", result: "success", sha: "abc1234" },
  ]);
});

test("a commit with no checks has none", async () => {
  const { github } = client({ "/check-runs": { json: {} }, "/status": { json: {} } });

  assert.deepEqual(await github.checks("abc1234"), []);
});

test("a merge names the commit it merges", async () => {
  const { github, requests } = client({
    "PUT ": { json: { sha: "m1", merged: true, message: "Pull Request successfully merged" } },
  });

  assert.deepEqual(await github.mergePullRequest(7, "sha7", "squash"), {
    merged: true,
    message: "Pull Request successfully merged",
  });
  assert.equal(requests[0]?.url, `${REPO}/pulls/7/merge`);
  assert.deepEqual(requests[0]?.body, { sha: "sha7", merge_method: "squash" });
});

test("a pull request GitHub will not merge is an outcome, any other failure an error", async () => {
  const blocked = client({
    "PUT ": { status: 405, json: { message: "Pull Request is not mergeable" } },
  });
  const moved = client({
    "PUT ": { status: 409, json: { message: "Head branch was modified. Review and try again." } },
  });
  const down = client({ "PUT ": { status: 500, text: "oops" } });

  assert.deepEqual(await blocked.github.mergePullRequest(7, "sha7", "merge"), {
    merged: false,
    message: "GitHub PUT /repos/acme/app/pulls/7/merge failed: 405 Pull Request is not mergeable",
  });
  assert.match(
    (await moved.github.mergePullRequest(7, "sha7", "rebase")).message,
    /409 Head branch/,
  );
  await assert.rejects(down.github.mergePullRequest(7, "sha7", "squash"), /500 oops/);
});

test("closing, labelling and commenting go to the pull request as an issue", async () => {
  const { github, requests } = client({
    "PATCH ": { json: apiPr(7, { state: "closed" }) },
    "/labels": { json: [{ name: "needs-human" }] },
    "GET https://api.github.com/repos/acme/app/issues/7/comments": {
      json: [{ body: "first" }, { id: 2 }],
    },
    "POST https://api.github.com/repos/acme/app/issues/7/comments": { status: 201, json: {} },
  });

  await github.closePullRequest(7);
  await github.addLabels(7, ["needs-human"]);
  const comments = await github.comments(7);
  await github.comment(7, "Left for a human.");

  assert.deepEqual(comments, ["first", ""]);
  assert.deepEqual(
    requests.map((request) => [request.method, request.url, request.body]),
    [
      ["PATCH", `${REPO}/pulls/7`, { state: "closed" }],
      ["POST", `${REPO}/issues/7/labels`, { labels: ["needs-human"] }],
      ["GET", `${REPO}/issues/7/comments?per_page=100`, undefined],
      ["POST", `${REPO}/issues/7/comments`, { body: "Left for a human." }],
    ],
  );
});

const LABELS = [NIGHT_SHIFT_LABEL, sourceLabel("todo")];
const LABEL_EXISTS = {
  message: "Validation Failed",
  errors: [{ resource: "Label", code: "already_exists", field: "name" }],
};

function newLabel(name: string) {
  return { name, color: CREW_LABEL_COLOR, description: CREW_LABEL_DESCRIPTION };
}

/**
 * A GitHub that keeps its labels: those of the repository, where a second label of a name is
 * refused as GitHub refuses it, and those of pull request 7, where a label is added once.
 */
function labelStore() {
  const repository: Record<string, unknown>[] = [];
  const onPullRequest: string[] = [];
  const reply = (status: number, json: unknown) => ({
    status,
    text: async () => JSON.stringify(json),
  });
  const fetch: Fetch = async (url, init) => {
    const body = JSON.parse(String(init.body));
    if (url === `${REPO}/issues/7/labels`) {
      const added = body.labels.filter((label: string) => !onPullRequest.includes(label));
      onPullRequest.push(...added);
      return reply(200, onPullRequest);
    }
    if (repository.some((label) => label.name === body.name)) return reply(422, LABEL_EXISTS);
    repository.push(body);
    return reply(201, body);
  };
  const github = new GitHubClient({ repo: "acme/app", token: "credential", fetch });
  return { github, repository, onPullRequest };
}

test("the label of a work source is its name behind one prefix", () => {
  assert.equal(NIGHT_SHIFT_LABEL, "night-shift");
  assert.equal(SOURCE_LABEL_PREFIX, "source:");
  assert.equal(sourceLabel(GITHUB_ISSUES_SOURCE), "source:github-issues");
  // The name as it is: nothing is renamed or put in another case.
  assert.equal(sourceLabel("Long Files"), "source:Long Files");
});

test("labels the repository lacks are created, then added to the pull request", async () => {
  const { github, requests } = client({ "POST ": { status: 201, json: {} } });

  await github.applyLabels(7, LABELS);

  assert.deepEqual(
    requests.map((request) => [request.method, request.url, request.body]),
    [
      ["POST", `${REPO}/labels`, newLabel("night-shift")],
      ["POST", `${REPO}/labels`, newLabel("source:todo")],
      ["POST", `${REPO}/issues/7/labels`, { labels: ["night-shift", "source:todo"] }],
    ],
  );
});

test("a label the repository has already is left as it is and added all the same", async () => {
  const { github, requests } = client({
    "/app/labels": { status: 422, json: LABEL_EXISTS },
    "/issues/7/labels": { json: [{ name: "night-shift" }] },
  });

  await github.ensureLabel("night-shift");
  await github.applyLabels(7, LABELS);

  // Created or refused, and nothing else: no request changes the label that is there.
  assert.deepEqual(
    requests.map((request) => [request.method, request.url]),
    [
      ["POST", `${REPO}/labels`],
      ["POST", `${REPO}/labels`],
      ["POST", `${REPO}/labels`],
      ["POST", `${REPO}/issues/7/labels`],
    ],
  );
  assert.deepEqual(requests.at(-1)?.body, { labels: LABELS });
});

test("labelling a pull request twice leaves each label there once", async () => {
  const { github, repository, onPullRequest } = labelStore();

  await github.applyLabels(7, LABELS);
  const once = { repository: [...repository], onPullRequest: [...onPullRequest] };
  await github.applyLabels(7, LABELS);

  assert.deepEqual(repository, LABELS.map(newLabel));
  assert.deepEqual(onPullRequest, LABELS);
  assert.deepEqual({ repository, onPullRequest }, once);
});

test("a label that cannot be created is an error, and nothing is added", async () => {
  const refused = client({
    "/app/labels": { status: 403, json: { message: "Resource not accessible" } },
  });
  const down = client({ "/app/labels": { status: 500, text: "oops" } });
  const offline = client({ "/app/labels": new Error("socket hang up") });

  await assert.rejects(refused.github.applyLabels(7, LABELS), /403 Resource not accessible/);
  await assert.rejects(down.github.applyLabels(7, LABELS), /labels failed: 500 oops/);
  await assert.rejects(offline.github.applyLabels(7, LABELS), /socket hang up/);
  for (const { requests } of [refused, down, offline]) {
    assert.deepEqual(
      requests.map((request) => request.url),
      [`${REPO}/labels`],
    );
  }
});

test("labels that cannot be added to the pull request are an error", async () => {
  const { github, requests } = client({
    "/app/labels": { status: 201, json: {} },
    "/issues/7/labels": { status: 404, json: { message: "Not Found" } },
  });

  await assert.rejects(github.applyLabels(7, LABELS), /issues\/7\/labels failed: 404 Not Found/);
  assert.equal(requests.length, 3);
});

test("the comments of a pull request are listed with their ids, page after page", async () => {
  const full = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    body: `c${index + 1}`,
  }));
  const { github, requests } = client({
    "&page=1": { json: full },
    // What is not a comment with an id is left out; a comment without a text has an empty one.
    "&page=2": { json: [{ id: 101, body: "last" }, { id: 102 }, { body: "no id" }, "noise"] },
  });

  const comments = await github.listComments(7);

  assert.equal(comments.length, 102);
  assert.deepEqual(comments.slice(0, 1), [{ id: 1, body: "c1" }]);
  assert.deepEqual(comments.slice(-2), [
    { id: 101, body: "last" },
    { id: 102, body: "" },
  ]);
  assert.deepEqual(
    requests.map((request) => [request.method, request.url]),
    [
      ["GET", `${REPO}/issues/7/comments?per_page=100&page=1`],
      ["GET", `${REPO}/issues/7/comments?per_page=100&page=2`],
    ],
  );
});

test("a list of comments that never ends is read up to a limit of pages", async () => {
  const full = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, body: "" }));
  const { github, requests } = client({ "/comments": { json: full } });

  assert.equal((await github.listComments(7)).length, 3000);
  assert.equal(requests.length, 30);
  assert.ok(requests.at(-1)?.url.endsWith("page=30"));
});

test("a comment is replaced by its id, and a refusal is an error", async () => {
  const { github, requests } = client({
    "/issues/comments/55": { json: { id: 55 } },
    "/issues/comments/56": { status: 403, json: { message: "Resource not accessible" } },
  });

  await github.updateComment(55, "The new text.");

  assert.deepEqual(
    requests.map((request) => [request.method, request.url, request.body]),
    [["PATCH", `${REPO}/issues/comments/55`, { body: "The new text." }]],
  );
  await assert.rejects(github.updateComment(56, "x"), /403 Resource not accessible/);
});

test("the open issues of a label are listed without the pull requests", async () => {
  const { github, requests } = client({
    "/issues?": {
      json: [
        {
          number: 12,
          title: "Handle the empty list",
          body: "It crashes.",
          html_url: "https://github.com/acme/app/issues/12",
          labels: [{ name: "night-shift" }, "bug"],
        },
        { number: 13, title: "A pull request", pull_request: { url: "x" } },
        { number: 14, title: "No text", body: null },
        { title: "No number" },
      ],
    },
  });

  assert.deepEqual(await github.issues("night-shift"), [
    {
      number: 12,
      title: "Handle the empty list",
      body: "It crashes.",
      url: "https://github.com/acme/app/issues/12",
      labels: ["night-shift", "bug"],
    },
    { number: 14, title: "No text", body: "", url: "", labels: [] },
  ]);
  assert.equal(
    requests[0]?.url,
    `${REPO}/issues?labels=night-shift&state=open&sort=created&direction=asc&per_page=100`,
  );
});

test("the default branch is read from the repository", async () => {
  const { github, requests } = client({ "GET ": { json: { default_branch: "trunk" } } });
  const odd = client({ "GET ": { json: { name: "app" } } });

  assert.equal(await github.defaultBranch(), "trunk");
  assert.deepEqual(
    requests.map((request) => request.url),
    [REPO],
  );
  await assert.rejects(odd.github.defaultBranch(), /GitHub answered without a default branch/);
});

test("the workflow runs of a branch are listed, without what is not a run", async () => {
  const { github, requests } = client({
    "/actions/runs?": {
      json: {
        total_count: 5,
        workflow_runs: [
          {
            id: 31,
            workflow_id: 5,
            name: "CI",
            status: "completed",
            conclusion: "failure",
            head_sha: "abc123",
            created_at: "2026-12-22T21:00:00Z",
            html_url: "https://github.com/acme/app/actions/runs/31",
            run_attempt: 2,
          },
          { id: 32, workflow_id: 6, head_sha: "def456", status: "queued", conclusion: null },
          { workflow_id: 6, head_sha: "def456" },
          { id: 33, head_sha: "def456" },
          { id: 34, workflow_id: 6 },
        ],
      },
    },
  });
  const empty = client({ "/actions/runs?": { json: {} } });

  assert.deepEqual(await github.workflowRuns("release/1.x"), [
    {
      id: 31,
      workflowId: 5,
      workflow: "CI",
      status: "completed",
      conclusion: "failure",
      headSha: "abc123",
      createdAt: "2026-12-22T21:00:00Z",
      url: "https://github.com/acme/app/actions/runs/31",
    },
    {
      id: 32,
      workflowId: 6,
      workflow: "",
      status: "queued",
      conclusion: "",
      headSha: "def456",
      createdAt: "",
      url: "",
    },
  ]);
  assert.equal(requests[0]?.url, `${REPO}/actions/runs?branch=release%2F1.x&per_page=100`);
  assert.deepEqual(await empty.github.workflowRuns("main"), []);
});

test("the jobs of a workflow run are listed with how they ended", async () => {
  const { github, requests } = client({
    "/actions/runs/31/jobs": {
      json: {
        jobs: [
          { id: 1, name: "lint", status: "completed", conclusion: "success" },
          { id: 2, name: "test (22)", status: "completed", conclusion: "failure" },
          { id: 3, name: "deploy", status: "queued", conclusion: null },
        ],
      },
    },
    "/actions/runs/32/jobs": { status: 404, json: { message: "Not Found" } },
  });

  assert.deepEqual(await github.workflowJobs(31), [
    { name: "lint", conclusion: "success" },
    { name: "test (22)", conclusion: "failure" },
    { name: "deploy", conclusion: "" },
  ]);
  assert.equal(requests[0]?.url, `${REPO}/actions/runs/31/jobs?per_page=100`);
  await assert.rejects(github.workflowJobs(32), /actions\/runs\/32\/jobs failed: 404 Not Found/);
});

test("an issue is opened with its labels, and its text can be replaced", async () => {
  const answer = {
    number: 31,
    title: "Night shift report",
    body: "The report.",
    html_url: "https://github.com/acme/app/issues/31",
    labels: [{ name: "night-shift-report" }],
  };
  const { github, requests } = client({ "/issues": { json: answer } });
  const issue = {
    number: 31,
    title: "Night shift report",
    body: "The report.",
    url: "https://github.com/acme/app/issues/31",
    labels: ["night-shift-report"],
  };

  const created = await github.createIssue({
    title: "Night shift report",
    body: "The report.",
    labels: ["night-shift-report"],
  });
  await github.createIssue({ title: "Bare", body: "" });
  const updated = await github.updateIssue(31, "The report, again.");

  assert.deepEqual(created, issue);
  assert.deepEqual(updated, issue);
  assert.deepEqual(
    requests.map((request) => [request.method, request.url, request.body]),
    [
      [
        "POST",
        `${REPO}/issues`,
        { title: "Night shift report", body: "The report.", labels: ["night-shift-report"] },
      ],
      ["POST", `${REPO}/issues`, { title: "Bare", body: "", labels: [] }],
      ["PATCH", `${REPO}/issues/31`, { body: "The report, again." }],
    ],
  );
});

test("the state of an issue is read, and an issue is closed by its number", async () => {
  const { github, requests } = client({
    "GET ": [
      { json: { number: 42, state: "open" } },
      { json: { number: 42, state: "closed" } },
      {},
    ],
    "PATCH ": { json: { number: 42, state: "closed" } },
  });

  assert.equal(await github.issueState(42), "open");
  await github.closeIssue(42);
  assert.equal(await github.issueState(42), "closed");
  // An answer that does not say the issue is open is no reason to close it.
  assert.equal(await github.issueState(42), "closed");
  assert.deepEqual(
    requests.map((request) => [request.method, request.url, request.body]),
    [
      ["GET", `${REPO}/issues/42`, undefined],
      ["PATCH", `${REPO}/issues/42`, { state: "closed" }],
      ["GET", `${REPO}/issues/42`, undefined],
      ["GET", `${REPO}/issues/42`, undefined],
    ],
  );
});

test("an issue GitHub does not hand over or close is an error", async () => {
  const { github } = client({ "/issues/42": { status: 403, json: { message: "Forbidden" } } });

  await assert.rejects(github.issueState(42), /403/);
  await assert.rejects(github.closeIssue(42), /403/);
});

test("an item made from a GitHub issue knows its issue number", () => {
  const item = { source: GITHUB_ISSUES_SOURCE, title: "t", detail: "", priority: 1 };

  assert.equal(githubIssueItemId(42), "github-issue-42");
  assert.equal(githubIssueNumber({ ...item, id: githubIssueItemId(42) }), 42);
  assert.equal(githubIssueNumber({ ...item, id: "github-issue-x" }), undefined);
  assert.equal(githubIssueNumber({ ...item, source: "todo", id: "github-issue-42" }), undefined);
});

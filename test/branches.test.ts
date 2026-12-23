import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALREADY_GONE_STATUS,
  type BranchCleanup,
  type BranchCleanupApi,
  CLEANUP_LABELS,
  cleanupBranches,
  cleanupFailed,
  cleanupLine,
  cleanupLines,
  deleteItemBranch,
  deleteRemoteBranch,
  keepReason,
  NO_BRANCHES,
  NO_PULL_REQUEST,
} from "../src/branches.ts";
import { GitHubClient } from "../src/github.ts";
import type { RunEvent, RunLogFields } from "../src/runlog.ts";
import { ITEM } from "./fakes.ts";
import { type FakeReply, fakeFetch } from "./helpers.ts";

const REPO = "https://api.github.com/repos/acme/app";
const REF = `${REPO}/git/refs/heads/night/todo-1`;
const GONE = { status: 422, json: { message: "Reference does not exist" } };

function client(routes: Record<string, FakeReply | readonly FakeReply[]>) {
  const { fetch, requests } = fakeFetch(routes);
  const github = new GitHubClient({
    repo: "acme/app",
    token: "credential",
    fetch,
    sleep: async () => {},
  });
  const sent = () => requests.map((request) => `${request.method} ${request.url}`);
  return { github, requests, sent };
}

function runLog() {
  const logged: { event: RunEvent; fields: RunLogFields }[] = [];
  return {
    logged,
    log: (event: RunEvent, fields: RunLogFields) => void logged.push({ event, fields }),
  };
}

function apiPr(number: number, branch: string, state: "open" | "closed") {
  return { number, html_url: "", state, head: { ref: branch, sha: "sha" } };
}

test("a remote branch is deleted with one DELETE of its reference, slashes kept", async () => {
  const { github, requests, sent } = client({ DELETE: { status: 204 } });

  assert.deepEqual(await deleteRemoteBranch(github, "night/todo-1"), {
    branch: "night/todo-1",
    status: "deleted",
  });
  // What is not a slash is encoded, part by part.
  await deleteRemoteBranch(github, "night/a b/c#1");

  assert.deepEqual(sent(), [`DELETE ${REF}`, `DELETE ${REPO}/git/refs/heads/night/a%20b/c%231`]);
  assert.equal(requests[0]?.headers.Authorization, "Bearer credential");
  assert.equal(requests[0]?.body, undefined);
});

test("a branch that is already gone is a success, by a 404 as by a 422", async () => {
  assert.deepEqual(ALREADY_GONE_STATUS, [404, 422]);
  for (const reply of [GONE, { status: 404, json: { message: "Not Found" } }]) {
    const { github, sent } = client({ DELETE: reply });

    assert.deepEqual(await deleteRemoteBranch(github, "night/todo-1"), {
      branch: "night/todo-1",
      status: "already-gone",
    });
    assert.deepEqual(sent(), [`DELETE ${REF}`]);
  }
});

test("any other answer, and a request that throws or runs out of time, is a failure with its reason", async () => {
  const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const cases: [FakeReply, string][] = [
    [
      { status: 500, text: "upstream down" },
      "GitHub DELETE /repos/acme/app/git/refs/heads/night/todo-1 failed: 500 upstream down",
    ],
    [
      { status: 403, json: { message: "Resource not accessible" } },
      "GitHub DELETE /repos/acme/app/git/refs/heads/night/todo-1 failed: 403 Resource not accessible",
    ],
    [new Error("connect ECONNREFUSED"), "connect ECONNREFUSED"],
    [timeout, "The operation was aborted due to timeout"],
  ];
  for (const [reply, reason] of cases) {
    const { github, sent } = client({ DELETE: reply });

    assert.deepEqual(await deleteRemoteBranch(github, "night/todo-1"), {
      branch: "night/todo-1",
      status: "failed",
      reason,
    });
    // Sent once: a delete is never tried again.
    assert.deepEqual(sent(), [`DELETE ${REF}`]);
  }

  // What is thrown is not always an error, and a long reason is cut to a line's length.
  const odd = { deleteBranch: () => Promise.reject("x".repeat(2000)) };
  const failed = await deleteRemoteBranch(odd, "night/todo-1");
  assert.deepEqual(failed, { branch: "night/todo-1", status: "failed", reason: "x".repeat(500) });
});

test("the branch of an item is deleted by its name, and nothing is logged when it is gone", async () => {
  for (const [reply, status] of [
    [{ status: 204 }, "deleted"],
    [GONE, "already-gone"],
  ] as const) {
    const { github, sent } = client({ DELETE: reply });
    const { logged, log } = runLog();

    const deletion = await deleteItemBranch({ github, item: ITEM, log });

    assert.deepEqual(deletion, { branch: "night/todo-1", status });
    assert.deepEqual(sent(), [`DELETE ${REF}`]);
    assert.deepEqual(logged, []);
  }
});

test("a branch of an item that cannot be deleted is logged as a warning, and nothing is thrown", async () => {
  const { github, sent } = client({ DELETE: { status: 503, text: "try later" } });
  const { logged, log } = runLog();
  const reason = "GitHub DELETE /repos/acme/app/git/refs/heads/night/todo-1 failed: 503 try later";

  const deletion = await deleteItemBranch({ github, item: ITEM, log });

  assert.deepEqual(deletion, { branch: "night/todo-1", status: "failed", reason });
  assert.deepEqual(sent(), [`DELETE ${REF}`]);
  assert.deepEqual(logged, [
    {
      event: "worktree.cleanup.failed",
      fields: {
        item: "todo-1",
        role: "supervisor",
        detail: { error: `Remote branch night/todo-1 not deleted: ${reason}` },
      },
    },
  ]);
  // Without a log the failure is the result alone.
  assert.equal((await deleteItemBranch({ github, item: ITEM })).status, "failed");
});

test("a branch is kept without a pull request and with an open one", () => {
  assert.equal(keepReason([]), NO_PULL_REQUEST);
  assert.equal(NO_PULL_REQUEST, "no pull request");
  assert.equal(keepReason([{ number: 7, state: "open" }]), "open pull request #7");
  assert.equal(
    keepReason([
      { number: 5, state: "closed" },
      { number: 7, state: "open" },
      { number: 9, state: "open" },
    ]),
    "open pull request #7, #9",
  );
  // Closed, with or without a merge: nothing keeps the branch.
  assert.equal(keepReason([{ number: 5, state: "closed" }]), undefined);
});

/** The repository of a cleanup: its branches as GitHub lists them, and the pull requests of each. */
function cleanupRoutes(deletes: Record<string, FakeReply> = {}) {
  const pulls = (branch: string) => `/pulls?head=acme%3A${encodeURIComponent(branch)}&`;
  const names = ["night/open", "main", "night/merged", "nightly", "night/bare", "night/closed"];
  return {
    "GET https://api.github.com/repos/acme/app/branches?": {
      json: names.map((name) => ({ name })),
    },
    [pulls("night/open")]: {
      json: [apiPr(3, "night/open", "closed"), apiPr(4, "night/open", "open")],
    },
    [pulls("night/merged")]: {
      json: [{ ...apiPr(5, "night/merged", "closed"), merged_at: "2026-12-22T21:00:00Z" }],
    },
    [pulls("night/bare")]: { json: [] },
    [pulls("night/closed")]: {
      json: [apiPr(6, "night/closed", "closed"), apiPr(7, "night/closed", "closed")],
    },
    "DELETE https://api.github.com/repos/acme/app/git/refs/heads/night/closed": { status: 204 },
    "DELETE https://api.github.com/repos/acme/app/git/refs/heads/night/merged": { status: 204 },
    ...deletes,
  };
}

const READS = [
  `GET ${REPO}/branches?per_page=100&page=1`,
  `GET ${REPO}/pulls?head=acme%3Anight%2Fbare&state=all&per_page=100&page=1`,
  `GET ${REPO}/pulls?head=acme%3Anight%2Fclosed&state=all&per_page=100&page=1`,
  `GET ${REPO}/pulls?head=acme%3Anight%2Fmerged&state=all&per_page=100&page=1`,
  `GET ${REPO}/pulls?head=acme%3Anight%2Fopen&state=all&per_page=100&page=1`,
];

test("a cleanup deletes exactly the night/ branches whose pull requests are all closed", async () => {
  const { github, sent } = client(cleanupRoutes());

  const cleaned = await cleanupBranches(github, { dryRun: false });

  // In the order of the names, whatever order GitHub listed them in.
  assert.deepEqual(cleaned, [
    { branch: "night/bare", action: "kept", reason: "no pull request" },
    { branch: "night/closed", action: "deleted" },
    { branch: "night/merged", action: "deleted" },
    { branch: "night/open", action: "kept", reason: "open pull request #4" },
  ]);
  // Everything is read first; `main` and `nightly` are never asked about.
  assert.deepEqual(sent(), [
    ...READS,
    `DELETE ${REPO}/git/refs/heads/night/closed`,
    `DELETE ${REPO}/git/refs/heads/night/merged`,
  ]);
  assert.equal(cleanupFailed(cleaned), false);
  assert.deepEqual(cleanupLines(cleaned), [
    "night/bare: kept (no pull request)",
    "night/closed: deleted",
    "night/merged: deleted",
    "night/open: kept (open pull request #4)",
  ]);
});

test("a dry run of the cleanup only reads, and names what it would delete", async () => {
  const { github, requests, sent } = client(cleanupRoutes());

  const cleaned = await cleanupBranches(github, { dryRun: true });

  assert.deepEqual(cleaned, [
    { branch: "night/bare", action: "kept", reason: "no pull request" },
    { branch: "night/closed", action: "would-delete" },
    { branch: "night/merged", action: "would-delete" },
    { branch: "night/open", action: "kept", reason: "open pull request #4" },
  ]);
  assert.deepEqual(sent(), READS);
  assert.ok(requests.every((request) => request.method === "GET"));
  assert.equal(cleanupFailed(cleaned), false);
  assert.equal(
    cleanupLine({ branch: "night/closed", action: "would-delete" }),
    "night/closed: would delete",
  );
});

test("a cleanup goes on past a branch that is gone and one that cannot be deleted", async () => {
  const { github, sent } = client(
    cleanupRoutes({
      "DELETE https://api.github.com/repos/acme/app/git/refs/heads/night/closed": GONE,
      "DELETE https://api.github.com/repos/acme/app/git/refs/heads/night/merged": {
        status: 500,
        text: "down",
      },
    }),
  );

  const cleaned = await cleanupBranches(github, { dryRun: false });

  const reason = "GitHub DELETE /repos/acme/app/git/refs/heads/night/merged failed: 500 down";
  assert.deepEqual(cleaned.slice(1, 3), [
    { branch: "night/closed", action: "already-gone" },
    { branch: "night/merged", action: "failed", reason },
  ]);
  assert.equal(sent().filter((line) => line.startsWith("DELETE ")).length, 2);
  assert.equal(cleanupFailed(cleaned), true);
  assert.deepEqual(cleanupLines(cleaned).slice(1, 3), [
    "night/closed: already gone",
    `night/merged: failed (${reason})`,
  ]);
});

test("a cleanup reads every page of the branches and of the pull requests of a branch", async () => {
  const filler = Array.from({ length: 99 }, (_, index) => ({ name: `feature/${index}` }));
  const closed = Array.from({ length: 100 }, (_, index) => apiPr(index + 1, "night/a", "closed"));
  const { github, sent } = client({
    "/branches?per_page=100&page=1": { json: [...filler, { name: "night/a" }] },
    "/branches?per_page=100&page=2": { json: [{ name: "night/b" }, { name: "night/a" }] },
    "night%2Fa&state=all&per_page=100&page=1": { json: closed },
    // The one open pull request of the branch is on the second page.
    "night%2Fa&state=all&per_page=100&page=2": { json: [apiPr(101, "night/a", "open")] },
    // A pull request of another branch does not count for this one.
    "night%2Fb&state=all": { json: [apiPr(200, "night/other", "closed")] },
  });

  const cleaned = await cleanupBranches(github, { dryRun: false });

  // A branch listed twice is one branch.
  assert.deepEqual(cleaned, [
    { branch: "night/a", action: "kept", reason: "open pull request #101" },
    { branch: "night/b", action: "kept", reason: "no pull request" },
  ]);
  assert.deepEqual(sent(), [
    `GET ${REPO}/branches?per_page=100&page=1`,
    `GET ${REPO}/branches?per_page=100&page=2`,
    `GET ${REPO}/pulls?head=acme%3Anight%2Fa&state=all&per_page=100&page=1`,
    `GET ${REPO}/pulls?head=acme%3Anight%2Fa&state=all&per_page=100&page=2`,
    `GET ${REPO}/pulls?head=acme%3Anight%2Fb&state=all&per_page=100&page=1`,
  ]);
});

test("a cleanup that cannot read the pull requests of a branch deletes nothing", async () => {
  const deleted: string[] = [];
  const github: BranchCleanupApi = {
    branches: async () => ["night/a", "night/b"],
    pullRequests: async (branch) => {
      if (branch === "night/b") throw new Error("GitHub is down");
      return [{ number: 1, url: "", state: "closed", merged: true, branch, headSha: "sha" }];
    },
    deleteBranch: async (branch) => void deleted.push(branch),
  };

  await assert.rejects(cleanupBranches(github, { dryRun: false }), /GitHub is down/);

  assert.deepEqual(deleted, []);
});

test("a repository without a branch of the crew gets one line that says so", async () => {
  const { github, sent } = client({ "/branches?": { json: [{ name: "main" }] } });

  const cleaned = await cleanupBranches(github, { dryRun: false });

  assert.deepEqual(cleaned, []);
  assert.deepEqual(sent(), [`GET ${REPO}/branches?per_page=100&page=1`]);
  assert.equal(cleanupFailed(cleaned), false);
  assert.deepEqual(cleanupLines(cleaned), [NO_BRANCHES]);
  assert.equal(NO_BRANCHES, "No remote branch starts with night/.");
});

test("every action of a cleanup has its word in a line", () => {
  const actions = Object.keys(CLEANUP_LABELS) as BranchCleanup["action"][];

  assert.deepEqual(
    actions.map((action) => cleanupLine({ branch: "night/x", action })),
    [
      "night/x: deleted",
      "night/x: already gone",
      "night/x: would delete",
      "night/x: kept",
      "night/x: failed",
    ],
  );
});

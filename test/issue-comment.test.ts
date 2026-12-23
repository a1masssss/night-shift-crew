import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubClient, githubIssueItemId, type IssueComment } from "../src/github.ts";
import {
  cappedFindings,
  commentOnGivenUpIssue,
  FINDINGS_MAX_CHARS,
  GIVEN_UP_MARKER,
  type GivenUpEnd,
  givenUpComment,
  hasGivenUpComment,
  type IssueCommentApi,
  NO_FINDINGS_LINE,
  NO_PULL_REQUEST_LINE,
  truncationNote,
} from "../src/issue-comment.ts";
import type { BacklogItem } from "../src/item.ts";
import type { RunEvent, RunLogFields } from "../src/runlog.ts";
import { ITEM } from "./fakes.ts";
import { type FakeReply, fakeFetch } from "./helpers.ts";

const URL = "https://github.com/acme/app/pull/7";
const ISSUE_ITEM: BacklogItem = { ...ITEM, id: githubIssueItemId(42), source: "github-issues" };
const END: GivenUpEnd = {
  reason: "Not green after 3 revise rounds: the quality gate did not pass",
  reviseRounds: 3,
  lastError: "Coverage on new code is 61.2%, below 80%",
  pr: URL,
};
const HEADLINE = "**The Night Shift crew stopped work on this issue and left it for a human.**";
const COMMENT = [
  `${GIVEN_UP_MARKER}\n${HEADLINE}`,
  [
    `- Reason: ${END.reason}`,
    "- Revise rounds: 3",
    `- Pull request, closed without a merge: ${URL}`,
  ].join("\n"),
  "**Last check or gate findings**",
  "```text\nCoverage on new code is 61.2%, below 80%\n```",
].join("\n\n");

/** Issue 42 with its comments, in memory. A call whose name is in `failing` throws, once counted. */
function fakeGitHub(existing: readonly string[] = [], failing: readonly string[] = []) {
  const calls: string[] = [];
  const comments: IssueComment[] = existing.map((body, index) => ({ id: index + 1, body }));
  const called = (name: string, number: number) => {
    calls.push(`${name} ${number}`);
    if (failing.includes(name)) throw new Error(`${name} is down`);
  };
  const github: IssueCommentApi = {
    listComments: async (number) => {
      called("list", number);
      return [...comments];
    },
    comment: async (number, body) => {
      called("comment", number);
      comments.push({ id: comments.length + 1, body });
    },
  };
  return { github, calls, comments };
}

function runLog() {
  const logged: { event: RunEvent; fields: RunLogFields }[] = [];
  return {
    logged,
    log: (event: RunEvent, fields: RunLogFields) => void logged.push({ event, fields }),
  };
}

/** The one `notify.failed` of a comment that could not be written, as the run log holds it. */
function failure(error: string) {
  return {
    event: "notify.failed",
    fields: {
      role: "supervisor",
      detail: {
        kind: "issue-comment",
        error: `Comment on issue #42 (github-issue-42) not written: ${error}`,
      },
    },
  };
}

const API = "https://api.github.com/repos/acme/app/issues/42/comments";

/** The real client of acme/app on a `fetch` that reaches no network and a sleep that takes no time. */
function clientOn(routes: Record<string, FakeReply | readonly FakeReply[]>) {
  const { fetch, requests } = fakeFetch(routes);
  const github = new GitHubClient({
    repo: "acme/app",
    token: "github-credential",
    fetch,
    sleep: async () => {},
  });
  const lines = () => requests.map((request) => `${request.method} ${request.url}`);
  return { github, requests, lines };
}

/** A full page of comments by other people. */
function fullPage(): { id: number; body: string }[] {
  return Array.from({ length: 100 }, (_, index) => ({ id: index + 1, body: `comment ${index}` }));
}

test("the marker is the hidden comment the crew looks for, and the cap is 1500 characters", () => {
  assert.equal(GIVEN_UP_MARKER, "<!-- nightshift:given-up -->");
  assert.equal(FINDINGS_MAX_CHARS, 1500);
});

test("the comment has the marker on its first line, the reason, the rounds, the pull request and the findings in a fenced block", () => {
  const body = givenUpComment(END);

  assert.equal(body, COMMENT);
  assert.equal(body.split("\n")[0], GIVEN_UP_MARKER);
});

test("a reason over several lines is one line of the comment", () => {
  const body = givenUpComment({ ...END, reason: "  time budget\n exceeded " });

  assert.ok(body.includes("\n- Reason: time budget exceeded\n"), body);
});

test("an item without a pull request, findings, rounds or a reason says so", () => {
  const bare = givenUpComment({});

  assert.equal(
    bare,
    [
      `${GIVEN_UP_MARKER}\n${HEADLINE}`,
      `- Reason: no reason was recorded\n- Revise rounds: 0\n- ${NO_PULL_REQUEST_LINE}`,
      "**Last check or gate findings**",
      NO_FINDINGS_LINE,
    ].join("\n\n"),
  );
  assert.equal(NO_PULL_REQUEST_LINE, "No pull request was opened.");
  // Blank text is no pull request and no findings either, and no empty block is shown.
  const blank = givenUpComment({ ...END, pr: " ", lastError: " \n" });
  assert.ok(blank.includes(`- ${NO_PULL_REQUEST_LINE}`), blank);
  assert.ok(blank.endsWith(NO_FINDINGS_LINE), blank);
  assert.ok(!blank.includes("```"), blank);
});

test("findings at the cap appear in full, and longer ones are cut to it with a note", () => {
  const atCap = "x".repeat(FINDINGS_MAX_CHARS);
  const over = `${atCap}TAIL`;

  assert.equal(cappedFindings("one finding"), "```text\none finding\n```");
  assert.equal(cappedFindings(atCap), `\`\`\`text\n${atCap}\n\`\`\``);
  assert.equal(
    cappedFindings(over),
    `\`\`\`text\n${atCap}\n\`\`\`\n\nFindings truncated: the first 1500 of 1504 characters are shown.`,
  );
  assert.equal(truncationNote(1504), cappedFindings(over).split("\n").at(-1));
  assert.equal(cappedFindings(undefined), NO_FINDINGS_LINE);
});

test("a cut never leaves half of a character pair at the end of the findings", () => {
  const head = "a".repeat(FINDINGS_MAX_CHARS - 1);
  const text = `${head}😀 and more`;

  assert.equal(
    cappedFindings(text),
    `\`\`\`text\n${head}\n\`\`\`\n\n${truncationNote(text.length)}`,
  );
});

test("findings cannot end their block: the fence is longer than any run of backticks in them", () => {
  const findings = "```\n@octocat # not a heading\n````\nstill inside";

  assert.equal(cappedFindings(findings), `\`\`\`\`\`text\n${findings}\n\`\`\`\`\``);
});

test("a comment with the marker is found among the comments of the issue", async () => {
  const without = fakeGitHub(["Please fix this", "<!-- nightshift:pr-summary -->"]);
  const withMarker = fakeGitHub(["Please fix this", `${GIVEN_UP_MARKER}\nLeft for a human`]);

  assert.equal(await hasGivenUpComment(without.github, 42), false);
  assert.equal(await hasGivenUpComment(withMarker.github, 42), true);
  assert.deepEqual(without.calls, ["list 42"]);
});

test("the issue of an item left for a human gets one comment, and a restart adds none", async () => {
  const { github, calls, comments } = fakeGitHub(["Please fix this"]);
  const { logged, log } = runLog();

  await commentOnGivenUpIssue({ github, item: ISSUE_ITEM, end: END, log });

  assert.deepEqual(calls, ["list 42", "comment 42"]);
  assert.deepEqual(
    comments.map((comment) => comment.body),
    ["Please fix this", COMMENT],
  );

  // Asked again after a restart, or on a later night: the marker is found and nothing is written.
  await commentOnGivenUpIssue({ github, item: ISSUE_ITEM, end: { ...END, reviseRounds: 1 }, log });

  assert.deepEqual(calls.slice(2), ["list 42"]);
  assert.equal(comments.length, 2);
  assert.equal(comments[1]?.body, COMMENT);
  assert.deepEqual(logged, []);
});

test("an item of another source causes no call to GitHub", async () => {
  const { github, calls } = fakeGitHub();

  await commentOnGivenUpIssue({ github, item: ITEM, end: END });
  // The id alone does not make an item one of the GitHub issues.
  await commentOnGivenUpIssue({ github, item: { ...ISSUE_ITEM, source: "todo" }, end: END });

  assert.deepEqual(calls, []);
});

test("comments that cannot be read are logged, and nothing is posted", async () => {
  const { github, calls, comments } = fakeGitHub([], ["list"]);
  const { logged, log } = runLog();

  await commentOnGivenUpIssue({ github, item: ISSUE_ITEM, end: END, log });
  // Without a log the failure is swallowed all the same.
  await commentOnGivenUpIssue({ github, item: ISSUE_ITEM, end: END });

  assert.deepEqual(calls, ["list 42", "list 42"]);
  assert.deepEqual(comments, []);
  assert.deepEqual(logged, [failure("Error: list is down")]);
});

test("a comment that cannot be posted is logged and does not throw", async () => {
  const { github, calls, comments } = fakeGitHub([], ["comment"]);
  const { logged, log } = runLog();

  await commentOnGivenUpIssue({ github, item: ISSUE_ITEM, end: END, log });

  assert.deepEqual(calls, ["list 42", "comment 42"]);
  assert.deepEqual(comments, []);
  assert.deepEqual(logged, [failure("Error: comment is down")]);
});

test("the error in the log is cut to 500 characters", async () => {
  const github: IssueCommentApi = {
    listComments: () => Promise.reject(new Error("e".repeat(2000))),
    comment: async () => {},
  };
  const { logged, log } = runLog();

  await commentOnGivenUpIssue({ github, item: ISSUE_ITEM, end: END, log });

  assert.equal(String(logged[0]?.fields.detail?.error).length, 500);
});

test("on the GitHub client the comments are read page by page and the comment is posted once", async () => {
  const { github, requests, lines } = clientOn({
    [`GET ${API}`]: [{ json: fullPage() }, { json: [{ id: 101, body: "the last one" }] }],
    [`POST ${API}`]: { status: 201, json: { id: 102 } },
  });
  const { logged, log } = runLog();

  await commentOnGivenUpIssue({ github, item: ISSUE_ITEM, end: END, log });

  assert.deepEqual(lines(), [
    `GET ${API}?per_page=100&page=1`,
    `GET ${API}?per_page=100&page=2`,
    `POST ${API}`,
  ]);
  assert.deepEqual(requests[2]?.body, { body: COMMENT });
  // The list and the post go through the same request helper: the same headers, with the token.
  for (const request of requests) {
    assert.equal(request.headers.Authorization, "Bearer github-credential");
    assert.equal(request.headers["X-GitHub-Api-Version"], "2022-11-28");
  }
  assert.deepEqual(logged, []);
});

test("a marker on a later page of comments is found, and nothing is posted", async () => {
  const marked = [{ id: 201, body: `${GIVEN_UP_MARKER}\nLeft for a human last night` }];
  const { github, lines } = clientOn({
    [`GET ${API}`]: [{ json: fullPage() }, { json: fullPage() }, { json: marked }],
    [`POST ${API}`]: { status: 201, json: { id: 202 } },
  });

  await commentOnGivenUpIssue({ github, item: ISSUE_ITEM, end: END });

  assert.deepEqual(
    lines(),
    [1, 2, 3].map((page) => `GET ${API}?per_page=100&page=${page}`),
  );
});

test("a list that GitHub refuses or that times out is logged, and no post follows", async () => {
  const refused = clientOn({
    [`GET ${API}`]: { status: 500, json: { message: "Server Error" } },
    [`POST ${API}`]: { status: 201, json: { id: 1 } },
  });
  const timedOut = clientOn({
    [`GET ${API}`]: new Error("The operation was aborted due to timeout"),
    [`POST ${API}`]: { status: 201, json: { id: 1 } },
  });
  const { logged, log } = runLog();

  await commentOnGivenUpIssue({ github: refused.github, item: ISSUE_ITEM, end: END, log });
  await commentOnGivenUpIssue({ github: timedOut.github, item: ISSUE_ITEM, end: END, log });

  // A read is tried again by the client; a write never follows it.
  assert.ok(refused.lines().every((line) => line.startsWith("GET ")));
  assert.ok(timedOut.lines().every((line) => line.startsWith("GET ")));
  assert.deepEqual(logged, [
    failure("HttpError: GitHub GET /repos/acme/app/issues/42/comments failed: 500 Server Error"),
    failure("Error: The operation was aborted due to timeout"),
  ]);
});

test("a post that GitHub refuses is logged once and is not sent again", async () => {
  const { github, lines } = clientOn({
    [`GET ${API}`]: { json: [] },
    [`POST ${API}`]: { status: 403, json: { message: "Resource not accessible" } },
  });
  const { logged, log } = runLog();

  await commentOnGivenUpIssue({ github, item: ISSUE_ITEM, end: END, log });

  assert.deepEqual(lines(), [`GET ${API}?per_page=100&page=1`, `POST ${API}`]);
  assert.deepEqual(logged, [
    failure(
      "HttpError: GitHub POST /repos/acme/app/issues/42/comments failed: 403 Resource not accessible",
    ),
  ]);
  // Nothing of the request, the token least of all, is in the log.
  assert.doesNotMatch(JSON.stringify(logged), /github-credential/);
});

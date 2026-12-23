import assert from "node:assert/strict";
import { test } from "node:test";
import { githubIssueItemId, type IssueState } from "../src/github.ts";
import {
  closeIssueOfMergedItem,
  type IssueCloseApi,
  issueClosedComment,
} from "../src/issue-close.ts";
import type { BacklogItem } from "../src/item.ts";
import type { RunEvent, RunLogFields } from "../src/runlog.ts";
import { ITEM } from "./fakes.ts";

const URL = "https://github.com/acme/app/pull/7";
const PR = { number: 7, url: URL };
const ISSUE_ITEM: BacklogItem = { ...ITEM, id: githubIssueItemId(42), source: "github-issues" };
const COMMENT = `The Night Shift crew merged pull request #7 for this issue and closed it: ${URL}`;

/** Issue 42, in memory. A call whose name is in `failing` throws, after it is counted. */
function fakeGitHub(state: IssueState = "open", failing: readonly string[] = []) {
  const issue = { state };
  const calls: string[] = [];
  const comments: string[] = [];
  const called = (name: string, number: number) => {
    calls.push(`${name} ${number}`);
    if (failing.includes(name)) throw new Error(`${name} is down`);
  };
  const github: IssueCloseApi = {
    issueState: async (number) => {
      called("state", number);
      return issue.state;
    },
    closeIssue: async (number) => {
      called("close", number);
      issue.state = "closed";
    },
    comment: async (number, body) => {
      called("comment", number);
      comments.push(body);
    },
  };
  return { github, issue, calls, comments };
}

function runLog() {
  const logged: { event: RunEvent; fields: RunLogFields }[] = [];
  return {
    logged,
    log: (event: RunEvent, fields: RunLogFields) => void logged.push({ event, fields }),
  };
}

function failure(error: string) {
  return {
    event: "pr.summary.failed",
    fields: { item: "github-issue-42", role: "gatekeeper", detail: { pr: 7, error } },
  };
}

test("the comment on a closed issue links the pull request that was merged", () => {
  assert.equal(issueClosedComment(PR), COMMENT);
});

test("an issue that is still open is closed, then commented on once", async () => {
  const { github, issue, calls, comments } = fakeGitHub();
  const { logged, log } = runLog();

  await closeIssueOfMergedItem({ github, item: ISSUE_ITEM, pr: PR, log });

  assert.deepEqual(calls, ["state 42", "close 42", "comment 42"]);
  assert.equal(issue.state, "closed");
  assert.deepEqual(comments, [COMMENT]);
  assert.deepEqual(logged, []);

  // The step runs again after a restart: the closed issue is read and nothing more is done.
  await closeIssueOfMergedItem({ github, item: ISSUE_ITEM, pr: PR, log });

  assert.deepEqual(calls.slice(3), ["state 42"]);
  assert.deepEqual(comments, [COMMENT]);
});

test("an issue GitHub closed already is left as it is", async () => {
  const { github, calls, comments } = fakeGitHub("closed");

  await closeIssueOfMergedItem({ github, item: ISSUE_ITEM, pr: PR });

  assert.deepEqual(calls, ["state 42"]);
  assert.deepEqual(comments, []);
});

test("an item of another source has no issue to close", async () => {
  const { github, calls } = fakeGitHub();

  await closeIssueOfMergedItem({ github, item: ITEM, pr: PR });
  // The id alone does not make an item one of the GitHub issues.
  await closeIssueOfMergedItem({ github, item: { ...ISSUE_ITEM, source: "todo" }, pr: PR });

  assert.deepEqual(calls, []);
});

test("an issue that cannot be read or closed is logged and stays open", async () => {
  const unread = fakeGitHub("open", ["state"]);
  const unclosed = fakeGitHub("open", ["close"]);
  const { logged, log } = runLog();

  await closeIssueOfMergedItem({ github: unread.github, item: ISSUE_ITEM, pr: PR, log });
  await closeIssueOfMergedItem({ github: unclosed.github, item: ISSUE_ITEM, pr: PR, log });
  // Without a log the failure is swallowed all the same.
  await closeIssueOfMergedItem({ github: unread.github, item: ISSUE_ITEM, pr: PR });

  assert.deepEqual(unread.calls, ["state 42", "state 42"]);
  assert.deepEqual(unclosed.calls, ["state 42", "close 42"]);
  assert.equal(unclosed.issue.state, "open");
  assert.deepEqual(unclosed.comments, []);
  assert.deepEqual(logged, [
    failure("Closing issue #42 after the merge failed: Error: state is down"),
    failure("Closing issue #42 after the merge failed: Error: close is down"),
  ]);
});

test("a comment that fails after the close is logged, and a restart adds none", async () => {
  const { github, issue, calls, comments } = fakeGitHub("open", ["comment"]);
  const { logged, log } = runLog();

  await closeIssueOfMergedItem({ github, item: ISSUE_ITEM, pr: PR, log });
  await closeIssueOfMergedItem({ github, item: ISSUE_ITEM, pr: PR, log });

  assert.deepEqual(calls, ["state 42", "close 42", "comment 42", "state 42"]);
  assert.equal(issue.state, "closed");
  assert.deepEqual(comments, []);
  assert.deepEqual(logged, [
    failure("Closing issue #42 after the merge failed: Error: comment is down"),
  ]);
});

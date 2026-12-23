import assert from "node:assert/strict";
import { test } from "node:test";
import type { IssueComment } from "../src/github.ts";
import {
  acceptanceCriteria,
  NO_CRITERIA_LINE,
  PR_SUMMARY_MARKER,
  type PrSummaryApi,
  renderPrSummary,
  upsertPrSummary,
} from "../src/pr-summary.ts";
import type { RunEvent, RunLogFields } from "../src/runlog.ts";
import { ITEM } from "./fakes.ts";

const BRIEF = [
  "# Brief: todo-1",
  "",
  "## 1. Goal",
  "",
  "The empty list is handled.",
  "",
  "## 3. Acceptance criteria",
  "",
  "- [ ] An empty list gives an empty result.",
  "- [x] No exception is thrown.",
  "",
  "## 4. Tests",
  "",
  "- Add a test of the empty list.",
].join("\n");

const CHECKLIST = ["- [ ] An empty list gives an empty result.", "- [ ] No exception is thrown."];

test("the marker is the hidden comment the crew looks for", () => {
  assert.equal(PR_SUMMARY_MARKER, "<!-- nightshift:pr-summary -->");
});

test("the criteria of a brief are its lines under the heading, up to the next part", () => {
  assert.deepEqual(acceptanceCriteria(BRIEF), CHECKLIST);
});

test("plain, bulleted, numbered and checkbox lines all become unchecked boxes", () => {
  const brief = [
    "Goal: handle the empty list.",
    "Acceptance criteria:",
    "a plain line",
    "- a dash",
    "* a star",
    "+ a plus",
    "1. a number",
    "2) another number",
    "- [ ] a box",
    "- [X] a ticked box",
    "  - [] an indented box",
    "[x] a box with no bullet",
    "**Must** keep its emphasis",
    "-",
    "",
    "Tests: add one for the empty list.",
    "- not a criterion",
  ].join("\r\n");

  assert.deepEqual(acceptanceCriteria(brief), [
    "- [ ] a plain line",
    "- [ ] a dash",
    "- [ ] a star",
    "- [ ] a plus",
    "- [ ] a number",
    "- [ ] another number",
    "- [ ] a box",
    "- [ ] a ticked box",
    "- [ ] an indented box",
    "- [ ] a box with no bullet",
    "- [ ] **Must** keep its emphasis",
    "- [ ] -",
  ]);
});

test("the heading is found numbered, in bold or in any case, and the section may end the brief", () => {
  assert.deepEqual(acceptanceCriteria("3. ACCEPTANCE CRITERIA\n- one\n4. Tests\n- two"), [
    "- [ ] one",
  ]);
  assert.deepEqual(acceptanceCriteria("**Acceptance criteria**\n- one\n**Tests**\n- two"), [
    "- [ ] one",
  ]);
  assert.deepEqual(acceptanceCriteria("Acceptance criteria\n- one\n- Tests pass"), [
    "- [ ] one",
    "- [ ] Tests pass",
  ]);
});

test("a brief without the section, or with an empty one, has no criteria", () => {
  assert.deepEqual(acceptanceCriteria(""), []);
  assert.deepEqual(acceptanceCriteria("Goal: fix it.\nThe acceptance criteria are met."), []);
  assert.deepEqual(acceptanceCriteria("## Acceptance criteria\n\n## Tests\n- one"), []);
});

test("the comment shows the marker, the item, the round count and the checklist", () => {
  const body = renderPrSummary({ item: ITEM, brief: BRIEF, rounds: 2 });

  assert.equal(
    body,
    [
      "<!-- nightshift:pr-summary -->",
      "",
      "**Night Shift summary**",
      "",
      "- Source: todo",
      "- Id: `todo-1`",
      "- Title: Handle the empty list",
      "- Revise rounds run: 2",
      "",
      "**Acceptance criteria** (from the Planner's brief)",
      "",
      ...CHECKLIST,
    ].join("\n"),
  );
});

test("a pull request that opens on the first pass has run no revise round", () => {
  const item = { ...ITEM, title: "  Fix\n the   list " };
  const body = renderPrSummary({ item, brief: BRIEF, rounds: 0 });

  assert.ok(body.includes("\n- Revise rounds run: 0\n"));
  assert.ok(body.includes("\n- Title: Fix the list\n"));
});

test("a brief without criteria gives the fallback line, and a long one is cut", () => {
  const none = renderPrSummary({ item: ITEM, brief: "Goal: fix it.", rounds: 0 });
  const long = `Acceptance criteria\n${"- a criterion\n".repeat(10_000)}`;

  assert.equal(NO_CRITERIA_LINE, "No acceptance criteria found");
  assert.ok(none.endsWith("\n\nNo acceptance criteria found"));
  assert.ok(!none.includes("- [ ]"));
  assert.equal(renderPrSummary({ item: ITEM, brief: long, rounds: 0 }).length, 60_000);
});

interface FakeGitHub {
  readonly github: PrSummaryApi;
  readonly calls: string[];
  readonly comments: IssueComment[];
}

/** The comments of pull request 7, in memory. A `failure` is thrown by every call. */
function fakeGitHub(existing: readonly IssueComment[] = [], failure?: Error): FakeGitHub {
  const comments = [...existing];
  const calls: string[] = [];
  const called = (call: string) => {
    calls.push(call);
    if (failure) throw failure;
  };
  const github: PrSummaryApi = {
    listComments: async (number) => {
      called(`list ${number}`);
      return [...comments];
    },
    comment: async (number, body) => {
      called(`create ${number}`);
      comments.push({ id: 1000 + comments.length, body });
    },
    updateComment: async (id, body) => {
      called(`update ${id}`);
      const index = comments.findIndex((comment) => comment.id === id);
      comments[index] = { id, body };
    },
  };
  return { github, calls, comments };
}

const SUMMARY = { pr: 7, item: ITEM, brief: BRIEF };

test("a pull request without the comment gets one", async () => {
  const { github, calls, comments } = fakeGitHub([{ id: 1, body: "A reviewer's note." }]);

  await upsertPrSummary({ ...SUMMARY, github, rounds: 0 });

  assert.deepEqual(calls, ["list 7", "create 7"]);
  assert.deepEqual(comments.slice(1), [
    { id: 1001, body: renderPrSummary({ item: ITEM, brief: BRIEF, rounds: 0 }) },
  ]);
});

test("the comment that is there is updated by its id, and no other is written", async () => {
  const { github, calls, comments } = fakeGitHub();

  await upsertPrSummary({ ...SUMMARY, github, rounds: 0 });
  await upsertPrSummary({ ...SUMMARY, github, rounds: 1 });
  // The same after a restart: nothing but the list of comments says which one it is.
  await upsertPrSummary({ ...SUMMARY, github, rounds: 1 });

  assert.deepEqual(calls, ["list 7", "create 7", "list 7", "update 1000", "list 7", "update 1000"]);
  assert.deepEqual(comments, [
    { id: 1000, body: renderPrSummary({ item: ITEM, brief: BRIEF, rounds: 1 }) },
  ]);
});

test("the comment is found on a later page of the list", async () => {
  const others = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, body: "A note." }));
  const marked = { id: 250, body: `${PR_SUMMARY_MARKER}\nan older summary` };
  const { github, calls, comments } = fakeGitHub([...others, marked]);

  await upsertPrSummary({ ...SUMMARY, github, rounds: 3 });

  assert.deepEqual(calls, ["list 7", "update 250"]);
  assert.equal(comments.length, 101);
  assert.ok(comments.at(-1)?.body.includes("- Revise rounds run: 3"));
});

test("of two comments with the marker only the oldest is updated", async () => {
  const newer = { id: 9, body: `${PR_SUMMARY_MARKER}\nthe newer one` };
  const { github, calls, comments } = fakeGitHub([
    { id: 4, body: `${PR_SUMMARY_MARKER}\nthe older one` },
    { id: 5, body: "A note." },
    newer,
  ]);

  await upsertPrSummary({ ...SUMMARY, github, rounds: 1 });

  assert.deepEqual(calls, ["list 7", "update 4"]);
  assert.ok(comments[0]?.body.includes("- Revise rounds run: 1"));
  assert.deepEqual(comments.slice(1), [{ id: 5, body: "A note." }, newer]);
});

test("a call that fails is logged and nothing is thrown", async () => {
  const logged: { event: RunEvent; fields: RunLogFields }[] = [];
  const down = fakeGitHub([], new Error("ECONNRESET"));

  await upsertPrSummary({
    ...SUMMARY,
    github: down.github,
    rounds: 1,
    log: (event, fields) => void logged.push({ event, fields }),
  });
  // Without a log the failure is swallowed all the same.
  await upsertPrSummary({ ...SUMMARY, github: down.github, rounds: 1 });

  assert.deepEqual(down.calls, ["list 7", "list 7"]);
  assert.deepEqual(logged, [
    {
      event: "pr.summary.failed",
      fields: {
        item: "todo-1",
        role: "gatekeeper",
        detail: { pr: 7, error: "Error: ECONNRESET" },
      },
    },
  ]);
});

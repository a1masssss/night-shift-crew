import assert from "node:assert/strict";
import { test } from "node:test";
import { NEEDS_HUMAN_LABEL } from "../../src/gatekeeper.ts";
import { githubIssueNumber, type Issue } from "../../src/github.ts";
import { isBacklogItem } from "../../src/item.ts";
import {
  githubIssueItem,
  githubIssuesSource,
  isNeedsHuman,
  NIGHT_SHIFT_LABEL,
} from "../../src/scout/github-issues.ts";

const ISSUE: Issue = {
  number: 12,
  title: "Handle the\nempty list",
  body: "  It crashes on [].\n",
  url: "https://github.com/acme/app/issues/12",
  labels: ["night-shift"],
};

function fakeGitHub(issues: readonly Issue[]) {
  const asked: string[] = [];
  const github = {
    issues: async (label: string) => {
      asked.push(label);
      return [...issues];
    },
  };
  return { github, asked };
}

test("an issue becomes an item the Gatekeeper can trace back to it", () => {
  const item = githubIssueItem(ISSUE);

  assert.deepEqual(item, {
    id: "github-issue-12",
    source: "github-issues",
    title: "Handle the empty list",
    detail: "GitHub issue #12: https://github.com/acme/app/issues/12\n\nIt crashes on [].",
    priority: 1,
  });
  assert.equal(githubIssueNumber(item), 12);
});

test("an issue without a title or a text still names itself", () => {
  const item = githubIssueItem({ ...ISSUE, title: " ", body: "" });

  assert.equal(item.title, "GitHub issue #12");
  assert.equal(item.detail, "GitHub issue #12: https://github.com/acme/app/issues/12");
});

test("a long issue text is cut", () => {
  const item = githubIssueItem({ ...ISSUE, body: "x".repeat(20_000) });

  assert.equal(item.detail.length, "GitHub issue #12: ".length + ISSUE.url.length + 2 + 6000);
});

test("the source reads the issues labelled night-shift", async () => {
  const { github, asked } = fakeGitHub([ISSUE, { ...ISSUE, number: 15 }]);
  const source = githubIssuesSource({ github });

  const items = await source.collect();

  assert.equal(source.name, "github-issues");
  assert.deepEqual(
    items.map((item) => item.id),
    ["github-issue-12", "github-issue-15"],
  );
  assert.ok(items.every(isBacklogItem));
  assert.deepEqual(asked, [NIGHT_SHIFT_LABEL]);
  assert.equal(NIGHT_SHIFT_LABEL, "night-shift");
});

test("an issue the crew left for a human is not queued again", async () => {
  const { github, asked } = fakeGitHub([
    { ...ISSUE, labels: ["night-shift", NEEDS_HUMAN_LABEL] },
    { ...ISSUE, number: 15 },
  ]);

  const items = await githubIssuesSource({ github, label: "crew" }).collect();

  assert.deepEqual(
    items.map((item) => item.id),
    ["github-issue-15"],
  );
  assert.deepEqual(asked, ["crew"]);
});

test("an issue labelled needs-human is skipped without a ledger to say so", async () => {
  const { github, asked } = fakeGitHub([{ ...ISSUE, labels: ["needs-human"] }]);

  assert.deepEqual(await githubIssuesSource({ github }).collect(), []);
  assert.deepEqual(asked, [NIGHT_SHIFT_LABEL]);
});

test("an issue with no labels or only other labels is queued as it is", async () => {
  const kept: Issue[] = [
    { ...ISSUE, labels: [] },
    { ...ISSUE, number: 15, labels: ["bug"] },
    { ...ISSUE, number: 16, labels: ["needs-human-review"] },
  ];
  const { github } = fakeGitHub(kept);

  assert.deepEqual(await githubIssuesSource({ github }).collect(), kept.map(githubIssueItem));
});

test("of several issues only those labelled needs-human are left out, the rest in order", async () => {
  const { github } = fakeGitHub([
    { ...ISSUE, labels: [] },
    { ...ISSUE, number: 15, labels: [NEEDS_HUMAN_LABEL, "bug"] },
    { ...ISSUE, number: 16, labels: ["bug"] },
  ]);

  const items = await githubIssuesSource({ github }).collect();

  assert.deepEqual(
    items.map((item) => item.id),
    ["github-issue-12", "github-issue-16"],
  );
});

test("the needs-human label is matched whole, whatever its case", async () => {
  const { github } = fakeGitHub([{ ...ISSUE, labels: ["night-shift", "Needs-Human"] }]);

  assert.deepEqual(await githubIssuesSource({ github }).collect(), []);
  assert.equal(isNeedsHuman({ labels: ["NEEDS-HUMAN"] }), true);
  assert.equal(isNeedsHuman({ labels: ["bug", NEEDS_HUMAN_LABEL] }), true);
  assert.equal(isNeedsHuman({ labels: [] }), false);
  assert.equal(isNeedsHuman({ labels: ["needs-human-review", "not-needs-human"] }), false);
});

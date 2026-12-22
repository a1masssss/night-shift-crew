import assert from "node:assert/strict";
import { test } from "node:test";
import { githubIssueNumber, type WorkflowJob, type WorkflowRun } from "../../src/github.ts";
import { isBacklogItem, itemSlug } from "../../src/item.ts";
import {
  type GitHubCiApi,
  githubCiItem,
  githubCiItemId,
  githubCiSource,
} from "../../src/scout/github-ci.ts";

const SHA = "3f2c9a7d5b1e4c8f6a0d2b4e6f8a1c3e5d7b9f01";

/** A failed run of the workflow CI, unless the fields say otherwise. */
function run(fields: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 31,
    workflowId: 5,
    workflow: "CI",
    status: "completed",
    conclusion: "failure",
    headSha: SHA,
    createdAt: "2026-12-22T21:00:00Z",
    url: "https://github.com/acme/app/actions/runs/31",
    ...fields,
  };
}

const PASSED = { conclusion: "success" };
const EARLIER = "2026-12-22T20:00:00Z";

/** A GitHub whose default branch is `trunk`, with these runs on it and these jobs by run id. */
function fakeGitHub(
  runs: readonly WorkflowRun[],
  jobs: Readonly<Record<number, readonly WorkflowJob[]>> = {},
) {
  const asked: string[] = [];
  const github: GitHubCiApi = {
    defaultBranch: async () => {
      asked.push("default branch");
      return "trunk";
    },
    workflowRuns: async (branch) => {
      asked.push(`runs of ${branch}`);
      return [...runs];
    },
    workflowJobs: async (runId) => {
      asked.push(`jobs of ${runId}`);
      return [...(jobs[runId] ?? [])];
    },
  };
  return { github, asked };
}

async function idsOf(runs: readonly WorkflowRun[]): Promise<string[]> {
  const items = await githubCiSource({ github: fakeGitHub(runs).github }).collect();
  return items.map((item) => item.id);
}

test("a failed run becomes an item that names the workflow, the run and its failed jobs", () => {
  const item = githubCiItem(run({ workflow: "Build and\ntest" }), "main", ["lint", "test (22)"]);

  assert.deepEqual(item, {
    id: `github-ci-5-${SHA}`,
    source: "github-ci",
    title: "Fix the failed Build and test run on main",
    detail: [
      "The latest GitHub Actions run of Build and test on main failed: https://github.com/acme/app/actions/runs/31",
      `Commit: ${SHA}`,
      "Failed jobs: lint, test (22)",
    ].join("\n\n"),
    priority: 1,
  });
  assert.ok(isBacklogItem(item));
  // The id is safe as a branch name as it is, and the item is not taken for a GitHub issue.
  assert.equal(itemSlug(item.id), item.id);
  assert.equal(githubIssueNumber(item), undefined);
});

test("a workflow without a name is named by its id", () => {
  const item = githubCiItem(run({ workflow: " " }), "main", ["build"]);

  assert.equal(item.title, "Fix the failed workflow 5 run on main");
  assert.match(item.detail, /^The latest GitHub Actions run of workflow 5 on main failed: /);
});

test("the source yields one item for each workflow whose latest run failed", async () => {
  const { github } = fakeGitHub([
    run(),
    run({ id: 32, workflowId: 6, workflow: "Deploy", ...PASSED }),
    run({ id: 33, workflowId: 7, workflow: "Docs", headSha: "beef" }),
  ]);
  const source = githubCiSource({ github });

  const items = await source.collect();

  assert.equal(source.name, "github-ci");
  assert.deepEqual(
    items.map((item) => [item.id, item.title]),
    [
      [`github-ci-5-${SHA}`, "Fix the failed CI run on trunk"],
      ["github-ci-7-beef", "Fix the failed Docs run on trunk"],
    ],
  );
  assert.ok(items.every(isBacklogItem));
});

test("a workflow that failed before and passes now yields nothing", async () => {
  const failedBefore = run({ id: 30, createdAt: EARLIER, headSha: "old" });
  const passesNow = run({ id: 31, ...PASSED });

  assert.deepEqual(await idsOf([passesNow, failedBefore]), []);
  // The latest run is the one created last, in whatever order the runs are listed.
  assert.deepEqual(await idsOf([failedBefore, passesNow]), []);
  assert.deepEqual(await idsOf([run({ id: 30, createdAt: EARLIER, ...PASSED }), run()]), [
    `github-ci-5-${SHA}`,
  ]);
});

test("of two runs created at the same time the first one listed is the latest", async () => {
  assert.deepEqual(await idsOf([run({ id: 32, ...PASSED }), run()]), []);
  assert.deepEqual(await idsOf([run(), run({ id: 30, ...PASSED })]), [`github-ci-5-${SHA}`]);
});

test("a latest run that is not over, or ended without failing, yields nothing", async () => {
  const failedBefore = (workflowId: number) => run({ id: 30, workflowId, createdAt: EARLIER });
  const latest = [
    { status: "in_progress", conclusion: "" },
    { status: "queued", conclusion: "" },
    { conclusion: "cancelled" },
    { conclusion: "timed_out" },
    { conclusion: "skipped" },
    // Not over, whatever conclusion it still carries.
    { status: "in_progress", conclusion: "failure" },
  ];
  const runs = latest.flatMap((fields, index) => [
    run({ id: 40 + index, workflowId: index, ...fields }),
    failedBefore(index),
  ]);
  const { github, asked } = fakeGitHub(runs);

  assert.deepEqual(await githubCiSource({ github }).collect(), []);
  assert.deepEqual(asked, ["default branch", "runs of trunk"]);
});

test("the detail lists the jobs that failed, in their order, and no other", async () => {
  const { github } = fakeGitHub([run()], {
    31: [
      { name: "lint", conclusion: "success" },
      { name: "test (22)", conclusion: "failure" },
      { name: "docs", conclusion: "skipped" },
      { name: "build\nall", conclusion: "failure" },
      { name: "deploy", conclusion: "cancelled" },
    ],
  });

  const [item] = await githubCiSource({ github }).collect();

  assert.deepEqual(item?.detail.split("\n\n"), [
    "The latest GitHub Actions run of CI on trunk failed: https://github.com/acme/app/actions/runs/31",
    `Commit: ${SHA}`,
    "Failed jobs: test (22), build all",
  ]);
});

test("a failed run without a failed job is still an item, and says so", async () => {
  const { github } = fakeGitHub([run()], { 31: [{ name: "lint", conclusion: "success" }] });

  const items = await githubCiSource({ github }).collect();

  assert.deepEqual(
    items.map((item) => item.id),
    [`github-ci-5-${SHA}`],
  );
  assert.match(String(items[0]?.detail), /\n\nNo failed jobs were reported\.$/);
  assert.equal(githubCiItem(run(), "main", []).detail.split("\n\n").length, 3);
});

test("the id is the workflow and the commit, whatever the run", async () => {
  const first = await idsOf([run()]);
  const rerun = await idsOf([run({ id: 99, createdAt: "2026-12-22T23:00:00Z", url: "other" })]);
  const otherCommit = await idsOf([run({ headSha: "0000aaaa" })]);
  const otherWorkflow = await idsOf([run({ workflowId: 6 })]);

  assert.deepEqual(first, [`github-ci-5-${SHA}`]);
  assert.deepEqual(rerun, first);
  assert.notDeepEqual(otherCommit, first);
  assert.notDeepEqual(otherWorkflow, first);
  assert.equal(githubCiItemId({ workflowId: 6, headSha: "0000aaaa" }), "github-ci-6-0000aaaa");
});

test("the runs are read on the default branch, and the jobs of the failed runs only", async () => {
  const { github, asked } = fakeGitHub([
    run(),
    run({ id: 30, createdAt: EARLIER }),
    run({ id: 32, workflowId: 6, ...PASSED }),
    run({ id: 33, workflowId: 7 }),
  ]);

  await githubCiSource({ github }).collect();

  assert.deepEqual(asked, ["default branch", "runs of trunk", "jobs of 31", "jobs of 33"]);
});

test("a branch without runs yields nothing", async () => {
  const { github, asked } = fakeGitHub([]);

  assert.deepEqual(await githubCiSource({ github }).collect(), []);
  assert.deepEqual(asked, ["default branch", "runs of trunk"]);
});

test("a failure of GitHub is the failure of the scan", async () => {
  const down = async () => {
    throw new Error("GitHub GET /repos/acme/app failed: 503");
  };
  const { github } = fakeGitHub([run()]);

  for (const call of ["defaultBranch", "workflowRuns", "workflowJobs"] as const) {
    const source = githubCiSource({ github: { ...github, [call]: down } });
    await assert.rejects(source.collect(), /GitHub GET \/repos\/acme\/app failed: 503/);
  }
});

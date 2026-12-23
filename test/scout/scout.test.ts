import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parseConfig, SOURCE_NAMES, type SourceName } from "../../src/config.ts";
import type { BacklogItem } from "../../src/item.ts";
import type { DirEntry, RepoFiles } from "../../src/scout/repo-files.ts";
import {
  createScout,
  createSources,
  DEFAULT_SOURCE_TIMEOUT_MS,
  defineScoutWorkflow,
  readScan,
  SCOUT_WORKFLOW_ID,
  Scout,
  sourceTool,
  sourceWeight,
} from "../../src/scout/scout.ts";
import type { WorkSource } from "../../src/scout/source.ts";
import type { RunCommand } from "../../src/worktree.ts";
import { fakeFetch } from "../helpers.ts";

function item(id: string, priority: number, source = "todo"): BacklogItem {
  return { id, source, title: `Do ${id}`, detail: "", priority };
}

/** A source that yields what it is given, or fails with it, and counts its scans. */
function fakeSource(name: SourceName, result: readonly BacklogItem[] | Error | string) {
  const scans = { count: 0 };
  const source: WorkSource = {
    name,
    collect: async () => {
      scans.count += 1;
      if (Array.isArray(result)) return [...result];
      throw result;
    },
  };
  return { source, scans };
}

test("a source is a read-only Omega tool with a time limit", () => {
  const { source } = fakeSource("github-issues", []);

  const definition = sourceTool(source);

  assert.equal(definition.name, "nightshift_scout_github_issues");
  assert.match(definition.description, /github-issues source/);
  assert.deepEqual(definition.annotations, {
    readOnly: true,
    timeoutMs: DEFAULT_SOURCE_TIMEOUT_MS,
  });
  assert.equal(sourceTool(source, 9).annotations?.timeoutMs, 9);
  assert.equal(DEFAULT_SOURCE_TIMEOUT_MS, 300_000);
});

test("the scan is a workflow with one tool step for each source", () => {
  const sources = [fakeSource("sonar", []).source, fakeSource("github-issues", []).source];

  const { workflow, tools } = defineScoutWorkflow(sources);

  assert.equal(workflow.id, SCOUT_WORKFLOW_ID);
  assert.deepEqual(
    workflow.nodes.map((node) => [node.id, node.kind]),
    [
      ["input", "input"],
      ["sonar", "tool"],
      ["github_issues", "tool"],
      ["final", "output"],
    ],
  );
  assert.deepEqual(
    tools.map((definition) => definition.name),
    ["nightshift_scout_sonar", "nightshift_scout_github_issues"],
  );
});

test("the backlog is every source's items, the most urgent first", async () => {
  const sonar = fakeSource("sonar", [item("sonar-issue-a", 2, "sonar"), item("hot", 0, "sonar")]);
  const issues = fakeSource("github-issues", [item("github-issue-7", 1, "github-issues")]);
  const todo = fakeSource("todo", [item("todo-x", 4), item("todo-y", 2)]);
  const scout = new Scout({ sources: [sonar.source, issues.source, todo.source] });

  const backlog = await scout.backlog();

  assert.deepEqual(
    backlog.items.map((found) => found.id),
    ["hot", "github-issue-7", "sonar-issue-a", "todo-y", "todo-x"],
  );
  assert.deepEqual(backlog.items[0], item("hot", 0, "sonar"));
  assert.deepEqual(backlog.failures, []);
  assert.deepEqual(scout.sources, ["sonar", "github-issues", "todo"]);
  assert.deepEqual([sonar.scans.count, issues.scans.count, todo.scans.count], [1, 1, 1]);
});

test("an item two sources found is queued once", async () => {
  const first = fakeSource("sonar", [item("shared", 3, "sonar")]);
  const second = fakeSource("todo", [item("shared", 0), item("shared", 1), item("own", 5)]);

  const backlog = await new Scout({ sources: [first.source, second.source] }).backlog();

  assert.deepEqual(backlog.items, [item("shared", 3, "sonar"), item("own", 5)]);
});

test("a source that fails is reported and the others are still scanned", async () => {
  const down = fakeSource("sonar", new Error("SonarQube GET /api/issues/search failed: 503"));
  const odd = fakeSource("coverage", "no report");
  const todo = fakeSource("todo", [item("todo-x", 4)]);
  const scout = new Scout({ sources: [down.source, odd.source, todo.source] });

  const backlog = await scout.backlog();

  assert.deepEqual(backlog.items, [item("todo-x", 4)]);
  assert.deepEqual(backlog.failures, [
    { source: "sonar", error: "SonarQube GET /api/issues/search failed: 503" },
    { source: "coverage", error: "no report" },
  ]);
  assert.equal(todo.scans.count, 1);
});

test("what a source yields that is not an item is left out", async () => {
  const broken = { id: "", source: "todo", title: "No id", detail: "", priority: 1 };
  const { source } = fakeSource("todo", [broken, item("todo-x", 4)]);

  const backlog = await new Scout({ sources: [source] }).backlog();

  assert.deepEqual(backlog.items, [item("todo-x", 4)]);
});

test("every source can be scanned in one run, and each scan starts anew", async () => {
  const sources = SOURCE_NAMES.map((name, index) => fakeSource(name, [item(`${name}-1`, index)]));
  const scout = new Scout({ sources: sources.map(({ source }) => source) });

  const first = await scout.backlog();
  const second = await scout.backlog();

  assert.deepEqual(
    first.items.map((found) => found.id),
    SOURCE_NAMES.map((name) => `${name}-1`),
  );
  assert.deepEqual(second, first);
  assert.deepEqual(
    sources.map(({ scans }) => scans.count),
    SOURCE_NAMES.map(() => 2),
  );
});

/** The backlog of a GitHub issue of priority 1 and a TODO of priority 2, with the weights given. */
async function weightedBacklog(sourceWeights?: Parameters<typeof sourceWeight>[0]) {
  const issues = fakeSource("github-issues", [item("github-issue-7", 1, "github-issues")]);
  const todo = fakeSource("todo", [item("todo-x", 2)]);
  const scout = new Scout({
    sources: [issues.source, todo.source],
    ...(sourceWeights ? { sourceWeights } : {}),
  });
  return (await scout.backlog()).items.map((found) => [found.id, found.priority]);
}

test("the weight of a source is 0 unless the weights name the source", () => {
  const weights = { "github-issues": -1, todo: 0.5 } as const;

  assert.equal(sourceWeight(weights, "github-issues"), -1);
  assert.equal(sourceWeight(weights, "todo"), 0.5);
  assert.equal(sourceWeight(weights, "sonar"), 0);
  assert.equal(sourceWeight(weights, "constructor"), 0);
  assert.equal(sourceWeight({}, "todo"), 0);
});

test("without source weights, or with empty ones, the backlog is as its sources gave it", async () => {
  const unweighted = [
    ["github-issue-7", 1],
    ["todo-x", 2],
  ];

  assert.deepEqual(await weightedBacklog(), unweighted);
  assert.deepEqual(await weightedBacklog({}), unweighted);
});

test("a positive source weight is added to the priority, so the source's items run later", async () => {
  assert.deepEqual(await weightedBacklog({ "github-issues": 2 }), [
    ["todo-x", 2],
    ["github-issue-7", 3],
  ]);
});

test("a negative source weight moves the source's items earlier", async () => {
  assert.deepEqual(await weightedBacklog({ todo: -1.5 }), [
    ["todo-x", 0.5],
    ["github-issue-7", 1],
  ]);
});

test("a source the weights do not name keeps the priority it gave its items", async () => {
  assert.deepEqual(await weightedBacklog({ sonar: -5, todo: 3 }), [
    ["github-issue-7", 1],
    ["todo-x", 5],
  ]);
});

test("items the weights make equal stay in the order of their sources", async () => {
  assert.deepEqual(await weightedBacklog({ "github-issues": 1 }), [
    ["github-issue-7", 2],
    ["todo-x", 2],
  ]);
  assert.deepEqual(await weightedBacklog({ todo: -1 }), [
    ["github-issue-7", 1],
    ["todo-x", 1],
  ]);
});

test("the weight is added once, after an item two sources found is queued once", () => {
  const sources = [fakeSource("sonar", []).source, fakeSource("todo", []).source];
  const step = (nodeId: string, items: readonly BacklogItem[]) => ({
    nodeId,
    status: "succeeded",
    toolResult: { content: { source: nodeId, items } },
  });
  const output = {
    status: "succeeded",
    steps: [
      step("sonar", [item("shared", 3, "sonar")]),
      step("todo", [item("shared", 0), item("own", 2)]),
    ],
  };

  const backlog = readScan(output, sources, { sonar: 1, todo: 1 });

  assert.deepEqual(backlog.items, [item("own", 3), item("shared", 4, "sonar")]);
  assert.deepEqual(readScan(output, sources).items, [item("own", 2), item("shared", 3, "sonar")]);
});

test("a scout without sources has an empty backlog", async () => {
  assert.deepEqual(await new Scout({ sources: [] }).backlog(), { items: [], failures: [] });
});

test("a step that failed, or never ran, is a failure of its source", () => {
  const sources = (["sonar", "coverage", "todo", "dependencies"] as const).map(
    (name) => fakeSource(name, []).source,
  );

  const backlog = readScan(
    {
      status: "failed",
      steps: [
        {
          nodeId: "sonar",
          status: "succeeded",
          toolResult: { content: { source: "sonar", items: [item("hot", 0, "sonar"), "junk"] } },
        },
        { nodeId: "coverage", status: "failed", error: "Tool timed out after 300000 ms." },
        { nodeId: "todo", status: "skipped" },
      ],
    },
    sources,
  );

  assert.deepEqual(backlog.items, [item("hot", 0, "sonar")]);
  assert.deepEqual(backlog.failures, [
    { source: "coverage", error: "Tool timed out after 300000 ms." },
    { source: "todo", error: "The source's step ended skipped" },
    { source: "dependencies", error: "The scan ended failed before this source" },
  ]);
});

const CONFIG = parseConfig({
  target: { repo: "acme/app", path: "/repo" },
  sonar: { projectKey: "acme_app" },
});

const SECRETS = { githubToken: "github-credential", sonarqubeToken: "sonar-credential" };

const dir = (name: string): DirEntry => ({ name, isFile: () => false, isDirectory: () => true });
const file = (name: string): DirEntry => ({ name, isFile: () => true, isDirectory: () => false });

/** A test file with one todo test; kept as a fixture so this file spells out no marker. */
const TODO_TEST = readFileSync(
  new URL("../fixtures/skipped-tests/todo.spec.cjs.txt", import.meta.url),
  "utf8",
);

/**
 * A source file one line longer than a file may be by default, whose first line exports a
 * function with no doc comment and one parameter more than a function may have by default.
 */
const LONG_FILE = `export function list(a: 1, b: 2, c: 3, d: 4, e: 5) {}\n${"export {};\n".repeat(300)}`;

/**
 * The checkout's files: one test file, a copy of it in a worktree of the crew, and one source
 * file that is too long, has an undocumented export and a function with too many parameters.
 */
function fakeFiles() {
  const repo = resolve("/repo");
  const tree: Record<string, DirEntry[]> = {
    [repo]: [dir("test"), dir(".nightshift"), dir("src")],
    [join(repo, "src")]: [file("list.ts")],
    [join(repo, "test")]: [file("list.test.ts")],
    [join(repo, ".nightshift")]: [dir("worktrees")],
    [join(repo, ".nightshift", "worktrees")]: [file("list.test.ts")],
  };
  const read: string[] = [];
  const files: RepoFiles = {
    list: async (path) => tree[path] ?? [],
    read: async (path) => {
      read.push(path);
      return path.endsWith(".test.ts") ? TODO_TEST : LONG_FILE;
    },
  };
  return { files, read };
}

/**
 * The target repository as the ten sources see it: two APIs, two programs, a report and the
 * files of the checkout.
 */
function fakeTarget() {
  const { fetch, requests } = fakeFetch({
    "/api/issues/search": {
      json: {
        paging: { total: 1 },
        issues: [
          {
            key: "AZx1",
            rule: "typescript:S1481",
            severity: "MAJOR",
            type: "CODE_SMELL",
            component: "acme_app:src/list.ts",
            line: 12,
            message: "Remove this unused variable.",
          },
        ],
      },
    },
    "/api/hotspots/search": { json: { paging: { total: 0 }, hotspots: [] } },
    "/repos/acme/app/issues?": {
      json: [{ number: 7, title: "Handle the empty list", body: "It crashes.", html_url: "u" }],
    },
    "/repos/acme/app/actions/runs?": {
      json: {
        workflow_runs: [
          {
            id: 31,
            workflow_id: 5,
            name: "CI",
            status: "completed",
            conclusion: "failure",
            head_sha: "abc123",
            created_at: "2026-12-22T21:00:00Z",
            html_url: "r",
          },
        ],
      },
    },
    "/repos/acme/app/actions/runs/31/jobs": {
      json: { jobs: [{ name: "test", conclusion: "failure" }] },
    },
    // The repository itself: after the routes under it, which this one would answer too.
    "/repos/acme/app": { json: { default_branch: "main" } },
  });
  const commands: string[] = [];
  const outputs: Record<string, string> = {
    git: ["src/list.ts", "3", "// FIXME: off by one"].join("\0"),
    npm: JSON.stringify({ left: { current: "1.2.3", wanted: "1.2.4", latest: "1.2.4" } }),
  };
  const run: RunCommand = async (command, args, options) => {
    commands.push([command, args[0], options.cwd].join(" "));
    return { exitCode: 0, stdout: outputs[command] ?? "", stderr: "" };
  };
  const readText = () =>
    ["SF:src/list.ts", "DA:1,1", "DA:2,0", "DA:3,0", "end_of_record"].join("\n");
  const { files, read } = fakeFiles();
  return {
    setup: { config: CONFIG, secrets: SECRETS, run, fetch, readText, files },
    requests,
    commands,
    read,
  };
}

test("the scout of a configuration scans every enabled source", async () => {
  const { setup, requests, commands, read } = fakeTarget();

  const scout = createScout({ ...setup, sleep: async () => {} });
  const backlog = await scout.backlog();

  assert.deepEqual(scout.sources, [...SOURCE_NAMES]);
  assert.deepEqual(backlog.failures, []);
  assert.deepEqual(
    backlog.items.map((found) => [found.priority, found.source, found.title]),
    [
      [1, "sonar", "Remove this unused variable. (src/list.ts)"],
      [1, "github-issues", "Handle the empty list"],
      [1, "github-ci", "Fix the failed CI run on main"],
      [3, "coverage", "Cover src/list.ts with tests (33.3% of its lines are run)"],
      [3, "todo", "FIXME in src/list.ts: off by one"],
      [3, "skipped-tests", "Enable 1 test marked skip or todo in test/list.test.ts"],
      [4, "dependencies", "Update left from 1.2.3 to 1.2.4"],
      [4, "long-files", "Split src/list.ts along its responsibilities"],
      [
        4,
        "too-many-parameters",
        "Group the parameters of 1 function in src/list.ts into an options object",
      ],
      [5, "undocumented-exports", "Add doc comments to 1 export in src/list.ts"],
    ],
  );
  assert.equal(new Set(backlog.items.map((found) => found.id)).size, 10);
  assert.match(
    String(backlog.items.find((found) => found.id === "github-ci-5-abc123")?.detail),
    /Failed jobs: test$/,
  );
  assert.deepEqual(
    requests.map((request) => [request.url.split("?")[0], request.headers.Authorization]),
    [
      ["https://sonarcloud.io/api/issues/search", "Bearer sonar-credential"],
      ["https://sonarcloud.io/api/hotspots/search", "Bearer sonar-credential"],
      ["https://api.github.com/repos/acme/app/issues", "Bearer github-credential"],
      ["https://api.github.com/repos/acme/app", "Bearer github-credential"],
      ["https://api.github.com/repos/acme/app/actions/runs", "Bearer github-credential"],
      ["https://api.github.com/repos/acme/app/actions/runs/31/jobs", "Bearer github-credential"],
    ],
  );
  assert.deepEqual(commands, ["git grep /repo", "npm outdated /repo"]);
  // The copy in the crew's worktrees directory is not read, and the source file is read three
  // times: for its length, for its exports and for its functions.
  assert.deepEqual(read, [
    join(resolve("/repo"), "test", "list.test.ts"),
    join(resolve("/repo"), "src", "list.ts"),
    join(resolve("/repo"), "src", "list.ts"),
    join(resolve("/repo"), "src", "list.ts"),
  ]);
});

test("the scout of a configuration orders the backlog by its source weights", async () => {
  const { setup } = fakeTarget();
  const config = parseConfig({
    target: { repo: "acme/app", path: "/repo" },
    sonar: { projectKey: "acme_app" },
    sourceWeights: { dependencies: -4, sonar: 0.5 },
  });

  const backlog = await createScout({ ...setup, config, sleep: async () => {} }).backlog();

  assert.deepEqual(backlog.failures, []);
  assert.deepEqual(
    backlog.items.map((found) => [found.priority, found.source]),
    [
      [0, "dependencies"],
      [1, "github-issues"],
      [1, "github-ci"],
      [1.5, "sonar"],
      [3, "coverage"],
      [3, "todo"],
      [3, "skipped-tests"],
      [4, "long-files"],
      [4, "too-many-parameters"],
      [5, "undocumented-exports"],
    ],
  );
});

test("the long-files source of a configuration takes its limit from the limits", async () => {
  const { setup } = fakeTarget();
  const scan = async (longFileLines: number) => {
    const config = { ...CONFIG, limits: { ...CONFIG.limits, longFileLines } };
    const [source] = createSources({ ...setup, config: { ...config, sources: ["long-files"] } });
    return (await source?.collect())?.map((found) => found.detail.split("\n")[0]);
  };

  assert.deepEqual(await scan(301), []);
  assert.deepEqual(await scan(120), [
    "src/list.ts has 301 lines, more than the 120 a source file may have.",
  ]);
});

test("the too-many-parameters source of a configuration takes its threshold from the limits", async () => {
  const { setup } = fakeTarget();
  const scan = async (maxFunctionParameters: number) => {
    const config = { ...CONFIG, limits: { ...CONFIG.limits, maxFunctionParameters } };
    const [source] = createSources({
      ...setup,
      config: { ...config, sources: ["too-many-parameters"] },
    });
    return (await source?.collect())?.map((found) => found.detail.split("\n").slice(0, 2));
  };

  assert.deepEqual(await scan(5), []);
  assert.deepEqual(await scan(3), [
    [
      "src/list.ts declares 1 function with more parameters than the threshold of 3:",
      "- list (src/list.ts:1): 5 parameters",
    ],
  ]);
});

test("only the sources the configuration enables are made", () => {
  const { setup } = fakeTarget();
  const config = { ...CONFIG, sources: ["todo", "coverage"] as const };

  const sources = createSources({ ...setup, config });

  assert.deepEqual(
    sources.map((source) => source.name),
    ["todo", "coverage"],
  );
  assert.deepEqual(
    createSources({ config, secrets: SECRETS, run: setup.run }).map((source) => source.name),
    ["todo", "coverage"],
  );
});

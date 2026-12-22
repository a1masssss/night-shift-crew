import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { isBacklogItem } from "../../src/item.ts";
import {
  dependenciesSource,
  dependencyItem,
  dependencyUpdate,
  OUTDATED_ARGS,
  parseOutdated,
  updateKind,
} from "../../src/scout/dependencies.ts";
import type { CommandResult } from "../../src/worktree.ts";

function fakeNpm(result: Partial<CommandResult>) {
  const calls: unknown[] = [];
  const run = async (command: string, args: readonly string[], options: object) => {
    calls.push([command, args, options]);
    return { exitCode: 1, stdout: "", stderr: "", ...result };
  };
  return { run, calls };
}

const row = (current: string, wanted: string, latest: string) => ({
  current,
  wanted,
  latest,
  dependent: "app",
  location: "node_modules/x",
});

test("the report of npm outdated is read row by row", () => {
  const stdout = JSON.stringify({
    left: row("1.2.3", "1.2.4", "2.0.0"),
    shared: [row("3.0.0", "3.1.0", "3.1.0"), row("2.0.0", "2.0.0", "3.1.0")],
    missing: { wanted: "1.0.0", latest: "1.0.0" },
    error: row("1.0.0", "1.0.1", "1.0.1"),
  });

  assert.deepEqual(parseOutdated(stdout), [
    { name: "left", current: "1.2.3", wanted: "1.2.4", latest: "2.0.0" },
    { name: "shared", current: "3.0.0", wanted: "3.1.0", latest: "3.1.0" },
    { name: "error", current: "1.0.0", wanted: "1.0.1", latest: "1.0.1" },
  ]);
  assert.deepEqual(parseOutdated(""), []);
  assert.deepEqual(parseOutdated("{}\n"), []);
});

test("an error npm reports as JSON is an error", () => {
  const stdout = JSON.stringify({
    error: { code: "ENOTFOUND", summary: "request to https://registry.npmjs.org failed" },
  });

  assert.throws(() => parseOutdated(stdout), /npm outdated failed: ENOTFOUND request to/);
});

test("only a newer release of the same major version is an update", () => {
  assert.equal(updateKind("1.2.3", "1.2.4"), "patch");
  assert.equal(updateKind("1.2.3", "1.3.0"), "minor");
  assert.equal(updateKind("1.2.3", "2.0.0"), undefined);
  assert.equal(updateKind("1.2.3", "1.2.3"), undefined);
  assert.equal(updateKind("1.2.3", "1.2.2"), undefined);
  assert.equal(updateKind("1.2.3", "1.1.9"), undefined);
  assert.equal(updateKind("1.2.3", "1.3.0-beta.1"), undefined);
  assert.equal(updateKind("git", "1.3.0"), undefined);
});

test("before 1.0 only a patch is an update", () => {
  assert.equal(updateKind("0.4.1", "0.4.2"), "patch");
  assert.equal(updateKind("0.4.1", "0.5.0"), undefined);
});

test("the update is the latest release, or else what the range allows", () => {
  const target = (current: string, wanted: string, latest: string) => {
    const update = dependencyUpdate({ name: "x", current, wanted, latest });
    return update ? [update.target, update.kind] : undefined;
  };

  assert.deepEqual(target("1.2.3", "1.2.3", "1.4.0"), ["1.4.0", "minor"]);
  assert.deepEqual(target("1.2.3", "1.2.9", "2.1.0"), ["1.2.9", "patch"]);
  assert.equal(target("1.2.3", "1.2.3", "2.0.0"), undefined);
});

test("an update becomes an item named after the package and the version", () => {
  const update = dependencyUpdate({
    name: "@acme/list",
    current: "1.2.3",
    wanted: "1.2.9",
    latest: "2.1.0",
  });
  assert.ok(update);

  assert.deepEqual(dependencyItem(update), {
    id: "dependency-@acme/list-1.2.9",
    source: "dependencies",
    title: "Update @acme/list from 1.2.3 to 1.2.9",
    detail: [
      "npm reports @acme/list 1.2.3 as outdated: 1.2.9 is a patch update. The latest release, 2.1.0, is a bigger step and is left alone.",
      "Update package.json and the lockfile to @acme/list 1.2.9, and nothing else.",
      "Leave the version as it is when the repository's conventions pin it.",
    ].join("\n"),
    priority: 4,
  });
});

test("the source asks npm what is outdated and keeps the patch and minor updates", async () => {
  const { run, calls } = fakeNpm({
    stdout: JSON.stringify({
      minor: row("1.2.3", "1.2.3", "1.4.0"),
      major: row("1.2.3", "1.2.3", "2.0.0"),
      patch: row("4.0.0", "4.0.1", "4.0.1"),
    }),
  });
  const source = dependenciesSource({ repoPath: "/repo", run });

  const items = await source.collect();

  assert.equal(source.name, "dependencies");
  assert.deepEqual(
    items.map((item) => [item.id, item.detail.split("\n")[0]]),
    [
      ["dependency-minor-1.4.0", "npm reports minor 1.2.3 as outdated: 1.4.0 is a minor update."],
      ["dependency-patch-4.0.1", "npm reports patch 4.0.0 as outdated: 4.0.1 is a patch update."],
    ],
  );
  assert.ok(items.every(isBacklogItem));
  assert.deepEqual(calls, [["npm", OUTDATED_ARGS, { cwd: resolve("/repo"), timeoutMs: 120_000 }]]);
  assert.deepEqual(OUTDATED_ARGS, ["outdated", "--json"]);
});

test("nothing outdated is no work", async () => {
  const { run } = fakeNpm({ exitCode: 0, stdout: "{}\n" });

  assert.deepEqual(await dependenciesSource({ repoPath: "/repo", run }).collect(), []);
});

test("an npm that does not answer in JSON fails the scan of the source", async () => {
  const crashed = fakeNpm({ exitCode: 127, stdout: "", stderr: "npm: command not found" });
  const garbled = fakeNpm({ exitCode: 1, stdout: "npm warn", stderr: "" });
  const failed = fakeNpm({ stdout: JSON.stringify({ error: { code: "E401" } }) });

  await assert.rejects(
    dependenciesSource({ repoPath: "/repo", run: crashed.run }).collect(),
    /npm outdated failed with exit code 127: npm: command not found/,
  );
  await assert.rejects(
    dependenciesSource({ repoPath: "/repo", run: garbled.run }).collect(),
    /npm outdated gave no JSON \(exit code 1\): npm warn/,
  );
  await assert.rejects(
    dependenciesSource({ repoPath: "/repo", run: failed.run }).collect(),
    /npm outdated failed: E401/,
  );
});

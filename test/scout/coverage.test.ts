import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { isBacklogItem } from "../../src/item.ts";
import {
  coverageItem,
  coveragePercent,
  coverageSource,
  lineRanges,
  parseLcov,
} from "../../src/scout/coverage.ts";
import { tempDir } from "../helpers.ts";

/** An lcov record of a file whose lines 1 to `lines` are there and whose `missed` ones never ran. */
function record(file: string, lines: number, missed: readonly number[] = []): string {
  const rows = Array.from({ length: lines }, (_, index) => index + 1).map(
    (line) => `DA:${line},${missed.includes(line) ? 0 : 3}`,
  );
  return [
    "TN:",
    `SF:${file}`,
    "FN:1,main",
    "FNDA:3,main",
    ...rows,
    `LF:${lines}`,
    `LH:${lines - missed.length}`,
    "end_of_record",
  ].join("\n");
}

function missingFile(): never {
  throw Object.assign(new Error("no such file"), { code: "ENOENT" });
}

test("an lcov report is read record by record", () => {
  const text = [record("src/a.ts", 4, [2, 3]), record("src/b.ts", 2), ""].join("\n");

  assert.deepEqual(parseLcov(text), [
    { file: "src/a.ts", lines: 4, covered: 2, uncovered: [2, 3] },
    { file: "src/b.ts", lines: 2, covered: 2, uncovered: [] },
  ]);
});

test("a record without line rows has its totals, and a cut one is left out", () => {
  const text = ["SF:src/a.ts", "LF:10", "LH:4", "end_of_record", "LF:3", "SF:src/cut.ts", "DA:1,0"];

  assert.deepEqual(parseLcov(text.join("\r\n")), [
    { file: "src/a.ts", lines: 10, covered: 4, uncovered: [] },
  ]);
  assert.deepEqual(parseLcov(""), []);
});

test("rows that are not numbers count as nothing", () => {
  const text = ["SF:src/a.ts", "DA:x,1", "DA:2", "DA:1,5", "LF:", "LH:x", "end_of_record"];

  assert.deepEqual(parseLcov(text.join("\n")), [
    { file: "src/a.ts", lines: 2, covered: 1, uncovered: [2] },
  ]);
});

test("coverage is a percentage with one decimal", () => {
  assert.equal(coveragePercent({ file: "a", lines: 3, covered: 2, uncovered: [] }), 66.7);
  assert.equal(coveragePercent({ file: "a", lines: 4, covered: 4, uncovered: [] }), 100);
});

test("uncovered lines are listed as ranges", () => {
  assert.equal(lineRanges([]), "");
  assert.equal(lineRanges([3, 4, 5, 9, 11, 12]), "3-5, 9, 11-12");
  const many = Array.from({ length: 45 }, (_, index) => index * 2);
  assert.match(lineRanges(many), /^0, 2, 4, .*, 78, and 5 more ranges$/);
});

test("a file with low coverage becomes an item named after the file", () => {
  const item = coverageItem(
    { file: "src/list.ts", lines: 8, covered: 5, uncovered: [2, 3, 7] },
    80,
  );

  assert.deepEqual(item, {
    id: "coverage-src/list.ts",
    source: "coverage",
    title: "Cover src/list.ts with tests (62.5% of its lines are run)",
    detail: [
      "Tests run 5 of the 8 lines of src/list.ts: 62.5%, below 80%.",
      "Lines no test runs: 2-3, 7.",
      "Add tests that run them. Do not change what the code does, and do not exclude the file from coverage.",
    ].join("\n"),
    priority: 3,
  });
  const totals = coverageItem({ file: "src/a.ts", lines: 10, covered: 4, uncovered: [] }, 80);
  assert.doesNotMatch(totals.detail, /Lines no test runs/);
});

test("the source yields the files under the threshold, the least covered first", async () => {
  const repo = resolve("/repo");
  const paths: string[] = [];
  const text = [
    record("src/good.ts", 10, [1]),
    record("src/half.ts", 10, [1, 2, 3, 4, 5]),
    record(join(repo, "src", "none.ts"), 4, [1, 2, 3, 4]),
    record("./src/edge.ts", 10, [1, 2]),
    record("src/also-half.ts", 2, [1]),
    record(resolve("/elsewhere/lib.ts"), 4, [1, 2, 3, 4]),
    record("../outside.ts", 4, [1, 2, 3, 4]),
    record("src/empty.ts", 0),
  ].join("\n");
  const source = coverageSource({
    repoPath: "/repo",
    readText: (path) => {
      paths.push(path);
      return text;
    },
  });

  const items = await source.collect();

  assert.equal(source.name, "coverage");
  assert.deepEqual(
    items.map((item) => item.id),
    ["coverage-src/none.ts", "coverage-src/also-half.ts", "coverage-src/half.ts"],
  );
  assert.ok(items.every(isBacklogItem));
  assert.deepEqual(paths, [join(repo, "coverage", "lcov.info")]);
});

test("the threshold, the limit and the report's place can be set", async () => {
  const paths: string[] = [];
  const source = coverageSource({
    repoPath: "/repo",
    lcovPath: "out/lcov.info",
    threshold: 95,
    limit: 1,
    readText: (path) => {
      paths.push(path);
      return [record("src/a.ts", 10, [1]), record("src/b.ts", 10, [1, 2])].join("\n");
    },
  });

  const items = await source.collect();

  assert.deepEqual(
    items.map((item) => item.title),
    ["Cover src/b.ts with tests (80% of its lines are run)"],
  );
  assert.match(items[0]?.detail ?? "", /below 95%/);
  assert.deepEqual(paths, [join(resolve("/repo"), "out", "lcov.info")]);
});

test("a checkout without a report has no coverage work", async () => {
  const source = coverageSource({ repoPath: "/repo", readText: missingFile });

  assert.deepEqual(await source.collect(), []);
});

test("a report that cannot be read fails the scan of the source", async () => {
  const source = coverageSource({
    repoPath: "/repo",
    readText: () => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    },
  });

  await assert.rejects(source.collect(), /permission denied/);
});

test("the source reads the report from disk when given no reader", async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "lcov.info"), record("src/a.ts", 2, [1]));

  const items = await coverageSource({ repoPath: dir, lcovPath: "lcov.info" }).collect();

  assert.deepEqual(
    items.map((item) => item.id),
    ["coverage-src/a.ts"],
  );
});

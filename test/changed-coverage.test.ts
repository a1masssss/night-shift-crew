import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  CHANGED_LINES_DIFF,
  type ChangedLines,
  checkChangedCoverage,
  type LineHits,
  measureChangedCoverage,
  parseChangedLines,
  parseLcov,
  withChangedCoverage,
} from "../src/changed-coverage.ts";
import type { CommandOptions, RunCommand } from "../src/worktree.ts";

function text(...rows: string[]): string {
  return rows.join("\n");
}

/** The line hits of a report, written as `{ file: { line: hits } }`. */
function hitsOf(files: Record<string, Record<number, number>>): LineHits {
  return new Map(
    Object.entries(files).map(([file, lines]) => [
      file,
      new Map(Object.entries(lines).map(([line, hits]) => [Number(line), hits])),
    ]),
  );
}

function changedOf(files: Record<string, number[]>): ChangedLines {
  return new Map(Object.entries(files));
}

const LCOV = text(
  "TN:",
  "SF:src/a.ts",
  "FN:1,main",
  "FNDA:1,main",
  "DA:1,1",
  "DA:2,0",
  "DA:3,5",
  "LF:3",
  "LH:2",
  "BRDA:1,0,0,1",
  "end_of_record",
  "SF:src/b.ts",
  "DA:10,0",
  "end_of_record",
);

test("an lcov report is read record by record, lines without a hit included", () => {
  assert.deepEqual(
    parseLcov(LCOV),
    hitsOf({ "src/a.ts": { 1: 1, 2: 0, 3: 5 }, "src/b.ts": { 10: 0 } }),
  );
  // Rows that end with a carriage return or blank space read the same.
  assert.deepEqual(parseLcov(LCOV.replaceAll("\n", " \r\n")), parseLcov(LCOV));
});

test("the files of a report are named as a diff names them", () => {
  const report = text(
    "SF:/work/tree/src/a.ts",
    "DA:1,1",
    "end_of_record",
    "SF:./src/b.ts",
    "DA:2,1",
    "end_of_record",
    "SF:src/c.ts",
    "DA:3,1",
    "end_of_record",
    "SF:/elsewhere/d.ts",
    "DA:4,1",
    "end_of_record",
  );
  const files = ["src/a.ts", "src/b.ts", "src/c.ts", "/elsewhere/d.ts"];

  assert.deepEqual([...parseLcov(report, "/work/tree").keys()], files);
  assert.deepEqual([...parseLcov(report, "/work/tree/").keys()], files);
  // Without a root only the `./` goes.
  assert.deepEqual([...parseLcov(report).keys()], ["/work/tree/src/a.ts", ...files.slice(1)]);
  // A report written on Windows has the same files.
  assert.deepEqual(
    [...parseLcov("SF:C:\\work\\tree\\src\\a.ts\nDA:1,1\nend_of_record", "C:\\work\\tree").keys()],
    ["src/a.ts"],
  );
});

test("a file the report has twice is one file, each line with its highest count", () => {
  const report = text(
    "SF:src/a.ts",
    "DA:1,0",
    "DA:2,3",
    "end_of_record",
    "SF:./src/a.ts",
    "DA:1,2",
    "DA:2,0",
    "DA:3,0",
    "end_of_record",
  );

  assert.deepEqual(parseLcov(report), hitsOf({ "src/a.ts": { 1: 2, 2: 3, 3: 0 } }));
});

test("an empty report and rows that are no line hits are skipped", () => {
  assert.deepEqual(parseLcov(""), new Map());
  const report = text(
    "DA:9,9",
    "SF:src/a.ts",
    "DA:1",
    "DA:x,1",
    "DA:2,many",
    "DA:,",
    "DA:3,1,checksum",
    "end_of_record",
    "DA:4,1",
  );

  // Only the row of two numbers inside the record counts.
  assert.deepEqual(parseLcov(report), hitsOf({ "src/a.ts": { 3: 1 } }));
});

const HEADER = ["diff --git a/src/a.ts b/src/a.ts", "index 1111111..2222222 100644"];

test("one hunk gives the lines it adds", () => {
  const diff = text(
    ...HEADER,
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -3,2 +3,3 @@ function a() {",
    "-old one",
    "-old two",
    "+new one",
    "+new two",
    "+new three",
  );

  assert.deepEqual(parseChangedLines(diff), changedOf({ "src/a.ts": [3, 4, 5] }));
});

test("the hunks of a file add up, and a count that is left out is one line", () => {
  const diff = text(
    ...HEADER,
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -5 +5 @@",
    "-old",
    "+new",
    "@@ -9,0 +10,2 @@ class A {",
    "+added one",
    "+added two",
    "@@ -30 +32 @@",
    "-old",
    "+new",
  );

  assert.deepEqual(parseChangedLines(diff), changedOf({ "src/a.ts": [5, 10, 11, 32] }));
});

test("each file of a diff has its own lines, a new file every one of its lines", () => {
  const diff = text(
    ...HEADER,
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "index 0000000..3333333",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "@@ -0,0 +1,3 @@",
    "+one",
    "+two",
    "+three",
  );

  assert.deepEqual(
    parseChangedLines(diff),
    changedOf({ "src/a.ts": [1], "src/new.ts": [1, 2, 3] }),
  );
});

test("lines that were removed count for nothing", () => {
  const diff = text(
    ...HEADER,
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -4,2 +3,0 @@",
    "-gone one",
    "-gone two",
    "@@ -9 +6,0 @@",
    "-gone three",
    "diff --git a/src/old.ts b/src/old.ts",
    "deleted file mode 100644",
    "index 4444444..0000000",
    "--- a/src/old.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-gone one",
    "-gone two",
  );

  // Neither the file that only lost lines nor the deleted one is in the result.
  assert.deepEqual(parseChangedLines(diff), new Map());
});

test("a renamed file is named by its new path", () => {
  const diff = text(
    "diff --git a/src/before.ts b/src/after.ts",
    "similarity index 90%",
    "rename from src/before.ts",
    "rename to src/after.ts",
    "index 1111111..2222222 100644",
    "--- a/src/before.ts",
    "+++ b/src/after.ts",
    "@@ -7 +7 @@",
    "-old",
    "+new",
    // Renamed and not changed: no `+++` row and no hunk.
    "diff --git a/src/moved.ts b/src/kept.ts",
    "similarity index 100%",
    "rename from src/moved.ts",
    "rename to src/kept.ts",
  );

  assert.deepEqual(parseChangedLines(diff), changedOf({ "src/after.ts": [7] }));
});

test("a binary file, an empty diff and a hunk of no file give no lines", () => {
  const binary = text(
    "diff --git a/logo.png b/logo.png",
    "index 1111111..2222222 100644",
    "Binary files a/logo.png and b/logo.png differ",
  );

  assert.deepEqual(parseChangedLines(binary), new Map());
  assert.deepEqual(parseChangedLines(""), new Map());
  assert.deepEqual(parseChangedLines("@@ -1 +1 @@\n-old\n+new"), new Map());
});

test("git ends the name of a file with a space in it with a tab", () => {
  const diff = text("--- a/docs/my notes.ts\t", "+++ b/docs/my notes.ts\t", "@@ -1 +1 @@");

  assert.deepEqual(parseChangedLines(diff), changedOf({ "docs/my notes.ts": [1] }));
});

test("a line of a file that looks like a header is not read as one", () => {
  const diff = text(
    ...HEADER,
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -2,2 +2,3 @@",
    "--- a/src/fixture.ts",
    "-@@ -1 +1 @@",
    "+++ b/src/fixture.ts",
    "+@@ -40 +40,9 @@",
    "+last",
    "\\ No newline at end of file",
    "@@ -8 +9 @@",
    "-old",
    "\\ No newline at end of file",
    "+new",
  );

  assert.deepEqual(parseChangedLines(diff), changedOf({ "src/a.ts": [2, 3, 4, 9] }));
});

test("a hunk that is cut short does not swallow the header after it", () => {
  const diff = text(
    "+++ b/src/a.ts",
    "@@ -1,4 +1,4 @@",
    "@@ -9 +9 @@",
    "-old",
    "diff --git a/src/b.ts b/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -2 +2 @@",
  );

  assert.deepEqual(
    parseChangedLines(diff),
    changedOf({ "src/a.ts": [1, 2, 3, 4, 9], "src/b.ts": [2] }),
  );
});

test("changed lines the tests all ran are covered in full", () => {
  const lcov = hitsOf({ "src/a.ts": { 1: 1, 2: 4, 3: 0 }, "src/b.ts": { 7: 2 } });

  assert.deepEqual(
    measureChangedCoverage(lcov, changedOf({ "src/a.ts": [1, 2], "src/b.ts": [7] })),
    { coveredCount: 3, measurableCount: 3, percent: 100, uncovered: [] },
  );
});

test("the changed lines no test ran are listed by file, ascending", () => {
  const lcov = hitsOf({ "src/a.ts": { 1: 1, 2: 0, 3: 0, 4: 2 }, "src/b.ts": { 7: 0, 8: 1 } });
  const changed = changedOf({ "src/a.ts": [4, 3, 2, 1], "src/b.ts": [8, 7] });

  assert.deepEqual(measureChangedCoverage(lcov, changed), {
    coveredCount: 3,
    measurableCount: 6,
    percent: 50,
    uncovered: [
      { file: "src/a.ts", lines: [2, 3] },
      { file: "src/b.ts", lines: [7] },
    ],
  });
});

test("a file the report does not have and a line it does not instrument count for nothing", () => {
  const lcov = hitsOf({ "src/a.ts": { 2: 1, 5: 0 } });
  // Lines 1, 3 and 4 are a comment, a blank line and a type; the test file is in no report.
  const changed = changedOf({ "src/a.ts": [1, 2, 3, 4, 5], "test/a.test.ts": [1, 2, 3] });

  assert.deepEqual(measureChangedCoverage(lcov, changed), {
    coveredCount: 1,
    measurableCount: 2,
    percent: 50,
    uncovered: [{ file: "src/a.ts", lines: [5] }],
  });
});

test("with no changed line that can run the coverage is 100 percent", () => {
  const nothing = { coveredCount: 0, measurableCount: 0, percent: 100, uncovered: [] };
  const lcov = hitsOf({ "src/a.ts": { 2: 0 } });

  assert.deepEqual(measureChangedCoverage(lcov, changedOf({ "docs/SPEC.md": [1, 2] })), nothing);
  assert.deepEqual(measureChangedCoverage(lcov, changedOf({ "src/a.ts": [1, 3] })), nothing);
  assert.deepEqual(measureChangedCoverage(lcov, new Map()), nothing);
  assert.deepEqual(measureChangedCoverage(new Map(), changedOf({ "src/a.ts": [2] })), nothing);
});

test("the files are sorted by path and the lines as numbers", () => {
  const lcov = hitsOf({
    "src/b.ts": { 9: 0, 10: 0, 100: 0 },
    "src/a.ts": { 1: 0 },
    "src/c/d.ts": { 2: 0 },
  });
  const changed = changedOf({
    "src/c/d.ts": [2],
    "src/b.ts": [100, 10, 9],
    "src/a.ts": [1],
  });

  assert.deepEqual(measureChangedCoverage(lcov, changed).uncovered, [
    { file: "src/a.ts", lines: [1] },
    // As text 10 and 100 would come before 9.
    { file: "src/b.ts", lines: [9, 10, 100] },
    { file: "src/c/d.ts", lines: [2] },
  ]);
});

test("a line the diff names twice is measured once", () => {
  const measured = measureChangedCoverage(
    hitsOf({ "src/a.ts": { 1: 0, 2: 1 } }),
    changedOf({ "src/a.ts": [1, 1, 2] }),
  );

  assert.deepEqual(measured, {
    coveredCount: 1,
    measurableCount: 2,
    percent: 50,
    uncovered: [{ file: "src/a.ts", lines: [1] }],
  });
});

const WORKTREE = "/work/tree";

interface GitCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: CommandOptions;
}

/** A git that answers every command with one diff, and keeps what it was asked. */
function fakeGit(stdout: string, exitCode: number = 0) {
  const calls: GitCall[] = [];
  const run: RunCommand = async (command, args, options) => {
    calls.push({ command, args, options });
    return { exitCode, stdout, stderr: exitCode === 0 ? "" : "fatal: bad revision" };
  };
  return { run, calls };
}

/** A report of one file, `src/a.ts`, whose first `covered` of `lines` lines a test ran. */
function reportOf(lines: number, covered: number): string {
  const rows = Array.from(
    { length: lines },
    (_, index) => `DA:${index + 1},${index < covered ? 1 : 0}`,
  );
  return text("SF:src/a.ts", ...rows, "end_of_record");
}

/** A diff that adds the first `lines` lines of `src/a.ts`. */
function diffOf(lines: number): string {
  return text("+++ b/src/a.ts", `@@ -0,0 +1,${lines} @@`);
}

function check(limit: number, report: string, diff: string) {
  return checkChangedCoverage({
    worktree: WORKTREE,
    limit,
    run: fakeGit(diff).run,
    readText: () => report,
  });
}

test("the condition passes at the limit and above it", async () => {
  assert.deepEqual(await check(80, reportOf(5, 4), diffOf(5)), {
    passed: true,
    summary: "changed-lines coverage 80% meets the required 80%",
    findings: "",
  });
  assert.equal((await check(79.5, reportOf(5, 4), diffOf(5))).passed, true);
  assert.equal((await check(100, reportOf(5, 5), diffOf(5))).passed, true);
  // 29 of 50 is 58 percent, which a division makes 57.99999999999999.
  assert.equal((29 / 50) * 100 < 58, true);
  assert.deepEqual(await check(58, reportOf(50, 29), diffOf(50)), {
    passed: true,
    summary: "changed-lines coverage 58% meets the required 58%",
    findings: "",
  });
});

test("the condition fails just below the limit", async () => {
  const missed = await check(80.01, reportOf(5, 4), diffOf(5));

  assert.equal(missed.passed, false);
  assert.equal(missed.summary, "changed-lines coverage 80% is below the required 80.01%");
  assert.equal((await check(80, reportOf(10_000, 7_999), diffOf(10_000))).passed, false);
  // The percent is cut, not rounded: a miss never reads as the limit it missed.
  assert.equal(
    (await check(80, reportOf(100_000, 79_999), diffOf(100_000))).summary,
    "changed-lines coverage 79.99% is below the required 80%",
  );
  assert.equal((await check(100, reportOf(3, 2), diffOf(3))).passed, false);
});

test("a diff with nothing to measure passes at 100 percent", async () => {
  const passed = {
    passed: true,
    summary: "changed-lines coverage 100% meets the required 80%",
    findings: "",
  };

  assert.deepEqual(await check(80, reportOf(5, 0), ""), passed);
  assert.deepEqual(await check(80, "", diffOf(5)), passed);
  assert.deepEqual(
    await check(80, reportOf(5, 0), text("+++ b/README.md", "@@ -1 +1,3 @@")),
    passed,
  );
});

test("a report that is missing fails the condition with one finding, and git is not asked", async () => {
  const noReport = {
    passed: false,
    summary: "changed-lines coverage not measured: coverage/lcov.info is missing",
    findings:
      "Changed-lines coverage could not be measured: coverage/lcov.info is missing in the worktree. `npm run check` has to write the lcov report of the tests there.",
  };
  const git = fakeGit(diffOf(5));
  const failing = (code: string) => () => {
    throw Object.assign(new Error(`${code}: lcov.info`), { code });
  };

  for (const readText of [failing("ENOENT"), failing("EACCES")]) {
    const result = await checkChangedCoverage({
      worktree: WORKTREE,
      limit: 80,
      run: git.run,
      readText,
    });
    assert.deepEqual(result, noReport);
  }
  // Without a reader the file is looked for in the worktree itself.
  const worktree = join(import.meta.dirname, "no-such-worktree");
  assert.deepEqual(await checkChangedCoverage({ worktree, limit: 80, run: git.run }), noReport);
  assert.deepEqual(git.calls, []);
});

test("the report is read in the worktree and git is asked there for the diff against origin/main", async () => {
  const git = fakeGit(diffOf(2));
  const read: string[] = [];

  await checkChangedCoverage({
    worktree: WORKTREE,
    limit: 80,
    run: git.run,
    readText: (path) => {
      read.push(path);
      return reportOf(2, 2);
    },
  });

  assert.deepEqual(read, [join(WORKTREE, "coverage", "lcov.info")]);
  assert.deepEqual(git.calls, [
    { command: "git", args: CHANGED_LINES_DIFF, options: { cwd: WORKTREE, timeoutMs: 120_000 } },
  ]);
  assert.ok(CHANGED_LINES_DIFF.includes("--unified=0"));
  assert.equal(CHANGED_LINES_DIFF.at(-1), "origin/main...HEAD");
  assert.equal(CHANGED_LINES_DIFF.indexOf("diff"), 2);
});

const MISSED_REPORT = text(
  `SF:${WORKTREE}/src/b.ts`,
  "DA:3,0",
  "DA:4,2",
  "end_of_record",
  "SF:./src/a.ts",
  "DA:12,0",
  "DA:13,0",
  "DA:14,0",
  "DA:20,0",
  "DA:21,1",
  "end_of_record",
);

const MISSED_DIFF = text(
  "diff --git a/src/b.ts b/src/b.ts",
  "+++ b/src/b.ts",
  "@@ -3 +3,2 @@",
  "diff --git a/src/a.ts b/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -11,0 +12,3 @@",
  "@@ -17,2 +20,2 @@",
  "diff --git a/test/a.test.ts b/test/a.test.ts",
  "+++ b/test/a.test.ts",
  "@@ -0,0 +1,40 @@",
);

test("a miss names each file with its uncovered lines as ranges, and both percents", async () => {
  assert.deepEqual(await check(80, MISSED_REPORT, MISSED_DIFF), {
    passed: false,
    summary: "changed-lines coverage 28.57% is below the required 80%",
    findings: text(
      "Changed-lines coverage is 28.57%, below the required 80%: the tests run 2 of the 7 lines this branch changed against origin/main that can run.",
      "- src/a.ts: uncovered changed lines 12-14, 20",
      "- src/b.ts: uncovered changed lines 3",
      "Add tests that run these lines. Do not exclude a file from coverage.",
    ),
  });
});

test("the findings list the first twenty files and count the others", async () => {
  const names = Array.from(
    { length: 23 },
    (_, index) => `src/f${String(index).padStart(2, "0")}.ts`,
  );
  const report = text(...names.flatMap((name) => [`SF:${name}`, "DA:1,0", "end_of_record"]));
  const diff = text(
    ...names.flatMap((name) => [`diff --git a/${name} b/${name}`, `+++ b/${name}`, "@@ -1 +1 @@"]),
  );

  const rows = (await check(80, report, diff)).findings.split("\n");

  assert.equal(rows.length, 23);
  assert.match(String(rows[0]), /^Changed-lines coverage is 0%, below the required 80%: /);
  assert.equal(rows[1], "- src/f00.ts: uncovered changed lines 1");
  assert.equal(rows[20], "- src/f19.ts: uncovered changed lines 1");
  assert.equal(rows[21], "- and 3 more files");
});

test("a limit of 0 asks for nothing: no report is read and git is not asked", async () => {
  const git = fakeGit(diffOf(5));

  const result = await checkChangedCoverage({
    worktree: WORKTREE,
    limit: 0,
    run: git.run,
    readText: () => assert.fail("nothing to read"),
  });

  assert.deepEqual(result, {
    passed: true,
    summary: "changed-lines coverage is not required",
    findings: "",
  });
  assert.deepEqual(git.calls, []);
});

test("a git diff that fails is an error, not a verdict", async () => {
  const { run } = fakeGit("", 128);

  await assert.rejects(
    checkChangedCoverage({ worktree: WORKTREE, limit: 80, run, readText: () => reportOf(1, 1) }),
    /^Error: git diff against origin\/main failed in \/work\/tree: fatal: bad revision$/,
  );
});

const MISS = {
  passed: false,
  summary: "changed-lines coverage 50% is below the required 80%",
  findings: "Changed-lines coverage is 50%\n- src/a.ts: uncovered changed lines 2",
};

test("a condition that passed leaves the verdict of the gate as it is", () => {
  const passed = {
    passed: true,
    summary: "changed-lines coverage 100% meets the required 80%",
    findings: "",
  };
  const green = { green: true, summary: "SonarQube quality gate passed", findings: "" };
  const red = { green: false, summary: "SonarQube quality gate failed", findings: "S1481" };

  assert.equal(withChangedCoverage(green, passed), green);
  assert.equal(withChangedCoverage(red, passed), red);
});

test("a miss makes a green verdict red and follows the findings of a red one", () => {
  const green = { green: true, summary: "SonarQube quality gate passed", findings: "" };
  const red = { green: false, summary: "SonarQube quality gate failed", findings: "S1481" };

  assert.deepEqual(withChangedCoverage(green, MISS), {
    green: false,
    summary: `SonarQube quality gate passed; ${MISS.summary}`,
    findings: MISS.findings,
  });
  assert.deepEqual(withChangedCoverage(red, MISS), {
    green: false,
    summary: `SonarQube quality gate failed; ${MISS.summary}`,
    findings: `S1481\n\n${MISS.findings}`,
  });
});

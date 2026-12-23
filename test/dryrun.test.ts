import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { dryRun, formatDryRun, NOTHING_TO_TAKE } from "../src/dryrun.ts";
import type { BacklogItem } from "../src/item.ts";
import { Ledger } from "../src/ledger.ts";
import type { Backlog } from "../src/scout/scout.ts";
import { pendingItems } from "../src/supervisor.ts";
import { fakeClock, tempDir } from "./helpers.ts";

function item(id: string, source: string, priority: number): BacklogItem {
  return { id, source, title: `Do ${id}`, detail: "", priority };
}

const ISSUE = item("github-issue-9", "github-issues", 1);
const SMELL = item("sonar-AX1", "sonar", 2);
const FIXME = item("todo-1", "todo", 3);
const UPDATE = item("dependency-left-1.2.3", "dependencies", 4);

/** Every file of a directory with its text: what a dry run must leave as it found it. */
function filesOf(dir: string): [string, string][] {
  return readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8")]);
}

/** A Scout that answers each scan with one backlog, and a ledger on disk that holds `done`. */
function setup(t: TestContext, backlog: Backlog | Error, done: readonly string[] = []) {
  const dir = tempDir(t);
  const ledger = new Ledger({ path: join(dir, "ledger.jsonl"), now: fakeClock() });
  for (const id of done) ledger.record({ item: id, outcome: "merged" });
  const calls = { scans: 0 };
  const scout = {
    backlog: async (): Promise<Backlog> => {
      calls.scans += 1;
      if (backlog instanceof Error) throw backlog;
      return backlog;
    },
  };
  return { dir, ledger, scout, calls, before: filesOf(dir) };
}

test("formatDryRun numbers the items in the order given, with id, source, priority and title", () => {
  assert.deepEqual(formatDryRun([ISSUE, UPDATE]), [
    "1. github-issue-9  [github-issues, priority 1]  Do github-issue-9",
    "2. dependency-left-1.2.3  [dependencies, priority 4]  Do dependency-left-1.2.3",
  ]);
  // The order is the caller's: the lines are not sorted again.
  assert.deepEqual(formatDryRun([UPDATE, ISSUE]), [
    "1. dependency-left-1.2.3  [dependencies, priority 4]  Do dependency-left-1.2.3",
    "2. github-issue-9  [github-issues, priority 1]  Do github-issue-9",
  ]);
});

test("formatDryRun of no item is the one line that says there is nothing to take", () => {
  assert.deepEqual(formatDryRun([]), [NOTHING_TO_TAKE]);
  assert.doesNotMatch(NOTHING_TO_TAKE, /\n/);
});

test("dryRun lists what the supervisor would take, in its order, and writes nothing", async (t) => {
  const backlog: Backlog = { items: [ISSUE, SMELL, FIXME, UPDATE], failures: [] };
  const { dir, ledger, scout, calls, before } = setup(t, backlog, [SMELL.id]);

  const found = await dryRun(scout, ledger);

  assert.deepEqual(found.lines, [
    "1. github-issue-9  [github-issues, priority 1]  Do github-issue-9",
    "2. todo-1  [todo, priority 3]  Do todo-1",
    "3. dependency-left-1.2.3  [dependencies, priority 4]  Do dependency-left-1.2.3",
  ]);
  // The same selection the supervisor's loop makes of a scan.
  assert.deepEqual(found.lines, formatDryRun(pendingItems(backlog, ledger)));
  assert.deepEqual(found.failures, []);
  // One scan, and the ledger is as it was: only read.
  assert.equal(calls.scans, 1);
  assert.deepEqual(filesOf(dir), before);
  assert.deepEqual(
    ledger.entries().map((entry) => entry.item),
    [SMELL.id],
  );
});

test("dryRun of an empty backlog, or of one that is all done, has nothing to take", async (t) => {
  const empty = setup(t, { items: [], failures: [] });

  assert.deepEqual(await dryRun(empty.scout, empty.ledger), {
    lines: [NOTHING_TO_TAKE],
    failures: [],
  });
  // Not even an empty ledger file was made.
  assert.deepEqual(readdirSync(empty.dir), []);
  assert.equal(empty.calls.scans, 1);

  const done = setup(t, { items: [ISSUE, FIXME], failures: [] }, [FIXME.id, ISSUE.id]);

  assert.deepEqual((await dryRun(done.scout, done.ledger)).lines, [NOTHING_TO_TAKE]);
  assert.deepEqual(filesOf(done.dir), done.before);
});

test("dryRun leaves out the quarantined items, as the supervisor does", async (t) => {
  const backlog: Backlog = { items: [ISSUE, SMELL, FIXME], failures: [] };
  const { dir, ledger, scout, before } = setup(t, backlog, [SMELL.id]);

  const found = await dryRun(scout, ledger, new Set([ISSUE.id, "not-in-the-backlog"]));

  assert.deepEqual(found.lines, ["1. todo-1  [todo, priority 3]  Do todo-1"]);
  assert.deepEqual(filesOf(dir), before);
  // With every item that is left quarantined there is nothing to take.
  const all = new Set([ISSUE.id, FIXME.id]);
  assert.deepEqual((await dryRun(scout, ledger, all)).lines, [NOTHING_TO_TAKE]);
});

test("dryRun passes on the sources that failed, with the items of the others", async (t) => {
  const failures = [{ source: "sonar", error: "SonarQube answered 503" }];
  const { scout, ledger } = setup(t, { items: [FIXME], failures });

  const found = await dryRun(scout, ledger);

  assert.deepEqual(found.lines, ["1. todo-1  [todo, priority 3]  Do todo-1"]);
  assert.deepEqual(found.failures, failures);
});

test("dryRun leaves a scan that throws to its caller", async (t) => {
  const { dir, scout, ledger } = setup(t, new Error("the scan broke"));

  await assert.rejects(dryRun(scout, ledger), /the scan broke/);
  assert.deepEqual(readdirSync(dir), []);
});

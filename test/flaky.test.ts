import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CheckOutcome,
  type CheckSource,
  FLAKY_EVENT,
  flakyChecks,
  flakyKey,
  flakyOf,
  LOCAL_CHECK,
  type ObservedCheck,
  observedChecks,
  shortSha,
  unrecordedFlaky,
} from "../src/flaky.ts";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";

const SHA = "abc1234def5678";
const OTHER = "9999999aaaaaaa";
const ITEM = "todo-1";

/** One result of the check `lint`, on `SHA` unless the test says otherwise. */
function result(
  outcome: CheckOutcome,
  fields: Partial<Omit<ObservedCheck, "outcome">> = {},
): ObservedCheck {
  return { name: "lint", source: "github", sha: SHA, outcome, ...fields };
}

/** `result` with no commit: a worktree with changes, or a check GitHub named none on. */
function unplaced(outcome: CheckOutcome): ObservedCheck {
  return { name: "lint", source: "github", outcome };
}

const LINT = { check: "lint", source: "github", sha: SHA };

test("a check that failed and then passed on the same commit is flaky", () => {
  assert.deepEqual(flakyChecks([result("fail"), result("pass")]), [LINT]);
  assert.deepEqual(flakyChecks([]), []);
});

test("a fail and a pass on different commits are not a flaky check", () => {
  assert.deepEqual(flakyChecks([result("fail"), result("pass", { sha: OTHER })]), []);
});

test("a result without a commit takes no part, on either side", () => {
  assert.deepEqual(flakyChecks([unplaced("fail"), result("pass")]), []);
  assert.deepEqual(flakyChecks([result("fail"), unplaced("pass")]), []);
  assert.deepEqual(flakyChecks([unplaced("fail"), unplaced("pass")]), []);
  // A commit that is named with nothing is no commit.
  assert.deepEqual(flakyChecks([result("fail", { sha: "" }), result("pass", { sha: "" })]), []);
});

test("a pass followed by a fail is not flaky", () => {
  assert.deepEqual(flakyChecks([result("pass"), result("fail")]), []);
});

test("a result that is still pending between the fail and the pass is ignored", () => {
  assert.deepEqual(flakyChecks([result("fail"), result("pending"), result("pass")]), [LINT]);
});

test("a fail followed by no verdict, or by a pending result, is not flaky", () => {
  assert.deepEqual(flakyChecks([result("fail"), result("no-verdict")]), []);
  assert.deepEqual(flakyChecks([result("fail"), result("pending")]), []);
  assert.deepEqual(flakyChecks([result("no-verdict"), result("pass")]), []);
});

test("a local check and a GitHub check of the same name are never matched", () => {
  const local = { source: "local" } as const;

  assert.deepEqual(flakyChecks([result("fail", local), result("pass")]), []);
  assert.deepEqual(flakyChecks([result("fail"), result("pass", local)]), []);
  // The one matcher serves both: a local check is flaky by the same rule.
  assert.deepEqual(flakyChecks([result("fail", local), result("pass", local)]), [
    { ...LINT, source: "local" },
  ]);
});

test("a check that goes back and forth on one commit is named once", () => {
  const results = [result("fail"), result("pass"), result("fail"), result("pass")];

  assert.deepEqual(flakyChecks(results), [LINT]);
});

test("two flaky checks are two records, in the order they first passed after a fail", () => {
  const build = { name: "build" };
  const results = [
    result("fail"),
    result("fail", build),
    result("pass", build),
    result("pass"),
    // The same check on another commit is another record.
    result("fail", { sha: OTHER }),
    result("pass", { sha: OTHER }),
  ];

  assert.deepEqual(flakyChecks(results), [
    { check: "build", source: "github", sha: SHA },
    LINT,
    { ...LINT, sha: OTHER },
  ]);
});

test("the key of a flaky check tells its name, its source and its commit apart", () => {
  const keys = [
    LINT,
    { ...LINT, check: "build" },
    { ...LINT, source: "local" as CheckSource },
    { ...LINT, sha: OTHER },
  ].map((flaky) => flakyKey(flaky as Parameters<typeof flakyKey>[0]));

  assert.equal(new Set(keys).size, 4);
  assert.equal(shortSha(SHA), "abc1234");
});

/** A run log line of the item, in the order the tests list them. */
function logged(event: RunEvent, detail: RunLogEntry["detail"], item: string = ITEM): RunLogEntry {
  return { ts: "2026-12-22T20:00:00.000Z", run: "night-1", event, item, ...(detail && { detail }) };
}

/** The `step.finished` of a `verify` step. */
function verified(passed: boolean, sha?: string): RunLogEntry {
  return logged("step.finished", {
    step: LOCAL_CHECK,
    status: "succeeded",
    passed,
    ...(sha === undefined ? {} : { sha }),
  });
}

/** A verdict of the gate that lists these checks. */
function gated(event: "gate.passed" | "gate.failed", checks: unknown): RunLogEntry {
  return logged(event, { pr: 7, summary: "s", checks: checks as never });
}

test("the log gives the local checks of each verify step and the GitHub checks of each verdict", () => {
  const entries = [
    logged("item.started", { source: "todo", title: "t", resumed: false }),
    verified(false, SHA),
    verified(true),
    gated("gate.failed", [
      { name: "lint", state: "failed", sha: SHA },
      { name: "scan", state: "pending", sha: SHA },
      { name: "docs", state: "passed" },
      { name: "odd", state: "cancelled", sha: SHA },
    ]),
    gated("gate.passed", [{ name: "lint", state: "passed", sha: SHA }]),
  ];

  assert.deepEqual(observedChecks(entries, ITEM), [
    { name: "verify", source: "local", outcome: "fail", sha: SHA },
    { name: "verify", source: "local", outcome: "pass" },
    { name: "lint", source: "github", outcome: "fail", sha: SHA },
    { name: "scan", source: "github", outcome: "pending", sha: SHA },
    { name: "docs", source: "github", outcome: "pass" },
    // A state the crew does not know is no verdict.
    { name: "odd", source: "github", outcome: "no-verdict", sha: SHA },
    { name: "lint", source: "github", outcome: "pass", sha: SHA },
  ]);
});

test("lines that carry no check result give none", () => {
  const entries = [
    // Another item's.
    logged("step.finished", { step: "verify", status: "succeeded", passed: false, sha: SHA }, "b"),
    // A log written before the verify step said what it found, and other steps.
    logged("step.finished", { step: "verify", status: "succeeded" }),
    logged("step.finished", { step: "code", status: "succeeded", passed: true, sha: SHA }),
    logged("step.started", { step: "verify", passed: true, sha: SHA }),
    // A verdict of an older log, and lists that are not lists of checks.
    logged("gate.failed", { pr: 7, summary: "s" }),
    gated("gate.failed", "lint"),
    gated("gate.failed", ["lint", { state: "failed", sha: SHA }, { name: 7, state: "failed" }]),
    // Not a verdict of the gate.
    logged("pr.opened", { number: 7, url: "u", checks: [{ name: "lint", state: "failed" }] }),
    // A line without a detail.
    logged("gate.passed", undefined),
  ];

  assert.deepEqual(observedChecks(entries, ITEM), []);
});

test("checks that share a name and a commit in one reading are one result, the worst of them", () => {
  const twice = (first: string, second: string) =>
    gated("gate.failed", [
      { name: "test", state: first, sha: SHA },
      { name: "test", state: second, sha: SHA },
    ]);
  const outcomes = (entry: RunLogEntry) =>
    observedChecks([entry], ITEM).map((check) => check.outcome);

  assert.deepEqual(outcomes(twice("failed", "passed")), ["fail"]);
  assert.deepEqual(outcomes(twice("passed", "failed")), ["fail"]);
  assert.deepEqual(outcomes(twice("passed", "pending")), ["pending"]);
  assert.deepEqual(outcomes(twice("passed", "passed")), ["pass"]);
  // Two jobs of one name in one reading are not a fail followed by a pass.
  assert.deepEqual(unrecordedFlaky([twice("failed", "passed")], ITEM), []);
  // On different commits they stay two results.
  const apart = gated("gate.failed", [
    { name: "test", state: "failed", sha: OTHER },
    { name: "test", state: "passed", sha: SHA },
  ]);
  assert.deepEqual(outcomes(apart), ["fail", "pass"]);
});

test("a check.flaky line names its flaky check, and no other line does", () => {
  const detail = { check: "lint", source: "github", sha: SHA };

  assert.deepEqual(flakyOf(logged(FLAKY_EVENT, detail)), LINT);
  assert.deepEqual(flakyOf(logged(FLAKY_EVENT, { ...detail, source: "local" })), {
    ...LINT,
    source: "local",
  });
  assert.equal(flakyOf(logged("gate.failed", detail)), undefined);
  assert.equal(flakyOf(logged(FLAKY_EVENT, undefined)), undefined);
  assert.equal(flakyOf(logged(FLAKY_EVENT, { ...detail, check: 7 })), undefined);
  assert.equal(flakyOf(logged(FLAKY_EVENT, { check: "lint", source: "github" })), undefined);
  assert.equal(flakyOf(logged(FLAKY_EVENT, { ...detail, source: "sonar" })), undefined);
});

test("the flaky checks of an item are the ones its log holds no check.flaky of", () => {
  const seen = [
    verified(false, SHA),
    verified(true, SHA),
    gated("gate.failed", [{ name: "lint", state: "failed", sha: SHA }]),
    gated("gate.passed", [{ name: "lint", state: "passed", sha: SHA }]),
  ];
  const local = { check: "verify", source: "local", sha: SHA };

  assert.deepEqual(unrecordedFlaky(seen, ITEM), [local, LINT]);
  assert.deepEqual(unrecordedFlaky([...seen, logged(FLAKY_EVENT, local)], ITEM), [LINT]);
  assert.deepEqual(
    unrecordedFlaky([...seen, logged(FLAKY_EVENT, local), logged(FLAKY_EVENT, LINT)], ITEM),
    [],
  );
  // What is recorded for another item says nothing of this one, and the other way round.
  assert.deepEqual(unrecordedFlaky([...seen, logged(FLAKY_EVENT, local, "b")], ITEM), [
    local,
    LINT,
  ]);
  assert.deepEqual(unrecordedFlaky(seen, "b"), []);
});

test("results of two items are never matched", () => {
  const entries = [
    verified(false, SHA),
    logged("step.finished", { step: "verify", status: "succeeded", passed: true, sha: SHA }, "b"),
  ];

  assert.deepEqual(unrecordedFlaky(entries, ITEM), []);
  assert.deepEqual(unrecordedFlaky(entries, "b"), []);
});

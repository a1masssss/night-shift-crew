import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type GateReading,
  gateEvidence,
  gateFindings,
  gateSummary,
  gateVerdict,
  headBehind,
  sonarVerdict,
  timeoutFindings,
  timeoutSummary,
} from "../src/gate.ts";
import type { Check } from "../src/github.ts";

const SHA = "abc1234def";

function check(name: string, state: Check["state"], result: string = state): Check {
  return { name, state, result };
}

function reading(status: string | undefined, checks: Check[] = [], sha = SHA): GateReading {
  return {
    headSha: SHA,
    checks,
    ...(status === undefined ? {} : { analysis: { pullRequest: 7, status, sha } }),
  };
}

test("the quality gate counts only for the head commit", () => {
  assert.equal(sonarVerdict(reading("OK")), "green");
  assert.equal(sonarVerdict(reading("ERROR")), "red");
  assert.equal(sonarVerdict(reading("NONE")), "pending");
  assert.equal(sonarVerdict(reading(undefined)), "pending");
  // The analysis of the commit before a revision says nothing about the revision.
  assert.equal(sonarVerdict(reading("OK", [], "older")), "pending");
  assert.equal(sonarVerdict(reading("ERROR", [], "older")), "pending");
  // An analysis that does not name its commit is taken as it is.
  assert.equal(
    sonarVerdict({ headSha: SHA, checks: [], analysis: { pullRequest: 7, status: "OK" } }),
    "green",
  );
});

test("the gate is green only when SonarQube passed and every check did", () => {
  const passed = check("check", "passed");

  assert.equal(gateVerdict(reading("OK", [passed])), "green");
  assert.equal(gateVerdict(reading("OK")), "green");
  assert.equal(gateVerdict(reading("OK", [passed, check("scan", "pending")])), "pending");
  assert.equal(gateVerdict(reading(undefined, [passed])), "pending");
  assert.equal(gateVerdict(reading("ERROR", [passed])), "red");
  assert.equal(gateVerdict(reading("OK", [check("lint", "failed")])), "red");
  // A failed check decides without waiting for the rest.
  assert.equal(gateVerdict(reading(undefined, [check("lint", "failed")])), "red");
});

test("a reading of another head than the commit that was pushed is no verdict", () => {
  const pushed = "fedcba98765";
  const green = reading("OK", [check("check", "passed")]);
  const red = reading("ERROR", [check("lint", "failed")]);

  // GitHub still names the commit before: what its checks and its analysis say is not asked.
  assert.equal(headBehind({ ...green, pushedSha: pushed }), true);
  assert.equal(gateVerdict({ ...green, pushedSha: pushed }), "pending");
  assert.equal(gateVerdict({ ...red, pushedSha: pushed }), "pending");
  // The head is the commit that was pushed: the reading counts as it does without one.
  assert.equal(headBehind({ ...green, pushedSha: SHA }), false);
  assert.equal(gateVerdict({ ...green, pushedSha: SHA }), "green");
  assert.equal(gateVerdict({ ...red, pushedSha: SHA }), "red");
  // No pushed commit is known: the head GitHub names is believed.
  assert.equal(headBehind(green), false);
});

test("the summary is one line on what decided the gate", () => {
  const passed = check("check", "passed");
  const failed = [check("lint", "failed"), check("build", "failed")];

  assert.equal(
    gateSummary(reading("OK", [passed])),
    "SonarQube quality gate passed, 1 GitHub check passed",
  );
  assert.equal(
    gateSummary(reading("OK", [passed, passed])),
    "SonarQube quality gate passed, 2 GitHub checks passed",
  );
  assert.equal(gateSummary(reading("ERROR", [passed])), "SonarQube quality gate failed");
  assert.equal(gateSummary(reading("OK", failed)), "GitHub checks failed (lint, build)");
  assert.equal(
    gateSummary(reading("ERROR", failed)),
    "SonarQube quality gate failed; GitHub checks failed (lint, build)",
  );
});

test("a gate that timed out says what it was waiting for", () => {
  const pending = [check("scan", "pending"), check("deploy", "pending")];

  assert.equal(
    timeoutSummary(reading(undefined), 30 * 60_000),
    "No verdict after 30 minutes: still waiting for the SonarQube analysis of abc1234",
  );
  assert.equal(
    timeoutSummary(reading("OK", pending), 60_000),
    "No verdict after 1 minute: still waiting for GitHub checks (scan, deploy)",
  );
  assert.equal(
    timeoutSummary(reading("NONE", pending), 60_000),
    "No verdict after 1 minute: still waiting for the SonarQube analysis of abc1234 and GitHub checks (scan, deploy)",
  );
  // A head that never became the pushed commit is all the gate waited for.
  assert.equal(
    timeoutSummary({ ...reading("NONE", pending), pushedSha: "fedcba98765" }, 60_000),
    "No verdict after 1 minute: still waiting for GitHub to show fedcba9 as the head of the pull request",
  );
  assert.equal(
    timeoutFindings(reading(undefined), 120_000),
    [
      "No verdict after 2 minutes: still waiting for the SonarQube analysis of abc1234.",
      "Make sure the branch builds and that its CI workflow, the SonarQube scan included, can finish.",
    ].join("\n"),
  );
});

test("the findings list the failed checks and what SonarQube holds against the pull request", () => {
  const red = reading("ERROR", [
    check("check", "passed"),
    { name: "lint", state: "failed", result: "failure", url: "https://github.example/runs/1" },
    check("build", "failed", "timed_out"),
  ]);

  const findings = gateFindings(red, {
    conditions: [
      {
        metric: "new_coverage",
        status: "ERROR",
        comparator: "LT",
        threshold: "80",
        actual: "61.53846153846154",
      },
      { metric: "new_violations", status: "OK", comparator: "GT", threshold: "0", actual: "0" },
      { metric: "odd", status: "ERROR", comparator: "GT", threshold: "A", actual: "" },
    ],
    issues: {
      total: 41,
      items: [
        {
          key: "k1",
          rule: "typescript:S1481",
          severity: "MINOR",
          type: "CODE_SMELL",
          file: "src/list.ts",
          line: 12,
          message: `Remove this unused variable.${"x".repeat(300)}`,
        },
        {
          key: "k2",
          rule: "typescript:S3776",
          severity: "CRITICAL",
          type: "CODE_SMELL",
          file: "src/big.ts",
          message: "Reduce the complexity.",
        },
      ],
    },
    hotspots: {
      total: 1,
      items: [
        {
          key: "h1",
          rule: "typescript:S4721",
          probability: "HIGH",
          file: "src/exec.ts",
          line: 3,
          message: "Make sure this command is safe.",
        },
      ],
    },
  });

  assert.equal(
    findings,
    [
      "Failed GitHub checks:",
      "- lint: failure (https://github.example/runs/1)",
      "- build: timed_out",
      "",
      "SonarQube quality gate conditions not met:",
      "- new_coverage is 61.54 (fails when LT 80)",
      "- odd is  (fails when GT A)",
      "",
      "Open SonarQube issues on the pull request (showing 2 of 41):",
      `- src/list.ts:12 [MINOR typescript:S1481] Remove this unused variable.${"x".repeat(172)}`,
      "- src/big.ts [CRITICAL typescript:S3776] Reduce the complexity.",
      "",
      "Security hotspots to review (1):",
      "- src/exec.ts:3 [HIGH typescript:S4721] Make sure this command is safe.",
    ].join("\n"),
  );
});

test("what a verdict was measured on is the commit of the analysis and of each check itself", () => {
  const stale = { ...check("lint", "failed"), sha: "older" };
  const fresh = { ...check("build", "passed"), sha: SHA };

  // The analysis names the commit; each check keeps its own, whatever the head is.
  assert.deepEqual(gateEvidence(reading("OK", [stale, check("docs", "pending")])), {
    sha: SHA,
    checks: [
      { name: "lint", state: "failed", sha: "older" },
      { name: "docs", state: "pending" },
    ],
  });
  // Without an analysis, the one commit the checks ran on.
  assert.equal(gateEvidence(reading(undefined, [fresh, check("docs", "passed")])).sha, SHA);
  assert.equal(gateEvidence(reading(undefined, [fresh, { ...fresh, name: "test" }])).sha, SHA);
  // Checks of two commits, checks that name none, and no check at all name no commit.
  assert.equal(gateEvidence(reading(undefined, [stale, fresh])).sha, undefined);
  assert.deepEqual(gateEvidence(reading(undefined, [check("docs", "passed")])), {
    checks: [{ name: "docs", state: "passed" }],
  });
  assert.deepEqual(gateEvidence(reading(undefined)), { checks: [] });
  // An analysis that names no commit leaves it to the checks.
  const unnamed = { headSha: SHA, checks: [fresh], analysis: { pullRequest: 7, status: "OK" } };
  assert.equal(gateEvidence(unnamed).sha, SHA);
});

test("findings leave out what there is nothing to say about", () => {
  const nothing = {
    conditions: [],
    issues: { total: 0, items: [] },
    hotspots: { total: 0, items: [] },
  };

  assert.equal(gateFindings(reading("ERROR"), nothing), "");
  assert.equal(gateFindings(reading("ERROR")), "");
  assert.equal(
    gateFindings(reading("OK", [check("lint", "failed", "failure")])),
    "Failed GitHub checks:\n- lint: failure",
  );
});

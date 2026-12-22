import assert from "node:assert/strict";
import { test } from "node:test";
import type { SonarConfig } from "../src/config.ts";
import { SONAR_BASE_URLS, SONAR_PAGE_SIZE, SonarClient } from "../src/sonar.ts";
import { type FakeReply, fakeFetch } from "./helpers.ts";

const SONAR: SonarConfig = { projectKey: "acme_app", organization: "acme", region: "eu" };

function client(routes: Record<string, FakeReply | readonly FakeReply[]>, sonar = SONAR) {
  const { fetch, requests } = fakeFetch(routes);
  const sonarClient = new SonarClient({
    sonar,
    token: "credential",
    fetch,
    sleep: async () => {},
  });
  return { sonar: sonarClient, requests };
}

test("the quality gate of a pull request, with its conditions", async () => {
  const { sonar, requests } = client({
    "/api/qualitygates/project_status": {
      json: {
        projectStatus: {
          status: "ERROR",
          conditions: [
            {
              status: "ERROR",
              metricKey: "new_coverage",
              comparator: "LT",
              errorThreshold: "80",
              actualValue: "61.5",
            },
            { status: "OK", metricKey: "new_violations", comparator: "GT", actualValue: "0" },
          ],
        },
      },
    },
  });

  const gate = await sonar.qualityGate({ pullRequest: 7 });

  assert.deepEqual(gate, {
    status: "ERROR",
    conditions: [
      {
        metric: "new_coverage",
        status: "ERROR",
        comparator: "LT",
        threshold: "80",
        actual: "61.5",
      },
      { metric: "new_violations", status: "OK", comparator: "GT", threshold: "", actual: "0" },
    ],
  });
  assert.deepEqual(requests, [
    {
      method: "GET",
      url: "https://sonarcloud.io/api/qualitygates/project_status?projectKey=acme_app&pullRequest=7",
      headers: { Authorization: "Bearer credential", Accept: "application/json" },
    },
  ]);
});

test("a scope SonarQube never analysed has no gate status", async () => {
  const { sonar } = client({});
  const empty = client({ "/api/qualitygates/project_status": { json: {} } });

  assert.deepEqual(await sonar.qualityGate({ branch: "night/x" }), {
    status: "NONE",
    conditions: [],
  });
  assert.deepEqual(await empty.sonar.qualityGate(), { status: "NONE", conditions: [] });
  assert.match(String(empty.requests[0]?.url), /project_status\?projectKey=acme_app$/);
});

test("a gate that cannot be read is an error, not a verdict", async () => {
  const { sonar } = client({
    "/api/qualitygates/project_status": {
      status: 401,
      json: { errors: [{ msg: "Not authorized" }] },
    },
  });

  await assert.rejects(sonar.qualityGate(), /SonarQube GET .* failed: 401 Not authorized/);
});

test("the client talks to the host of the configured region", async () => {
  const { sonar, requests } = client(
    { "/api/qualitygates": { json: {} } },
    { ...SONAR, region: "us" },
  );

  await sonar.qualityGate();

  assert.ok(requests[0]?.url.startsWith(`${SONAR_BASE_URLS.us}/api/`));
  assert.equal(SONAR_BASE_URLS.eu, "https://sonarcloud.io");
});

test("the last analysis of a pull request is found by its number", async () => {
  const { sonar, requests } = client({
    "/api/project_pull_requests/list": {
      json: {
        pullRequests: [
          { key: "70", status: { qualityGateStatus: "ERROR" }, commit: { sha: "other" } },
          {
            key: "7",
            status: { qualityGateStatus: "OK" },
            commit: { sha: "abc1234" },
            analysisDate: "2026-12-22T21:00:00+0000",
          },
          { key: "8" },
        ],
      },
    },
  });

  assert.deepEqual(await sonar.pullRequestAnalysis(7), {
    pullRequest: 7,
    status: "OK",
    sha: "abc1234",
    analysisDate: "2026-12-22T21:00:00+0000",
  });
  assert.deepEqual(await sonar.pullRequestAnalysis(8), { pullRequest: 8, status: "NONE" });
  assert.equal(await sonar.pullRequestAnalysis(9), undefined);
  assert.match(String(requests[0]?.url), /\/api\/project_pull_requests\/list\?project=acme_app$/);
});

test("open issues come with their file, across pages, up to the limit", async () => {
  const row = (n: number) => ({
    key: `k${n}`,
    rule: "typescript:S1481",
    severity: "MINOR",
    type: "CODE_SMELL",
    component: `acme_app:src/file${n}.ts`,
    line: n,
    message: `message ${n}`,
  });
  const first = Array.from({ length: SONAR_PAGE_SIZE }, (_, n) => row(n + 1));
  const { sonar, requests } = client({
    "p=1&": { json: { paging: { total: 103 }, issues: first } },
    "p=2&": {
      json: {
        paging: { total: 103 },
        issues: [row(101), { key: "k102", component: "other:lib.ts" }, row(103)],
      },
    },
  });

  const all = await sonar.issues({ pullRequest: 7 }, 500);
  const some = await sonar.issues({ pullRequest: 7 }, 2);

  assert.equal(all.total, 103);
  assert.equal(all.items.length, 103);
  assert.deepEqual(all.items[0], {
    key: "k1",
    rule: "typescript:S1481",
    severity: "MINOR",
    type: "CODE_SMELL",
    file: "src/file1.ts",
    line: 1,
    message: "message 1",
  });
  // A row with nothing but a key, in a component of another project.
  assert.deepEqual(all.items[101], {
    key: "k102",
    rule: "",
    severity: "",
    type: "",
    file: "other:lib.ts",
    message: "",
  });
  assert.deepEqual([some.total, some.items.length], [103, 2]);
  assert.equal(
    requests[0]?.url,
    "https://sonarcloud.io/api/issues/search?componentKeys=acme_app&resolved=false&pullRequest=7&p=1&ps=100",
  );
  // Two pages for all of them, one for the first two.
  assert.equal(requests.length, 3);
});

test("a search with no paging counts what it returned", async () => {
  const { sonar } = client({ "/api/issues/search": { json: { issues: [{ key: "a" }] } } });

  const page = await sonar.issues();

  assert.deepEqual([page.total, page.items.length], [1, 1]);
});

test("security hotspots waiting for a review", async () => {
  const { sonar, requests } = client({
    "/api/hotspots/search": {
      json: {
        paging: { pageIndex: 1, pageSize: 100, total: 1 },
        hotspots: [
          {
            key: "h1",
            component: "acme_app:src/exec.ts",
            vulnerabilityProbability: "HIGH",
            status: "TO_REVIEW",
            line: 12,
            message: "Make sure this command is safe.",
            ruleKey: "typescript:S4721",
          },
        ],
      },
    },
  });

  assert.deepEqual(await sonar.hotspots({ branch: "main" }), {
    total: 1,
    items: [
      {
        key: "h1",
        rule: "typescript:S4721",
        probability: "HIGH",
        file: "src/exec.ts",
        line: 12,
        message: "Make sure this command is safe.",
      },
    ],
  });
  assert.equal(
    requests[0]?.url,
    "https://sonarcloud.io/api/hotspots/search?projectKey=acme_app&status=TO_REVIEW&branch=main&p=1&ps=100",
  );
});

test("the measures of the project are read by metric key", async () => {
  const { sonar, requests } = client({
    "/api/measures/component": {
      json: {
        component: {
          key: "acme_app",
          measures: [
            { metric: "coverage", value: "81.4" },
            { metric: "violations", value: "12" },
            { metric: "new_coverage", periods: [{ value: "90" }] },
          ],
        },
      },
    },
  });
  const empty = client({ "/api/measures/component": { json: {} } });

  assert.deepEqual(await sonar.measures(["coverage", "violations", "new_coverage"]), {
    coverage: "81.4",
    violations: "12",
  });
  assert.equal(
    requests[0]?.url,
    "https://sonarcloud.io/api/measures/component?component=acme_app&metricKeys=coverage%2Cviolations%2Cnew_coverage",
  );
  assert.deepEqual(await empty.sonar.measures(["coverage"], { branch: "main" }), {});
  assert.match(String(empty.requests[0]?.url), /metricKeys=coverage&branch=main$/);
});

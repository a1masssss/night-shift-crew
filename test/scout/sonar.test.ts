import assert from "node:assert/strict";
import { test } from "node:test";
import { isBacklogItem } from "../../src/item.ts";
import {
  type SonarFindingsApi,
  sonarHotspotItem,
  sonarIssueItem,
  sonarSource,
} from "../../src/scout/sonar.ts";
import type { SonarHotspot, SonarIssue } from "../../src/sonar.ts";

const ISSUE: SonarIssue = {
  key: "AZx1",
  rule: "typescript:S1481",
  severity: "MINOR",
  type: "CODE_SMELL",
  file: "src/list.ts",
  line: 12,
  message: "Remove this unused variable.",
};

const HOTSPOT: SonarHotspot = {
  key: "AZh7",
  rule: "typescript:S4036",
  probability: "HIGH",
  file: "src/run.ts",
  message: "Make sure the PATH is safe here.",
};

/** A fake SonarQube that serves what it is given and keeps what it was asked. */
function fakeSonar(issues: readonly SonarIssue[], hotspots: readonly SonarHotspot[]) {
  const asked: unknown[] = [];
  const sonar: SonarFindingsApi = {
    issues: async (scope, limit) => {
      asked.push(["issues", scope, limit]);
      return { items: issues, total: issues.length };
    },
    hotspots: async (scope, limit) => {
      asked.push(["hotspots", scope, limit]);
      return { items: hotspots, total: hotspots.length };
    },
  };
  return { sonar, asked };
}

test("an issue becomes an item named after its key", () => {
  assert.deepEqual(sonarIssueItem(ISSUE), {
    id: "sonar-issue-AZx1",
    source: "sonar",
    title: "Remove this unused variable. (src/list.ts)",
    detail: [
      "SonarQube issue AZx1: MINOR CODE_SMELL, rule typescript:S1481.",
      "src/list.ts:12: Remove this unused variable.",
    ].join("\n"),
    priority: 2,
  });
});

test("a hotspot becomes an item that asks for a fix in the code", () => {
  const item = sonarHotspotItem(HOTSPOT);

  assert.equal(item.id, "sonar-hotspot-AZh7");
  assert.equal(item.title, "Security hotspot: Make sure the PATH is safe here. (src/run.ts)");
  assert.equal(item.priority, 0);
  assert.match(item.detail, /HIGH probability, rule typescript:S4036/);
  assert.match(item.detail, /\nsrc\/run\.ts: Make sure the PATH is safe here\.\n/);
  assert.match(item.detail, /never settled by marking it reviewed/);
});

test("the more severe a finding, the earlier it runs", () => {
  const priority = (severity: string) => sonarIssueItem({ ...ISSUE, severity }).priority;
  const hotspot = (probability: string) => sonarHotspotItem({ ...HOTSPOT, probability }).priority;

  assert.deepEqual(
    ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO", "NEW"].map(priority),
    [0, 0, 1, 2, 3, 2],
  );
  assert.deepEqual(["HIGH", "MEDIUM", "LOW", ""].map(hotspot), [0, 1, 2, 2]);
});

test("the source reads the main branch: hotspots first, then issues", async () => {
  const { sonar, asked } = fakeSonar([ISSUE, { ...ISSUE, key: "AZx2" }], [HOTSPOT]);
  const source = sonarSource({ sonar, limit: 30 });

  const items = await source.collect();

  assert.equal(source.name, "sonar");
  assert.deepEqual(
    items.map((item) => item.id),
    ["sonar-hotspot-AZh7", "sonar-issue-AZx1", "sonar-issue-AZx2"],
  );
  assert.ok(items.every(isBacklogItem));
  assert.deepEqual(asked, [
    ["issues", {}, 30],
    ["hotspots", {}, 30],
  ]);
});

test("the source asks for a hundred findings of each kind when given no limit", async () => {
  const { sonar, asked } = fakeSonar([], []);

  assert.deepEqual(await sonarSource({ sonar }).collect(), []);
  assert.deepEqual(asked, [
    ["issues", {}, 100],
    ["hotspots", {}, 100],
  ]);
});

test("a SonarQube that cannot be read fails the scan of the source", async () => {
  const { sonar } = fakeSonar([ISSUE], []);
  const down: SonarFindingsApi = {
    ...sonar,
    hotspots: async () => {
      throw new Error("SonarQube GET /api/hotspots/search failed: 401");
    },
  };

  await assert.rejects(sonarSource({ sonar: down }).collect(), /hotspots\/search failed: 401/);
});

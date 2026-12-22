import type { BacklogItem } from "../item.ts";
import {
  DEFAULT_SONAR_LIMIT,
  type SonarClient,
  type SonarHotspot,
  type SonarIssue,
} from "../sonar.ts";
import { oneLine, place, type WorkSource } from "./source.ts";

/** The part of the SonarQube client the source reads; tests pass a fake. */
export type SonarFindingsApi = Pick<SonarClient, "issues" | "hotspots">;

/** Blockers and criticals first; the rest by how much they matter. */
const ISSUE_PRIORITY: Record<string, number> = {
  BLOCKER: 0,
  CRITICAL: 0,
  MAJOR: 1,
  MINOR: 2,
  INFO: 3,
};

const HOTSPOT_PRIORITY: Record<string, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };

const UNKNOWN_PRIORITY = 2;

export function sonarIssueItem(issue: SonarIssue): BacklogItem {
  return {
    id: `sonar-issue-${issue.key}`,
    source: "sonar",
    title: oneLine(`${issue.message} (${issue.file})`),
    detail: [
      `SonarQube issue ${issue.key}: ${issue.severity} ${issue.type}, rule ${issue.rule}.`,
      `${place(issue.file, issue.line)}: ${issue.message}`,
    ].join("\n"),
    priority: ISSUE_PRIORITY[issue.severity] ?? UNKNOWN_PRIORITY,
  };
}

export function sonarHotspotItem(hotspot: SonarHotspot): BacklogItem {
  return {
    id: `sonar-hotspot-${hotspot.key}`,
    source: "sonar",
    title: oneLine(`Security hotspot: ${hotspot.message} (${hotspot.file})`),
    detail: [
      `SonarQube security hotspot ${hotspot.key}: ${hotspot.probability} probability, rule ${hotspot.rule}.`,
      `${place(hotspot.file, hotspot.line)}: ${hotspot.message}`,
      "Make the code safe. A hotspot is never settled by marking it reviewed.",
    ].join("\n"),
    priority: HOTSPOT_PRIORITY[hotspot.probability] ?? UNKNOWN_PRIORITY,
  };
}

export interface SonarSourceOptions {
  readonly sonar: SonarFindingsApi;
  /** The most issues, and the most hotspots, read in one scan. @default 100 */
  readonly limit?: number;
}

/** The open issues and the security hotspots SonarQube holds against the main branch. */
export function sonarSource(options: SonarSourceOptions): WorkSource {
  const limit = options.limit ?? DEFAULT_SONAR_LIMIT;
  return {
    name: "sonar",
    collect: async () => {
      const [issues, hotspots] = await Promise.all([
        options.sonar.issues({}, limit),
        options.sonar.hotspots({}, limit),
      ]);
      return [...hotspots.items.map(sonarHotspotItem), ...issues.items.map(sonarIssueItem)];
    },
  };
}

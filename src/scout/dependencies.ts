import { resolve } from "node:path";
import { asRecord, asString } from "../http.ts";
import type { BacklogItem } from "../item.ts";
import { isRecord } from "../jsonl.ts";
import { outputTail, type RunCommand } from "../worktree.ts";
import type { WorkSource } from "./source.ts";

/** One row of `npm outdated`. */
export interface OutdatedDependency {
  readonly name: string;
  /** The installed version. */
  readonly current: string;
  /** The newest version the range in `package.json` allows. */
  readonly wanted: string;
  /** The newest version there is. */
  readonly latest: string;
}

/** What npm says instead of rows when it could not answer. */
function npmError(report: Record<string, unknown>): string | undefined {
  const error = report.error;
  if (!isRecord(error) || typeof error.latest === "string") return undefined;
  return [error.code, error.summary].filter((part) => typeof part === "string").join(" ");
}

/**
 * Reads the output of `npm outdated --json`. A package of several workspaces has a list of rows:
 * the first one counts. A package that is not installed has no current version and is left out.
 */
export function parseOutdated(stdout: string): OutdatedDependency[] {
  if (stdout.trim() === "") return [];
  const report = asRecord(JSON.parse(stdout));
  const error = npmError(report);
  if (error !== undefined) throw new Error(`npm outdated failed: ${error}`);
  return Object.entries(report)
    .map(([name, value]) => {
      const row = asRecord(Array.isArray(value) ? value[0] : value);
      return {
        name,
        current: asString(row.current),
        wanted: asString(row.wanted),
        latest: asString(row.latest),
      };
    })
    .filter((dependency) => dependency.current !== "");
}

export type UpdateKind = "patch" | "minor";

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

/** The three numbers of a release; undefined for a pre-release or anything else. */
function release(version: string): [number, number, number] | undefined {
  const match = RELEASE.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/**
 * What kind of update `target` is from `current`; undefined when it is not a newer release of the
 * same major version. Before 1.0 a new minor version may break its users like a major one does,
 * so there only a patch counts.
 */
export function updateKind(current: string, target: string): UpdateKind | undefined {
  const from = release(current);
  const to = release(target);
  if (!from || !to || from[0] !== to[0]) return undefined;
  if (to[1] > from[1]) return from[0] === 0 ? undefined : "minor";
  return to[1] === from[1] && to[2] > from[2] ? "patch" : undefined;
}

/** A dependency and the patch or minor update there is for it. */
export interface DependencyUpdate {
  readonly dependency: OutdatedDependency;
  readonly target: string;
  readonly kind: UpdateKind;
}

/** The newest patch or minor update: the latest release, or else what the range allows. */
export function dependencyUpdate(dependency: OutdatedDependency): DependencyUpdate | undefined {
  for (const target of [dependency.latest, dependency.wanted]) {
    const kind = updateKind(dependency.current, target);
    if (kind) return { dependency, target, kind };
  }
  return undefined;
}

const DEPENDENCY_PRIORITY = 4;

export function dependencyItem(update: DependencyUpdate): BacklogItem {
  const { name, current, latest } = update.dependency;
  const newer =
    latest === update.target
      ? ""
      : ` The latest release, ${latest}, is a bigger step and is left alone.`;
  return {
    // The version is part of the id: the next release is new work.
    id: `dependency-${name}-${update.target}`,
    source: "dependencies",
    title: `Update ${name} from ${current} to ${update.target}`,
    detail: [
      `npm reports ${name} ${current} as outdated: ${update.target} is a ${update.kind} update.${newer}`,
      `Update package.json and the lockfile to ${name} ${update.target}, and nothing else.`,
      "Leave the version as it is when the repository's conventions pin it.",
    ].join("\n"),
    priority: DEPENDENCY_PRIORITY,
  };
}

export const OUTDATED_ARGS: readonly string[] = ["outdated", "--json"];
const OUTDATED_TIMEOUT_MS = 120_000;

export interface DependenciesSourceOptions {
  /** The target repository's checkout. */
  readonly repoPath: string;
  /** Runs `npm outdated`. */
  readonly run: RunCommand;
}

/** The dependencies with a patch or minor update, from `npm outdated --json`. */
export function dependenciesSource(options: DependenciesSourceOptions): WorkSource {
  return {
    name: "dependencies",
    collect: async () => {
      const result = await options.run("npm", OUTDATED_ARGS, {
        cwd: resolve(options.repoPath),
        timeoutMs: OUTDATED_TIMEOUT_MS,
      });
      // npm exits with 1 when something is outdated: the rows on its output are the answer.
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        throw new Error(
          `npm outdated failed with exit code ${result.exitCode}: ${outputTail(result)}`,
        );
      }
      let outdated: OutdatedDependency[];
      try {
        outdated = parseOutdated(result.stdout);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new Error(
          `npm outdated gave no JSON (exit code ${result.exitCode}): ${outputTail(result)}`,
        );
      }
      return outdated.flatMap((dependency) => {
        const update = dependencyUpdate(dependency);
        return update ? [dependencyItem(update)] : [];
      });
    },
  };
}

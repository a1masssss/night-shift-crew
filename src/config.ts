import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type Env, type EnvSource, pickEnv, type SECRET_ENV } from "./env.ts";
import { isMissingFile, isRecord } from "./jsonl.ts";
import { closestKey } from "./suggest.ts";

export const DEFAULT_CONFIG_PATH = "nightshift.config.json";

/** The crew's state directory, git-ignored, in the directory the supervisor runs in. */
export const STATE_DIR = ".nightshift";

// The environment is read in `src/env.ts` only; what it names is still exported from here.
export { CONFIG_ENV, DEFAULT_OMEGA_MODEL, SECRET_ENV } from "./env.ts";

/** The work sources Scout can collect from. */
export const SOURCE_NAMES = [
  "sonar",
  "github-issues",
  "github-ci",
  "coverage",
  "todo",
  "skipped-tests",
  "dependencies",
  "long-files",
  "undocumented-exports",
  "too-many-parameters",
] as const;

export type SourceName = (typeof SOURCE_NAMES)[number];

/** A number for each source that is added to the priority of its items; a source left out adds 0. */
export type SourceWeights = Readonly<Partial<Record<SourceName, number>>>;

/**
 * The most items of each source one shift may take; a source left out has no limit. The names are
 * not checked against the sources: one that matches no source limits nothing.
 */
export type SourceLimits = Readonly<Record<string, number>>;

export const SONAR_REGIONS = ["eu", "us"] as const;

export type SonarRegion = (typeof SONAR_REGIONS)[number];

export interface TargetConfig {
  /** The GitHub repository the crew works on, as `owner/name`. */
  readonly repo: string;
  /**
   * Path of its local checkout. `loadConfig` gives it as an absolute path: a relative one is in the
   * directory of the configuration file. @default "."
   */
  readonly path: string;
}

export interface SonarConfig {
  readonly projectKey: string;
  readonly organization?: string;
  /** SonarQube Cloud region. @default "eu" */
  readonly region: SonarRegion;
}

export interface LimitsConfig {
  /** Revise rounds before an item is left for a human. */
  readonly reviseRounds: number;
  /**
   * Minutes of work on one item before it is left for a human: the time of its finished steps in
   * the run log, so a restart neither resets it nor adds the time the process was down.
   */
  readonly itemMinutes: number;
  /** Timeout of one Tirion run; Omega's own subagent default of 2 minutes is too short. */
  readonly tirionTimeoutMinutes: number;
  /** Retries of a Tirion run that lost its provider connection (exit code 75). */
  readonly tirionRetries: number;
  /**
   * Tirion runs of a whole shift, retries and revise rounds included, counted in the run log so a
   * restart does not reset them. Once they are used up no new item starts and the run closes.
   */
  readonly shiftTirionRuns: number;
  /** How long the gate step waits for SonarQube and the GitHub checks. */
  readonly gateTimeoutMinutes: number;
  readonly gatePollSeconds: number;
  /**
   * Percent of the lines a pull request changes that its tests must run for the gate to be green,
   * measured on the changed lines the coverage report instruments. 0 asks for nothing.
   */
  readonly changedLinesCoverage: number;
  /** Superstep budget of one item's workflow run; Omega's default is 64. */
  readonly maxSupersteps: number;
  /** Sleep before a rescan when the backlog is empty; doubled after each further empty scan. */
  readonly idleSleepSeconds: number;
  /**
   * The most the sleep before a rescan grows to while the backlog stays empty. One below
   * `idleSleepSeconds` leaves the sleep flat at `idleSleepSeconds`.
   */
  readonly idleSleepMaxSeconds: number;
  /**
   * Minutes before the end time from which no new item starts: one started that late is drained
   * and its work wasted. 0 turns the window off.
   */
  readonly lastStartMinutes: number;
  /**
   * Characters of the findings a revise round puts in the Coder's prompt. Longer findings keep
   * their head and their tail, and the full text goes to a file the prompt names.
   */
  readonly findingsMaxChars: number;
  /** Lines a file under `src/` may have; the long-files source asks to split a longer one. */
  readonly longFileLines: number;
  /**
   * Parameters a function or a method under `src/` may be declared with; the too-many-parameters
   * source asks to group those of one with more into an options object.
   */
  readonly maxFunctionParameters: number;
}

/** The non-secret settings in `nightshift.config.json`. */
export interface NightshiftConfig {
  readonly target: TargetConfig;
  readonly sonar: SonarConfig;
  /** Local time of day the supervisor stops at, `HH:MM` on a 24-hour clock. @default "07:00" */
  readonly endTime: string;
  readonly limits: LimitsConfig;
  /** Enabled work sources. @default all of them */
  readonly sources: readonly SourceName[];
  /**
   * Added to the priority of each item of a source before the backlog is ordered. The lower
   * priority runs first, so a negative weight moves a source's items earlier and a positive one
   * later. @default no weights
   */
  readonly sourceWeights?: SourceWeights;
  /**
   * The most items of a source one shift may take, by the name of the source: a whole number of 0
   * or more, and 0 takes nothing. The items are counted in the run log, so a restart does not
   * reset the count. @default no limits
   */
  readonly sourceLimits?: SourceLimits;
}

export const DEFAULT_LIMITS: LimitsConfig = {
  reviseRounds: 3,
  itemMinutes: 90,
  tirionTimeoutMinutes: 30,
  tirionRetries: 3,
  shiftTirionRuns: 200,
  gateTimeoutMinutes: 30,
  gatePollSeconds: 30,
  changedLinesCoverage: 80,
  maxSupersteps: 128,
  idleSleepSeconds: 300,
  idleSleepMaxSeconds: 1800,
  lastStartMinutes: 20,
  findingsMaxChars: 12000,
  longFileLines: 300,
  maxFunctionParameters: 4,
};

export const DEFAULT_END_TIME = "07:00";

/** A configuration that cannot be used; `problems` lists everything wrong with it. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const END_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;

type Problems = string[];

/** The problem for a key the section does not have, with the known key it is closest to, if any. */
function unknownKeyProblem(name: string, key: string, keys: readonly string[]): string {
  const problem = `${name}.${key} is not a known setting`;
  const suggestion = closestKey(key, keys);
  if (suggestion === undefined) return problem;
  return `${problem}. Did you mean ${JSON.stringify(suggestion)}?`;
}

/** The section as an object ({} when absent), with a problem for a wrong type or an unknown key. */
function section(
  value: unknown,
  name: string,
  keys: readonly string[],
  problems: Problems,
): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    problems.push(`${name} must be an object`);
    return {};
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) problems.push(unknownKeyProblem(name, key, keys));
  }
  return value;
}

function requiredString(value: unknown, name: string, problems: Problems): string {
  if (typeof value === "string" && value.trim() !== "") return value;
  problems.push(`${name} must be a non-empty string`);
  return "";
}

function optionalString(
  value: unknown,
  name: string,
  fallback: string,
  problems: Problems,
): string {
  return value === undefined ? fallback : requiredString(value, name, problems);
}

function parseTarget(value: unknown, problems: Problems): TargetConfig {
  const target = section(value, "target", ["repo", "path"], problems);
  const repo = requiredString(target.repo, "target.repo", problems);
  if (repo !== "" && !REPO_PATTERN.test(repo)) {
    problems.push('target.repo must look like "owner/name"');
  }
  return { repo, path: optionalString(target.path, "target.path", ".", problems) };
}

function parseRegion(value: unknown, problems: Problems): SonarRegion {
  if (value === undefined) return "eu";
  if (SONAR_REGIONS.includes(value as SonarRegion)) return value as SonarRegion;
  problems.push(`sonar.region must be one of ${SONAR_REGIONS.join(", ")}`);
  return "eu";
}

function parseSonar(value: unknown, problems: Problems): SonarConfig {
  const sonar = section(value, "sonar", ["projectKey", "organization", "region"], problems);
  const projectKey = requiredString(sonar.projectKey, "sonar.projectKey", problems);
  const region = parseRegion(sonar.region, problems);
  if (sonar.organization === undefined) return { projectKey, region };
  const organization = requiredString(sonar.organization, "sonar.organization", problems);
  return { projectKey, organization, region };
}

function parseEndTime(value: unknown, problems: Problems): string {
  if (value === undefined) return DEFAULT_END_TIME;
  if (typeof value === "string" && END_TIME_PATTERN.test(value)) return value;
  problems.push('endTime must be a time of day like "07:00"');
  return DEFAULT_END_TIME;
}

/** The whole-number limits that 0 turns off. Every other one of them is at least 1. */
const MAY_BE_ZERO: readonly (keyof LimitsConfig)[] = ["lastStartMinutes"];

/** The limits that are a share in percent: any number from 0 to 100, a fraction included. */
const PERCENT: readonly (keyof LimitsConfig)[] = ["changedLinesCoverage"];

function parsePercent(value: unknown, key: keyof LimitsConfig, problems: Problems): number {
  if (typeof value === "number" && value >= 0 && value <= 100) return value;
  problems.push(`limits.${key} must be a number from 0 to 100`);
  return DEFAULT_LIMITS[key];
}

function parseLimit(value: unknown, key: keyof LimitsConfig, problems: Problems): number {
  if (value === undefined) return DEFAULT_LIMITS[key];
  if (PERCENT.includes(key)) return parsePercent(value, key, problems);
  const least = MAY_BE_ZERO.includes(key) ? 0 : 1;
  if (typeof value === "number" && Number.isInteger(value) && value >= least) return value;
  problems.push(`limits.${key} must be a ${least === 0 ? "non-negative" : "positive"} integer`);
  return DEFAULT_LIMITS[key];
}

function parseLimits(value: unknown, problems: Problems): LimitsConfig {
  const keys = Object.keys(DEFAULT_LIMITS) as (keyof LimitsConfig)[];
  const limits = section(value, "limits", keys, problems);
  const entries = keys.map((key) => [key, parseLimit(limits[key], key, problems)] as const);
  return Object.fromEntries(entries) as unknown as LimitsConfig;
}

function parseSources(value: unknown, problems: Problems): readonly SourceName[] {
  if (value === undefined) return SOURCE_NAMES;
  if (!Array.isArray(value)) {
    problems.push("sources must be an array");
    return [];
  }
  const unknown = value.filter((name) => !SOURCE_NAMES.includes(name));
  for (const name of unknown) {
    problems.push(`sources: ${JSON.stringify(name)} is not one of ${SOURCE_NAMES.join(", ")}`);
  }
  // In the canonical order, each source once.
  return SOURCE_NAMES.filter((name) => value.includes(name));
}

/** The weights of `sourceWeights`, with a problem for a key that is no source or a bad value. */
function validateSourceWeights(value: unknown, problems: Problems): SourceWeights {
  const given = section(value, "sourceWeights", SOURCE_NAMES, problems);
  const weights: Partial<Record<SourceName, number>> = {};
  for (const name of SOURCE_NAMES) {
    const weight = given[name];
    if (weight === undefined) continue;
    if (typeof weight === "number" && Number.isFinite(weight)) weights[name] = weight;
    else problems.push(`sourceWeights.${name} must be a finite number`);
  }
  return weights;
}

/** The limits of `sourceLimits`, with a problem for a value that is no whole number of 0 or more. */
function validateSourceLimits(value: unknown, problems: Problems): SourceLimits {
  if (!isRecord(value)) {
    problems.push("sourceLimits must be an object");
    return {};
  }
  const limits = Object.entries(value).filter(([name, limit]) => {
    const valid = typeof limit === "number" && Number.isInteger(limit) && limit >= 0;
    if (!valid) problems.push(`sourceLimits.${name} must be a non-negative integer`);
    return valid;
  });
  return Object.fromEntries(limits) as SourceLimits;
}

const ROOT_KEYS = [
  "target",
  "sonar",
  "endTime",
  "limits",
  "sources",
  "sourceWeights",
  "sourceLimits",
];

/** What the validation of a configuration found. */
export interface ConfigCheck {
  /** Everything wrong with the configuration; empty when it can be used. */
  readonly problems: readonly string[];
  /** The settings with the defaults filled in; undefined when there is a problem. */
  readonly config: NightshiftConfig | undefined;
}

/**
 * Validates parsed JSON and fills in the defaults, without throwing: every problem is listed.
 * These are the only rules of the configuration; `parseConfig` throws what this finds.
 */
export function checkConfig(raw: unknown): ConfigCheck {
  if (!isRecord(raw)) {
    return { problems: ["the configuration must be a JSON object"], config: undefined };
  }
  const problems: Problems = [];
  const root = section(raw, "config", ROOT_KEYS, problems);
  const config: NightshiftConfig = {
    target: parseTarget(root.target, problems),
    sonar: parseSonar(root.sonar, problems),
    endTime: parseEndTime(root.endTime, problems),
    limits: parseLimits(root.limits, problems),
    sources: parseSources(root.sources, problems),
    ...(root.sourceWeights === undefined
      ? {}
      : { sourceWeights: validateSourceWeights(root.sourceWeights, problems) }),
    ...(root.sourceLimits === undefined
      ? {}
      : { sourceLimits: validateSourceLimits(root.sourceLimits, problems) }),
  };
  return { problems, config: problems.length > 0 ? undefined : config };
}

/** Validates parsed JSON and fills in the defaults. Throws a `ConfigError` listing every problem. */
export function parseConfig(raw: unknown): NightshiftConfig {
  const { problems, config } = checkConfig(raw);
  if (config === undefined) throw new ConfigError(problems);
  return config;
}

/** Reads a file as text; tests pass a fake. */
export type ReadTextFile = (path: string) => string;

const readUtf8: ReadTextFile = (file) => readFileSync(file, "utf8");

/**
 * The JSON of `nightshift.config.json` as it was parsed, not validated yet. Throws a `ConfigError`
 * when the file does not exist or is not JSON.
 */
export function readConfigFile(
  path: string = DEFAULT_CONFIG_PATH,
  readText: ReadTextFile = readUtf8,
): unknown {
  let text: string;
  try {
    text = readText(path);
  } catch (error) {
    if (isMissingFile(error)) throw new ConfigError([`${path} does not exist`]);
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ConfigError([`${path} is not valid JSON: ${(error as Error).message}`]);
  }
}

/**
 * The configuration file a command reads, as an absolute path: the one `--config` names, else the
 * one `NIGHTSHIFT_CONFIG` names, else `nightshift.config.json`. A relative one is in `cwd`, and a
 * variable that is unset or blank names none.
 */
export function resolveConfigPath(flag: string | undefined, env: EnvSource, cwd: string): string {
  return resolve(cwd, flag ?? pickEnv(env, ["configPath"]).configPath ?? DEFAULT_CONFIG_PATH);
}

/**
 * The target checkout as an absolute path: a relative `target.path` is in `configDir`, the
 * directory of the configuration file that states it, and an absolute one is kept.
 */
export function resolveTargetPath(configDir: string, path: string): string {
  return resolve(configDir, path);
}

/**
 * Loads and validates the configuration file at `path`, and gives the target checkout as an
 * absolute path, resolved against the directory of that file.
 */
export function loadConfig(
  path: string = DEFAULT_CONFIG_PATH,
  readText: ReadTextFile = readUtf8,
): NightshiftConfig {
  const config = parseConfig(readConfigFile(path, readText));
  const target = { ...config.target, path: resolveTargetPath(dirname(path), config.target.path) };
  return { ...config, target };
}

/** The credentials, as `loadEnv` of `src/env.ts` reads them from the variables of `SECRET_ENV`. */
export type Secrets = { readonly [K in keyof typeof SECRET_ENV]: string };

export type SecretName = keyof Secrets;

/** The non-secret settings that come from the environment: the model and the report issue flag. */
export type EnvSettings = Pick<Env, "model" | "reportIssue">;

/**
 * The next moment the local clock reads `endTime` (`HH:MM`), strictly after `now`: later today,
 * or tomorrow when that time of day has passed.
 */
export function resolveEndTime(endTime: string, now: Date): Date {
  const match = END_TIME_PATTERN.exec(endTime);
  if (!match) throw new ConfigError(['endTime must be a time of day like "07:00"']);
  const end = new Date(now);
  end.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (end.getTime() <= now.getTime()) end.setDate(end.getDate() + 1);
  return end;
}

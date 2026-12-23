import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { NightshiftConfig, SecretName } from "./config.ts";
import { type EnvSource, inspectEnv, pickEnv, SECRET_ENV } from "./env.ts";
import { EXIT_CODES, type ExitCode } from "./exit-codes.ts";
import { GITHUB_API_URL, githubHeaders } from "./github.ts";
import type { Fetch, HttpRequestInit, HttpResponse } from "./http.ts";
import { QUALITY_GATE_PATH, SONAR_BASE_URLS, sonarHeaders } from "./sonar.ts";
import type { RunCommand } from "./worktree.ts";

/** The oldest Node.js the crew runs on: the first that strips types without a flag. */
export const REQUIRED_NODE_VERSION = "22.18.0";
/** The time limit of one request and of one git query. */
export const DOCTOR_TIMEOUT_MS = 10_000;

/** The result of one check; `reason` says why it failed, and never holds a credential. */
export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly reason?: string;
}

/** What the checks read of the machine; tests pass fakes. */
export interface Machine {
  /** The running Node.js version, as in `process.versions.node`. */
  readonly nodeVersion: string;
  /** Whether the path is a file this user may execute. */
  readonly isExecutable: (path: string) => boolean;
  readonly exists: (path: string) => boolean;
  readonly fetch: Fetch;
}

export interface DoctorDeps extends Machine {
  /** The environment as the process holds it; the checks read it through `src/env.ts`. */
  readonly env: EnvSource;
  /** The configuration with the target checkout as an absolute path; undefined when unusable. */
  readonly config: NightshiftConfig | undefined;
  /** Makes the runner of git in a directory. */
  readonly runner: (root: string) => RunCommand;
}

export interface DoctorReport {
  readonly checks: readonly DoctorCheck[];
  /** One line per check: `<name>: ok` or `<name>: <reason>`. */
  readonly lines: readonly string[];
  /** `OK` when every check passed, else `FAILURE`: a missing credential is a failed check too. */
  readonly exitCode: ExitCode;
}

const CONFIG_UNUSABLE = "configuration not usable";

/** A check that passed when there is no reason for it to have failed. */
function verdict(name: string, reason: string | undefined): DoctorCheck {
  return reason === undefined ? { name, ok: true } : { name, ok: false, reason };
}

function versionParts(version: string): number[] {
  return version
    .replace(/^v/, "")
    .split(".")
    .map((part) => Number.parseInt(part, 10));
}

/** True when `found` is `required` or a later version; a version that cannot be read is not. */
export function isAtLeast(found: string, required: string): boolean {
  const have = versionParts(found);
  for (const [index, need] of versionParts(required).entries()) {
    const diff = (have[index] ?? 0) - need;
    if (diff !== 0) return diff > 0;
  }
  return true;
}

function checkNode(found: string): DoctorCheck {
  const reason = `found ${found}, requires ${REQUIRED_NODE_VERSION} or newer`;
  return verdict("Node.js version", isAtLeast(found, REQUIRED_NODE_VERSION) ? undefined : reason);
}

/** Looks the program up in the directories of `PATH`; it is not run. */
function checkOnPath(program: string, path: string, machine: Machine): DoctorCheck {
  const dirs = path.split(delimiter).filter((dir) => dir !== "");
  const found = dirs.some((dir) => machine.isExecutable(join(dir, program)));
  return verdict(`${program} on PATH`, found ? undefined : "not found");
}

/** Unset, empty and blank are all missing. */
function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

function checkCredential(variable: string, value: string | undefined): DoctorCheck {
  return verdict(variable, isSet(value) ? undefined : "not set");
}

/** One authenticated read of a service. */
interface ReadProbe {
  readonly name: string;
  readonly token: string | undefined;
  /** What is read; undefined when the configuration does not say. */
  readonly url: string | undefined;
  readonly headers: (token: string) => Record<string, string>;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

/**
 * Why the read failed, undefined when the service answered 200. The reason is one of a fixed
 * few: what the request threw is never repeated, since it may quote a header or the URL.
 */
async function readFailure(probe: ReadProbe, fetch: Fetch): Promise<string | undefined> {
  if (!isSet(probe.token)) return "token not set";
  if (probe.url === undefined) return CONFIG_UNUSABLE;
  try {
    const response = await fetch(probe.url, { method: "GET", headers: probe.headers(probe.token) });
    return response.status === 200 ? undefined : `HTTP ${response.status}`;
  } catch (error) {
    return isTimeout(error) ? "timeout" : "network error";
  }
}

async function checkRead(probe: ReadProbe, fetch: Fetch): Promise<DoctorCheck> {
  return verdict(probe.name, await readFailure(probe, fetch));
}

function githubProbe(token: string | undefined, config: DoctorDeps["config"]): ReadProbe {
  return {
    name: "GitHub repository read",
    token,
    url: config && `${GITHUB_API_URL}/repos/${config.target.repo}`,
    headers: githubHeaders,
  };
}

/** The read the crew makes for the quality gate of the main branch. */
function sonarProbe(token: string | undefined, config: DoctorDeps["config"]): ReadProbe {
  const query = new URLSearchParams({ projectKey: config?.sonar.projectKey ?? "" });
  return {
    name: "SonarQube project read",
    token,
    url: config && `${SONAR_BASE_URLS[config.sonar.region]}${QUALITY_GATE_PATH}?${query}`,
    headers: sonarHeaders,
  };
}

/** Why the directory is not a clean git work tree. Both queries only read the repository. */
async function treeFailure(git: RunCommand, path: string): Promise<string | undefined> {
  const options = { cwd: path, timeoutMs: DOCTOR_TIMEOUT_MS };
  const inside = await git("git", ["rev-parse", "--is-inside-work-tree"], options);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") return "not a git repository";
  // Without the optional lock, `status` does not refresh the index on disk.
  const status = await git("git", ["--no-optional-locks", "status", "--porcelain"], options);
  if (status.exitCode !== 0) return "git status failed";
  return status.stdout.trim() === "" ? undefined : "uncommitted changes";
}

async function checkoutFailure(deps: DoctorDeps, gitFound: boolean): Promise<string | undefined> {
  const path = deps.config?.target.path;
  if (path === undefined) return CONFIG_UNUSABLE;
  if (!deps.exists(path)) return "checkout path does not exist";
  if (!gitFound) return "git not found";
  try {
    return await treeFailure(deps.runner(path), path);
  } catch {
    return "git could not be run";
  }
}

const SECRET_NAMES = Object.keys(SECRET_ENV) as SecretName[];

function formatCheck(check: DoctorCheck): string {
  return `${check.name}: ${check.reason ?? "ok"}`;
}

/**
 * Checks the machine before a shift, changing nothing: every check runs, in a fixed order,
 * whatever the ones before it found.
 */
export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  // A credential that is missing is left out of `found`, and is a failed check further down.
  const found = inspectEnv(deps.env).values;
  const { path } = pickEnv(deps.env, ["path"]);
  const git = checkOnPath("git", path, deps);
  const checks = [
    checkNode(deps.nodeVersion),
    git,
    checkOnPath("tirion", path, deps),
    ...SECRET_NAMES.map((name) => checkCredential(SECRET_ENV[name], found[name])),
    await checkRead(githubProbe(found.githubToken, deps.config), deps.fetch),
    await checkRead(sonarProbe(found.sonarqubeToken, deps.config), deps.fetch),
    verdict("clean checkout", await checkoutFailure(deps, git.ok)),
  ];
  return {
    checks,
    lines: checks.map(formatCheck),
    exitCode: checks.every((check) => check.ok) ? EXIT_CODES.OK : EXIT_CODES.FAILURE,
  };
}

/** True for a file the user may execute; false for a directory or a path that is not there. */
export function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** `fetch` as the time limit wraps it: the request carries the signal that ends it. */
export type AbortableFetch = (
  url: string,
  init: HttpRequestInit & { readonly signal: AbortSignal },
) => Promise<HttpResponse>;

/** A `fetch` that gives up after `ms`, rejecting with a `TimeoutError`. */
export function timeLimited(inner: AbortableFetch, ms: number): Fetch {
  return (url, init) => inner(url, { ...init, signal: AbortSignal.timeout(ms) });
}

/** This machine: the running Node.js, the file system and the network. */
export function localMachine(): Machine {
  return {
    nodeVersion: process.versions.node,
    isExecutable: isExecutableFile,
    exists: existsSync,
    fetch: timeLimited(fetch, DOCTOR_TIMEOUT_MS),
  };
}

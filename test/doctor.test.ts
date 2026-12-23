import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { type NightshiftConfig, parseConfig } from "../src/config.ts";
import {
  DOCTOR_TIMEOUT_MS,
  type DoctorDeps,
  isAtLeast,
  isExecutableFile,
  localMachine,
  runDoctor,
  timeLimited,
} from "../src/doctor.ts";
import { EXIT_CODES } from "../src/exit-codes.ts";
import type { CommandResult, RunCommand } from "../src/worktree.ts";
import { type FakeReply, fakeFetch, tempDir } from "./helpers.ts";

const TOKENS = {
  ANTHROPIC_API_KEY: "model-credential-a1",
  GITHUB_TOKEN: "github-credential-b2",
  SONARQUBE_TOKEN: "sonar-credential-c3",
};

const CHECKOUT = "/work/app";

const CONFIG: NightshiftConfig = parseConfig({
  target: { repo: "acme/app", path: CHECKOUT },
  sonar: { projectKey: "acme_app" },
});

const GITHUB_READ = "GET https://api.github.com/repos/acme/app";
const SONAR_READ = "GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=acme_app";

const ALL_OK = [
  "Node.js version: ok",
  "git on PATH: ok",
  "tirion on PATH: ok",
  "ANTHROPIC_API_KEY: ok",
  "GITHUB_TOKEN: ok",
  "SONARQUBE_TOKEN: ok",
  "GitHub repository read: ok",
  "SonarQube project read: ok",
  "clean checkout: ok",
];

type GitReply = Partial<CommandResult> | Error;

interface Scenario {
  readonly deps?: Partial<DoctorDeps>;
  readonly routes?: Record<string, FakeReply>;
  /** The answer of `git rev-parse`. @default inside a work tree */
  readonly inside?: GitReply;
  /** The answer of `git status`. @default a clean tree */
  readonly status?: GitReply;
}

/** A machine where every check passes, but for what the scenario changes. */
function machine(scenario: Scenario = {}) {
  const { fetch, requests } = fakeFetch({
    [GITHUB_READ]: { json: { full_name: "acme/app" } },
    [SONAR_READ]: { json: { projectStatus: { status: "OK" } } },
    ...scenario.routes,
  });
  const commands: string[] = [];
  const looked: string[] = [];
  const runner =
    (root: string): RunCommand =>
    async (command, args, options) => {
      commands.push([root, options.cwd, command, ...args].join(" "));
      const reply = args.includes("status")
        ? (scenario.status ?? {})
        : (scenario.inside ?? { stdout: "true\n" });
      if (reply instanceof Error) throw reply;
      return { exitCode: 0, stdout: "", stderr: "", ...reply };
    };
  const deps: DoctorDeps = {
    env: { ...TOKENS, PATH: ["/usr/bin", "", "/opt/bin"].join(delimiter) },
    nodeVersion: "22.18.0",
    isExecutable: (path) => {
      looked.push(path);
      return path.startsWith(join("/opt/bin", "/"));
    },
    exists: (path) => path === CHECKOUT,
    fetch,
    config: CONFIG,
    runner,
    ...scenario.deps,
  };
  return { deps, requests, commands, looked };
}

/** The line of one check, by its name. */
function lineOf(lines: readonly string[], name: string): string | undefined {
  return lines.find((line) => line.startsWith(`${name}: `));
}

test("a machine that is ready gets nine lines of ok and exit code 0, with reads only", async () => {
  const { deps, requests, commands, looked } = machine();

  const report = await runDoctor(deps);

  assert.deepEqual(report.lines, ALL_OK);
  assert.equal(report.exitCode, EXIT_CODES.OK);
  assert.deepEqual(
    report.checks.map((check) => check.ok),
    ALL_OK.map(() => true),
  );
  // One GET each, with the header style of the crew's own clients.
  assert.deepEqual(requests, [
    {
      method: "GET",
      url: "https://api.github.com/repos/acme/app",
      headers: {
        Authorization: `Bearer ${TOKENS.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "night-shift-crew",
      },
    },
    {
      method: "GET",
      url: "https://sonarcloud.io/api/qualitygates/project_status?projectKey=acme_app",
      headers: { Authorization: `Bearer ${TOKENS.SONARQUBE_TOKEN}`, Accept: "application/json" },
    },
  ]);
  // The two git queries, in the checkout; the programs on the PATH were looked up, not run.
  assert.deepEqual(commands, [
    `${CHECKOUT} ${CHECKOUT} git rev-parse --is-inside-work-tree`,
    `${CHECKOUT} ${CHECKOUT} git --no-optional-locks status --porcelain`,
  ]);
  assert.deepEqual(looked, [
    join("/usr/bin", "git"),
    join("/opt/bin", "git"),
    join("/usr/bin", "tirion"),
    join("/opt/bin", "tirion"),
  ]);
});

test("Node.js 22.18.0 and anything later passes, anything earlier does not", async () => {
  for (const version of ["22.18.0", "22.18.1", "22.19.0", "v22.18.0", "23.0.0", "24.1.0-pre"]) {
    assert.equal(isAtLeast(version, "22.18.0"), true, version);
  }
  for (const version of ["22.17.9", "22.0.0", "21.99.99", "20.11.1", "22", "", "latest"]) {
    assert.equal(isAtLeast(version, "22.18.0"), false, version);
  }

  const report = await runDoctor(machine({ deps: { nodeVersion: "22.17.1" } }).deps);

  assert.equal(report.lines[0], "Node.js version: found 22.17.1, requires 22.18.0 or newer");
  assert.equal(report.exitCode, EXIT_CODES.FAILURE);
  // The checks after the one that failed still ran.
  assert.deepEqual(report.lines.slice(1), ALL_OK.slice(1));
});

test("a program that is not on the PATH is named, and nothing is run to find out", async () => {
  const onlyGit = machine({ deps: { isExecutable: (path) => path === join("/usr/bin", "git") } });
  const found = await runDoctor(onlyGit.deps);
  assert.equal(found.lines[1], "git on PATH: ok");
  assert.equal(found.lines[2], "tirion on PATH: not found");
  assert.equal(found.exitCode, EXIT_CODES.FAILURE);
  assert.equal(found.lines[8], "clean checkout: ok");

  const bare = machine({ deps: { env: TOKENS } });
  const none = await runDoctor(bare.deps);
  assert.equal(none.lines[1], "git on PATH: not found");
  assert.equal(none.lines[2], "tirion on PATH: not found");
  // Without git the checkout is not asked about: no command ran at all.
  assert.equal(none.lines[8], "clean checkout: git not found");
  assert.deepEqual(bare.commands, []);
  assert.deepEqual(bare.looked, []);
});

test("each missing credential has its own line, and its service is not asked", async () => {
  const blank = { ANTHROPIC_API_KEY: "", GITHUB_TOKEN: "  \t", PATH: "/opt/bin" };
  const { deps, requests } = machine({ deps: { env: blank } });

  const report = await runDoctor(deps);

  assert.deepEqual(report.lines.slice(3, 8), [
    "ANTHROPIC_API_KEY: not set",
    "GITHUB_TOKEN: not set",
    "SONARQUBE_TOKEN: not set",
    "GitHub repository read: token not set",
    "SonarQube project read: token not set",
  ]);
  assert.equal(report.lines.length, 9);
  assert.equal(report.exitCode, EXIT_CODES.FAILURE);
  assert.deepEqual(requests, []);

  const one = await runDoctor(machine({ deps: { env: { ...TOKENS, SONARQUBE_TOKEN: "" } } }).deps);
  assert.deepEqual(
    one.checks.filter((check) => !check.ok).map((check) => check.name),
    [
      "git on PATH",
      "tirion on PATH",
      "SONARQUBE_TOKEN",
      "SonarQube project read",
      "clean checkout",
    ],
  );
});

test("an answer other than 200 is reported by its status", async () => {
  const { deps, requests } = machine({
    routes: {
      [GITHUB_READ]: { status: 401, json: { message: `Bad credentials ${TOKENS.GITHUB_TOKEN}` } },
      [SONAR_READ]: { status: 404, json: { errors: [{ msg: "Project not found" }] } },
    },
  });

  const report = await runDoctor(deps);

  assert.equal(lineOf(report.lines, "GitHub repository read"), "GitHub repository read: HTTP 401");
  assert.equal(lineOf(report.lines, "SonarQube project read"), "SonarQube project read: HTTP 404");
  assert.equal(report.exitCode, EXIT_CODES.FAILURE);
  // Asked once each: a doctor does not retry.
  assert.equal(requests.length, 2);

  const empty = await runDoctor(machine({ routes: { [GITHUB_READ]: { status: 204 } } }).deps);
  assert.equal(empty.lines[6], "GitHub repository read: HTTP 204");
});

test("a request that throws gets a fixed reason, and no line holds any part of a credential", async () => {
  const timeout = Object.assign(new Error(`timed out with ${TOKENS.GITHUB_TOKEN}`), {
    name: "TimeoutError",
  });
  const refused = new Error(
    `connect ECONNREFUSED, Authorization: Bearer ${TOKENS.SONARQUBE_TOKEN}`,
  );
  const { deps } = machine({ routes: { [GITHUB_READ]: timeout, [SONAR_READ]: refused } });

  const report = await runDoctor(deps);

  assert.equal(report.lines[6], "GitHub repository read: timeout");
  assert.equal(report.lines[7], "SonarQube project read: network error");
  assert.equal(report.exitCode, EXIT_CODES.FAILURE);
  const text = JSON.stringify(report);
  for (const fragment of ["credential", "-a1", "-b2", "-c3", "Bearer", "ECONNREFUSED"]) {
    assert.equal(text.includes(fragment), false, fragment);
  }

  // Something thrown that is not an error at all is a network error too.
  const odd = machine({ deps: { fetch: () => Promise.reject("down") } });
  assert.equal((await runDoctor(odd.deps)).lines[6], "GitHub repository read: network error");
});

test("a checkout that is dirty, not a repository or not there each has its own reason", async () => {
  const reasons: Record<string, Scenario> = {
    "uncommitted changes": { status: { stdout: " M src/cli.ts\n?? notes.txt\n" } },
    "git status failed": { status: { exitCode: 128, stderr: "fatal: bad index" } },
    "not a git repository": { inside: { exitCode: 128, stderr: "fatal: not a git repository" } },
    "checkout path does not exist": { deps: { exists: () => false } },
    "git could not be run": { inside: new Error(`spawn failed ${TOKENS.GITHUB_TOKEN}`) },
  };
  for (const [reason, scenario] of Object.entries(reasons)) {
    const report = await runDoctor(machine(scenario).deps);
    assert.equal(report.lines[8], `clean checkout: ${reason}`);
    assert.equal(report.exitCode, EXIT_CODES.FAILURE);
    assert.deepEqual(report.lines.slice(0, 8), ALL_OK.slice(0, 8));
  }

  // Inside the `.git` directory git answers, but there is no work tree.
  const inGitDir = machine({ inside: { stdout: "false\n" } });
  assert.equal((await runDoctor(inGitDir.deps)).lines[8], "clean checkout: not a git repository");
  assert.equal(inGitDir.commands.length, 1);

  const missing = machine({ deps: { exists: () => false } });
  await runDoctor(missing.deps);
  assert.deepEqual(missing.commands, []);
});

test("without a usable configuration the checks that need it fail and ask nothing", async () => {
  const { deps, requests, commands } = machine({ deps: { config: undefined } });

  const report = await runDoctor(deps);

  assert.deepEqual(report.lines.slice(0, 6), ALL_OK.slice(0, 6));
  assert.deepEqual(report.lines.slice(6), [
    "GitHub repository read: configuration not usable",
    "SonarQube project read: configuration not usable",
    "clean checkout: configuration not usable",
  ]);
  assert.equal(report.exitCode, EXIT_CODES.FAILURE);
  assert.deepEqual(requests, []);
  assert.deepEqual(commands, []);
});

test("the project of another region is read on that region's host", async () => {
  const us = parseConfig({
    target: { repo: "acme/app", path: CHECKOUT },
    sonar: { projectKey: "acme app", region: "us" },
  });
  const { deps, requests } = machine({
    deps: { config: us },
    routes: { "GET https://sonarqube.us/api/qualitygates/project_status": {} },
  });

  const report = await runDoctor(deps);

  assert.equal(report.lines[7], "SonarQube project read: ok");
  assert.equal(
    requests[1]?.url,
    "https://sonarqube.us/api/qualitygates/project_status?projectKey=acme+app",
  );
});

test("only a file the user may execute counts as a program", (t) => {
  const dir = tempDir(t);
  const program = join(dir, "tool");
  const data = join(dir, "notes.txt");
  writeFileSync(program, "#!/bin/sh\n");
  chmodSync(program, 0o755);
  writeFileSync(data, "text\n");
  chmodSync(data, 0o644);
  mkdirSync(join(dir, "folder"));

  assert.equal(isExecutableFile(program), true);
  assert.equal(isExecutableFile(data), false);
  assert.equal(isExecutableFile(join(dir, "folder")), false);
  assert.equal(isExecutableFile(join(dir, "absent")), false);
});

test("a request of the real machine carries a time limit and nothing else new", async () => {
  const seen: { url: string; method: string; headers: unknown; signal: AbortSignal }[] = [];
  const limited = timeLimited(async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, signal: init.signal });
    return { status: 200, text: async () => "" };
  }, DOCTOR_TIMEOUT_MS);

  const response = await limited("https://example.test/x", { method: "GET", headers: { A: "b" } });

  assert.equal(response.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.url, "https://example.test/x");
  assert.equal(seen[0]?.method, "GET");
  assert.deepEqual(seen[0]?.headers, { A: "b" });
  assert.ok(seen[0]?.signal instanceof AbortSignal);
  assert.equal(seen[0]?.signal.aborted, false);
  assert.equal(DOCTOR_TIMEOUT_MS, 10_000);
});

test("the real machine reports the running Node.js and looks at the real file system", (t) => {
  const real = localMachine();
  const dir = tempDir(t);

  assert.equal(real.nodeVersion, process.versions.node);
  assert.equal(real.exists(dir), true);
  assert.equal(real.exists(join(dir, "absent")), false);
  assert.equal(real.isExecutable(process.execPath), true);
  assert.equal(typeof real.fetch, "function");
});

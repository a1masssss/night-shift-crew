import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ConfigError, DEFAULT_LIMITS, SECRET_ENV, SOURCE_NAMES } from "../src/config.ts";
import {
  type ConfigReport,
  CREDENTIAL_NAMES,
  configReport,
  formatConfig,
  formatConfigJson,
  invalidReport,
  runConfigCommand,
} from "../src/config-command.ts";
import type { EnvSource } from "../src/env.ts";
import { EXIT_CODES } from "../src/exit-codes.ts";

const MODULE = fileURLToPath(new URL("../src/config-command.ts", import.meta.url));

const minimal = {
  target: { repo: "octo/widgets" },
  sonar: { projectKey: "octo_widgets" },
};

/** Two problems: a repository that is no slug, and an end time that is no time of day. */
const broken = { ...minimal, target: { repo: "not-a-slug" }, endTime: "7am" };

const BROKEN_PROBLEMS = [
  'target.repo must look like "owner/name"',
  'endTime must be a time of day like "07:00"',
];

/** Every variable the report names, each with a value no output may show. */
const SECRETS: EnvSource = {
  ANTHROPIC_API_KEY: "model-credential-value",
  GITHUB_TOKEN: "github-credential-value",
  SONARQUBE_TOKEN: "sonar-credential-value",
  NOTIFY_WEBHOOK_URL: "https://hooks.example/webhook-value",
};

const ALL_MISSING = {
  ANTHROPIC_API_KEY: "missing",
  GITHUB_TOKEN: "missing",
  SONARQUBE_TOKEN: "missing",
  NOTIFY_WEBHOOK_URL: "missing",
};

const MISSING_LINES = [
  "ANTHROPIC_API_KEY: missing",
  "GITHUB_TOKEN: missing",
  "SONARQUBE_TOKEN: missing",
  "NOTIFY_WEBHOOK_URL: missing",
];

interface Given {
  readonly env?: EnvSource;
  readonly json?: boolean;
}

/** Runs `config` on a file that reads as `read` says and keeps what it printed. */
function runWith(read: () => unknown, given: Given = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = runConfigCommand({
    read,
    env: given.env ?? {},
    ...(given.json === undefined ? {} : { json: given.json }),
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
  });
  return { exitCode, out, err };
}

/** Runs `config` on a file with this parsed JSON. */
function run(raw: unknown, given: Given = {}) {
  return runWith(() => raw, given);
}

function jsonOf(raw: unknown, env: EnvSource = {}): ConfigReport {
  const { out } = run(raw, { env, json: true });
  assert.equal(out.length, 1);
  return JSON.parse(String(out[0]));
}

test("a valid configuration is one line per setting in sorted key order, then the credentials, exit 0", () => {
  const { exitCode, out, err } = run(minimal);

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.deepEqual(out, [
    "endTime = 07:00 (default)",
    "limits.changedLinesCoverage = 80 (default)",
    "limits.findingsMaxChars = 12000 (default)",
    "limits.gatePollSeconds = 30 (default)",
    "limits.gateTimeoutMinutes = 30 (default)",
    "limits.idleSleepMaxSeconds = 1800 (default)",
    "limits.idleSleepSeconds = 300 (default)",
    "limits.itemMinutes = 90 (default)",
    "limits.lastStartMinutes = 20 (default)",
    "limits.longFileLines = 300 (default)",
    "limits.maxFunctionParameters = 4 (default)",
    "limits.maxSupersteps = 128 (default)",
    "limits.reviseRounds = 3 (default)",
    "limits.shiftTirionRuns = 200 (default)",
    "limits.tirionRetries = 3 (default)",
    "limits.tirionTimeoutMinutes = 30 (default)",
    "sonar.projectKey = octo_widgets (file)",
    "sonar.region = eu (default)",
    `sources = ${JSON.stringify(SOURCE_NAMES)} (default)`,
    "target.path = . (default)",
    "target.repo = octo/widgets (file)",
    ...MISSING_LINES,
  ]);
  assert.deepEqual(err, []);
});

test("every setting is printed once, the limits one by one", () => {
  const { values } = configReport(minimal, {});
  const limits = Object.keys(DEFAULT_LIMITS).map((key) => `limits.${key}`);

  assert.deepEqual(
    Object.keys(values).filter((key) => key.startsWith("limits.")),
    limits.sort((a, b) => a.localeCompare(b, "en")),
  );
  assert.equal(Object.keys(values).length, limits.length + 6);
  assert.equal(new Set(Object.keys(values)).size, Object.keys(values).length);
});

test("a setting the file sets is from the file, also when it is set to its default", () => {
  const { values } = configReport(
    {
      target: { repo: "octo/widgets", path: "." },
      sonar: { projectKey: "octo_widgets", region: "eu" },
      endTime: "07:00",
      limits: { reviseRounds: 3, itemMinutes: 45 },
      sources: [...SOURCE_NAMES],
    },
    {},
  );

  assert.deepEqual(values["target.path"], { value: ".", source: "file" });
  assert.deepEqual(values["sonar.region"], { value: "eu", source: "file" });
  assert.deepEqual(values.endTime, { value: "07:00", source: "file" });
  assert.deepEqual(values["limits.reviseRounds"], { value: 3, source: "file" });
  assert.deepEqual(values["limits.itemMinutes"], { value: 45, source: "file" });
  assert.deepEqual(values.sources, { value: SOURCE_NAMES, source: "file" });
  // The limits of the same section the file leaves out are still defaults.
  assert.deepEqual(values["limits.tirionRetries"], { value: 3, source: "default" });
});

test("the optional settings are printed only when the file has them", () => {
  assert.equal("sonar.organization" in configReport(minimal, {}).values, false);
  assert.deepEqual(
    Object.keys(configReport(minimal, {}).values).filter((key) => key.startsWith("sourceWeights")),
    [],
  );

  const { out } = run({
    target: { repo: "octo/widgets", path: "/srv/widgets" },
    sonar: { projectKey: "octo_widgets", organization: "octo" },
    sources: ["todo", "sonar", "todo"],
    sourceWeights: { todo: -1, "github-issues": 0.5 },
  });

  assert.ok(out.includes("sonar.organization = octo (file)"));
  assert.ok(out.includes("target.path = /srv/widgets (file)"));
  // The value in effect: the sources in their canonical order, each once.
  assert.ok(out.includes('sources = ["sonar","todo"] (file)'));
  // The weights follow the sources: a capital sorts as its small letter.
  assert.deepEqual(out.slice(out.indexOf('sources = ["sonar","todo"] (file)') + 1, -4), [
    "sourceWeights.github-issues = 0.5 (file)",
    "sourceWeights.todo = -1 (file)",
    "target.path = /srv/widgets (file)",
    "target.repo = octo/widgets (file)",
  ]);
});

test("source weights without a weight are one setting", () => {
  const { values } = configReport({ ...minimal, sourceWeights: {} }, {});

  assert.deepEqual(values.sourceWeights, { value: {}, source: "file" });
  assert.ok(
    formatConfig(configReport({ ...minimal, sourceWeights: {} }, {})).includes(
      "sourceWeights = {} (file)",
    ),
  );
});

test("the source limits are printed only when the file has them, one setting per source", () => {
  const limited = { ...minimal, sourceLimits: { todo: 2, "github-issues": 0 } };
  const keys = (raw: unknown) =>
    Object.keys(configReport(raw, {}).values).filter((key) => key.startsWith("sourceLimits"));

  assert.deepEqual(keys(minimal), []);
  assert.deepEqual(keys(limited), ["sourceLimits.github-issues", "sourceLimits.todo"]);
  assert.ok(
    formatConfig(configReport(limited, {})).includes("sourceLimits.github-issues = 0 (file)"),
  );
  assert.deepEqual(configReport({ ...minimal, sourceLimits: {} }, {}).values.sourceLimits, {
    value: {},
    source: "file",
  });
});

test("every credential is present or missing, and a blank one is missing", () => {
  assert.deepEqual(CREDENTIAL_NAMES, [...Object.values(SECRET_ENV), "NOTIFY_WEBHOOK_URL"]);
  assert.deepEqual(configReport(minimal, {}).credentials, ALL_MISSING);
  assert.deepEqual(configReport(minimal, SECRETS).credentials, {
    ANTHROPIC_API_KEY: "present",
    GITHUB_TOKEN: "present",
    SONARQUBE_TOKEN: "present",
    NOTIFY_WEBHOOK_URL: "present",
  });

  const some = { ANTHROPIC_API_KEY: "", GITHUB_TOKEN: " \t", SONARQUBE_TOKEN: "sonar-value" };
  assert.deepEqual(configReport(minimal, some).credentials, {
    ...ALL_MISSING,
    SONARQUBE_TOKEN: "present",
  });
  assert.deepEqual(run(minimal, { env: some }).out.slice(-4), [
    "ANTHROPIC_API_KEY: missing",
    "GITHUB_TOKEN: missing",
    "SONARQUBE_TOKEN: present",
    "NOTIFY_WEBHOOK_URL: missing",
  ]);
  // A missing credential is not a problem of the configuration.
  assert.equal(run(minimal).exitCode, EXIT_CODES.OK);
});

test("no value of the environment is printed, as text or as JSON, valid or not", () => {
  const env = { ...SECRETS, OMEGA_MODEL: "model-name-value", REPORT_ISSUE: "report-value" };

  for (const raw of [minimal, broken]) {
    for (const json of [false, true]) {
      const { out, err } = run(raw, { env, json });
      const printed = [...out, ...err].join("\n");
      for (const value of Object.values(env)) {
        assert.equal(printed.includes(value), false, `${value} with json ${json}`);
      }
      assert.match(printed, /ANTHROPIC_API_KEY/);
    }
  }
});

test("--json prints one object: valid, problems, values and credentials, and nothing else", () => {
  const { exitCode, out, err } = run(
    { ...minimal, limits: { reviseRounds: 2 } },
    { env: SECRETS, json: true },
  );

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(out.length, 1);
  assert.equal(String(out[0]).includes("\n"), false);
  assert.deepEqual(err, []);
  const report: ConfigReport = JSON.parse(String(out[0]));
  assert.deepEqual(Object.keys(report), ["valid", "problems", "values", "credentials"]);
  assert.equal(report.valid, true);
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.values["limits.reviseRounds"], { value: 2, source: "file" });
  assert.deepEqual(report.values["limits.itemMinutes"], { value: 90, source: "default" });
  assert.deepEqual(report.values["target.repo"], { value: "octo/widgets", source: "file" });
  assert.deepEqual(report.values.sources, { value: [...SOURCE_NAMES], source: "default" });
  // The same keys in the same order as the lines of the text.
  assert.deepEqual(
    Object.keys(report.values),
    run(minimal)
      .out.slice(0, -4)
      .map((line) => line.split(" = ")[0]),
  );
  assert.deepEqual(report.credentials, {
    ANTHROPIC_API_KEY: "present",
    GITHUB_TOKEN: "present",
    SONARQUBE_TOKEN: "present",
    NOTIFY_WEBHOOK_URL: "present",
  });
});

test("an invalid configuration is every problem on standard error, no setting, exit 78", () => {
  const { exitCode, out, err } = run(broken, { env: { GITHUB_TOKEN: "github-value" } });

  assert.equal(exitCode, EXIT_CODES.CONFIG);
  assert.deepEqual(err, BROKEN_PROBLEMS);
  assert.deepEqual(out, [
    "ANTHROPIC_API_KEY: missing",
    "GITHUB_TOKEN: present",
    "SONARQUBE_TOKEN: missing",
    "NOTIFY_WEBHOOK_URL: missing",
  ]);
});

test("--json prints an invalid configuration as one object too, with no values", () => {
  const { exitCode, out, err } = run(broken, { json: true });

  assert.equal(exitCode, EXIT_CODES.CONFIG);
  assert.deepEqual(err, []);
  assert.deepEqual(jsonOf(broken), {
    valid: false,
    problems: BROKEN_PROBLEMS,
    values: {},
    credentials: ALL_MISSING,
  });
  assert.equal(out[0], formatConfigJson(invalidReport(BROKEN_PROBLEMS, {})));
});

test("a configuration that is no object is one problem", () => {
  for (const raw of [null, [], "octo/widgets", 7]) {
    assert.deepEqual(
      configReport(raw, {}),
      invalidReport(["the configuration must be a JSON object"], {}),
      JSON.stringify(raw),
    );
  }
});

test("a file that is missing or is not JSON is the problem the loader states", () => {
  const missing = () => {
    throw new ConfigError(["nightshift.config.json does not exist"]);
  };

  const text = runWith(missing, { env: SECRETS });
  assert.equal(text.exitCode, EXIT_CODES.CONFIG);
  assert.deepEqual(text.err, ["nightshift.config.json does not exist"]);
  assert.equal(text.out.length, 4);

  const json = runWith(missing, { json: true });
  assert.equal(json.exitCode, EXIT_CODES.CONFIG);
  assert.deepEqual(json.err, []);
  assert.deepEqual(JSON.parse(String(json.out[0])), {
    valid: false,
    problems: ["nightshift.config.json does not exist"],
    values: {},
    credentials: ALL_MISSING,
  });
});

test("a file that cannot be read for another reason is not a problem of the configuration", () => {
  const denied = () => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  };

  assert.throws(() => runWith(denied), { code: "EACCES" });
});

test("the command has no way to write a file or to call the network", () => {
  const source = readFileSync(MODULE, "utf8");

  assert.doesNotMatch(source, /from "node:/);
  assert.doesNotMatch(source, /\bfetch\b/);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONFIG_ENV,
  DEFAULT_OMEGA_MODEL,
  type Env,
  EnvError,
  type EnvProblem,
  type EnvSource,
  inspectEnv,
  loadEnv,
  NOTIFY_WEBHOOK_ENV,
  pickEnv,
  processEnv,
  SECRET_ENV,
} from "../src/env.ts";

const WEBHOOK = "https://hooks.example/services/T000/B000/secret-token";

const CREDENTIALS = {
  ANTHROPIC_API_KEY: "model-credential",
  GITHUB_TOKEN: "github-credential",
  SONARQUBE_TOKEN: "sonar-credential",
};

const COMPLETE: EnvSource = {
  ...CREDENTIALS,
  OMEGA_MODEL: "anthropic:other",
  REPORT_ISSUE: "1",
  NOTIFY_WEBHOOK_URL: WEBHOOK,
  NIGHTSHIFT_CONFIG: "/etc/nightshift/night.json",
  PATH: "/usr/bin:/opt/bin",
  UNRELATED: "x",
};

const REQUIRED = Object.values(SECRET_ENV);

/** The `EnvError` the call throws; the test fails when it throws anything else, or nothing. */
function envErrorOf(call: () => unknown): EnvError {
  try {
    call();
  } catch (error) {
    assert.ok(error instanceof EnvError);
    return error;
  }
  return assert.fail("no error was thrown");
}

function notSet(name: string): EnvProblem {
  return { name, reason: "is not set" };
}

test("a complete environment is returned as one typed object", () => {
  const expected: Env = {
    anthropicApiKey: "model-credential",
    githubToken: "github-credential",
    sonarqubeToken: "sonar-credential",
    model: "anthropic:other",
    reportIssue: true,
    notifyWebhookUrl: WEBHOOK,
    configPath: "/etc/nightshift/night.json",
    path: "/usr/bin:/opt/bin",
  };

  assert.deepEqual(loadEnv(COMPLETE), expected);
});

test("an optional variable that is unset or empty has its default, or is off", () => {
  const defaults = { model: DEFAULT_OMEGA_MODEL, reportIssue: false, path: "" };
  const empty = { OMEGA_MODEL: "", REPORT_ISSUE: "", NOTIFY_WEBHOOK_URL: "", PATH: "" };

  for (const options of [{}, empty]) {
    const env = loadEnv({ ...CREDENTIALS, ...options });
    assert.deepEqual({ model: env.model, reportIssue: env.reportIssue, path: env.path }, defaults);
    assert.equal(env.notifyWebhookUrl, undefined);
  }
  assert.match(DEFAULT_OMEGA_MODEL, /^anthropic:/);
});

test("the report issue flag is on for 1 alone", () => {
  for (const value of ["0", "true", "yes", " 1"]) {
    assert.equal(loadEnv({ ...CREDENTIALS, REPORT_ISSUE: value }).reportIssue, false, value);
  }
  assert.equal(loadEnv({ ...CREDENTIALS, REPORT_ISSUE: "1" }).reportIssue, true);
});

test("the webhook is read without the space around it, and a blank one is off", () => {
  const urlOf = (value: string) =>
    loadEnv({ ...CREDENTIALS, NOTIFY_WEBHOOK_URL: value }).notifyWebhookUrl;

  assert.equal(urlOf(WEBHOOK), WEBHOOK);
  assert.equal(urlOf(` ${WEBHOOK}\n`), WEBHOOK);
  assert.equal(urlOf("  "), undefined);
  // Optional: not one of the credentials `loadEnv` and `doctor` ask for.
  assert.equal(NOTIFY_WEBHOOK_ENV, "NOTIFY_WEBHOOK_URL");
  assert.deepEqual(REQUIRED, ["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "SONARQUBE_TOKEN"]);
});

test("the configuration file is read without the space around it, and a blank one names none", () => {
  const pathOf = (value: string | undefined) =>
    pickEnv({ NIGHTSHIFT_CONFIG: value }, ["configPath"]).configPath;

  assert.equal(pathOf("configs/night.json"), "configs/night.json");
  assert.equal(pathOf(" /etc/nightshift/night.json\n"), "/etc/nightshift/night.json");
  for (const blank of [undefined, "", "   ", "\t\n"]) assert.equal(pathOf(blank), undefined);
  // Optional and no secret: it is not one of the credentials.
  assert.equal(CONFIG_ENV, "NIGHTSHIFT_CONFIG");
  assert.equal((REQUIRED as readonly string[]).includes(CONFIG_ENV), false);
  assert.equal(loadEnv(CREDENTIALS).configPath, undefined);
});

test("each required variable that is unset or empty is the one the error names", () => {
  for (const name of REQUIRED) {
    const { [name]: _dropped, ...unset } = CREDENTIALS;
    for (const source of [unset, { ...CREDENTIALS, [name]: "" }]) {
      const error = envErrorOf(() => loadEnv(source));
      assert.deepEqual(error.problems, [notSet(name)]);
      assert.equal(
        error.message,
        `Invalid configuration:\n- environment variable ${name} is not set`,
      );
      assert.equal(error.name, "EnvError");
    }
  }
});

test("every variable that is wrong is in one error, by name and never by value", () => {
  const source = { ...COMPLETE, GITHUB_TOKEN: "", SONARQUBE_TOKEN: undefined };

  const error = envErrorOf(() => loadEnv(source));

  assert.deepEqual(error.problems, [notSet("GITHUB_TOKEN"), notSet("SONARQUBE_TOKEN")]);
  assert.match(error.message, /GITHUB_TOKEN is not set\n.*SONARQUBE_TOKEN is not set$/);
  for (const value of ["model-credential", WEBHOOK, "anthropic:other", "/usr/bin"]) {
    assert.equal(error.message.includes(value), false, value);
  }
  assert.deepEqual(envErrorOf(() => loadEnv({})).problems, REQUIRED.map(notSet));
});

test("pickEnv reads only the variables a command asks for, in the order it asks", () => {
  const source = { GITHUB_TOKEN: "github-credential", OMEGA_MODEL: "anthropic:other" };

  assert.deepEqual(pickEnv(source, ["githubToken"]), { githubToken: "github-credential" });
  assert.deepEqual(pickEnv(source, ["model", "path"]), { model: "anthropic:other", path: "" });
  assert.deepEqual(pickEnv({}, []), {});
  const error = envErrorOf(() => pickEnv(source, ["sonarqubeToken", "githubToken"]));
  assert.deepEqual(error.problems, [notSet("SONARQUBE_TOKEN")]);
  const both = envErrorOf(() => pickEnv({}, ["sonarqubeToken", "githubToken"]));
  assert.deepEqual(both.problems, [notSet("SONARQUBE_TOKEN"), notSet("GITHUB_TOKEN")]);
});

test("inspectEnv reports the problems without throwing, and keeps what can be used", () => {
  assert.deepEqual(inspectEnv(COMPLETE), { values: loadEnv(COMPLETE), problems: [] });

  const report = inspectEnv({ GITHUB_TOKEN: "github-credential", PATH: "/opt/bin" });

  assert.deepEqual(report.problems, [notSet("ANTHROPIC_API_KEY"), notSet("SONARQUBE_TOKEN")]);
  assert.deepEqual(report.values, {
    githubToken: "github-credential",
    model: DEFAULT_OMEGA_MODEL,
    reportIssue: false,
    notifyWebhookUrl: undefined,
    configPath: undefined,
    path: "/opt/bin",
  });
});

test("without an argument the environment of the process is the one read", () => {
  let outcome: unknown;
  try {
    outcome = loadEnv();
  } catch (error) {
    assert.ok(error instanceof EnvError);
    outcome = error.problems;
  }

  // The credentials of whoever runs the tests may be there or not: both are an answer.
  assert.equal(typeof outcome, "object");
  assert.equal(processEnv(), process.env);
});

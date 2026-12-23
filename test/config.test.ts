import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConfigError,
  DEFAULT_CONFIG_PATH,
  DEFAULT_LIMITS,
  DEFAULT_OMEGA_MODEL,
  loadConfig,
  parseConfig,
  readEnvSettings,
  readNotifyWebhookUrl,
  readSecrets,
  resolveEndTime,
  SECRET_ENV,
  SOURCE_NAMES,
} from "../src/config.ts";

const minimal = {
  target: { repo: "octo/widgets" },
  sonar: { projectKey: "octo_widgets" },
};

/** The problems `parseConfig` reports for `raw`. */
function problemsOf(raw: unknown): readonly string[] {
  try {
    parseConfig(raw);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  return [];
}

test("fills in the defaults for a minimal configuration", () => {
  assert.deepEqual(parseConfig(minimal), {
    target: { repo: "octo/widgets", path: "." },
    sonar: { projectKey: "octo_widgets", region: "eu" },
    endTime: "07:00",
    limits: DEFAULT_LIMITS,
    sources: SOURCE_NAMES,
  });
});

test("keeps every explicit setting", () => {
  const config = parseConfig({
    target: { repo: "octo/widgets", path: "/srv/widgets" },
    sonar: { projectKey: "octo_widgets", organization: "octo", region: "us" },
    endTime: "06:30",
    limits: { reviseRounds: 2, tirionTimeoutMinutes: 45 },
    sources: ["todo", "sonar", "todo"],
  });

  assert.deepEqual(config.target, { repo: "octo/widgets", path: "/srv/widgets" });
  assert.deepEqual(config.sonar, {
    projectKey: "octo_widgets",
    organization: "octo",
    region: "us",
  });
  assert.equal(config.endTime, "06:30");
  assert.deepEqual(config.limits, { ...DEFAULT_LIMITS, reviseRounds: 2, tirionTimeoutMinutes: 45 });
  assert.deepEqual(config.sources, ["sonar", "todo"]);
});

test("the failed CI runs are a source, on unless the sources say otherwise", () => {
  assert.ok(parseConfig(minimal).sources.includes("github-ci"));
  assert.deepEqual(parseConfig({ ...minimal, sources: ["github-ci"] }).sources, ["github-ci"]);
  assert.deepEqual(problemsOf({ ...minimal, sources: ["github-ci", "github-issues"] }), []);
});

test("the defaults set Omega's limits explicitly", () => {
  assert.equal(DEFAULT_LIMITS.reviseRounds, 3);
  assert.equal(DEFAULT_LIMITS.tirionTimeoutMinutes, 30);
  assert.equal(DEFAULT_LIMITS.tirionRetries, 3);
  assert.ok(DEFAULT_LIMITS.maxSupersteps > 64);
});

test("an item has 90 minutes unless the limits say otherwise", () => {
  assert.equal(DEFAULT_LIMITS.itemMinutes, 90);
  assert.equal(parseConfig(minimal).limits.itemMinutes, 90);
  assert.equal(parseConfig({ ...minimal, limits: {} }).limits.itemMinutes, 90);
  assert.equal(parseConfig({ ...minimal, limits: { itemMinutes: 45 } }).limits.itemMinutes, 45);
});

test("a time budget that is not a positive whole number of minutes is rejected", () => {
  for (const itemMinutes of [0, -30, 1.5, "90", null, true]) {
    assert.deepEqual(
      problemsOf({ ...minimal, limits: { itemMinutes } }),
      ["limits.itemMinutes must be a positive integer"],
      JSON.stringify(itemMinutes),
    );
  }
});

test("a shift has 200 Tirion runs unless the limits say otherwise", () => {
  assert.equal(DEFAULT_LIMITS.shiftTirionRuns, 200);
  assert.equal(parseConfig(minimal).limits.shiftTirionRuns, 200);
  assert.equal(parseConfig({ ...minimal, limits: {} }).limits.shiftTirionRuns, 200);
  const custom = parseConfig({ ...minimal, limits: { shiftTirionRuns: 40 } });
  assert.equal(custom.limits.shiftTirionRuns, 40);
  assert.deepEqual(custom.limits, { ...DEFAULT_LIMITS, shiftTirionRuns: 40 });
});

test("a budget of Tirion runs that is not a positive whole number is rejected", () => {
  for (const shiftTirionRuns of [0, -200, 1.5, "200", "unlimited", null, true]) {
    assert.deepEqual(
      problemsOf({ ...minimal, limits: { shiftTirionRuns } }),
      ["limits.shiftTirionRuns must be a positive integer"],
      JSON.stringify(shiftTirionRuns),
    );
  }
});

test("no item starts in the last 20 minutes before the end time unless the limits say otherwise", () => {
  assert.equal(DEFAULT_LIMITS.lastStartMinutes, 20);
  assert.equal(parseConfig(minimal).limits.lastStartMinutes, 20);
  assert.equal(parseConfig({ ...minimal, limits: {} }).limits.lastStartMinutes, 20);
  const custom = parseConfig({ ...minimal, limits: { lastStartMinutes: 45 } });
  assert.equal(custom.limits.lastStartMinutes, 45);
  assert.deepEqual(custom.limits, { ...DEFAULT_LIMITS, lastStartMinutes: 45 });
});

test("0 last start minutes are accepted: they turn the window off", () => {
  const config = parseConfig({ ...minimal, limits: { lastStartMinutes: 0 } });

  assert.equal(config.limits.lastStartMinutes, 0);
  assert.deepEqual(config.limits, { ...DEFAULT_LIMITS, lastStartMinutes: 0 });
});

test("last start minutes that are not a whole number of 0 or more are rejected", () => {
  for (const lastStartMinutes of [-1, -20, 1.5, "20", "never", null, true]) {
    assert.deepEqual(
      problemsOf({ ...minimal, limits: { lastStartMinutes } }),
      ["limits.lastStartMinutes must be a non-negative integer"],
      JSON.stringify(lastStartMinutes),
    );
  }
});

test("the idle sleep grows to 1800 seconds at most unless the limits say otherwise", () => {
  assert.equal(DEFAULT_LIMITS.idleSleepSeconds, 300);
  assert.equal(DEFAULT_LIMITS.idleSleepMaxSeconds, 1800);
  assert.equal(parseConfig(minimal).limits.idleSleepMaxSeconds, 1800);
  assert.equal(parseConfig({ ...minimal, limits: {} }).limits.idleSleepMaxSeconds, 1800);
  const custom = parseConfig({ ...minimal, limits: { idleSleepMaxSeconds: 900 } });
  assert.equal(custom.limits.idleSleepMaxSeconds, 900);
  assert.deepEqual(custom.limits, { ...DEFAULT_LIMITS, idleSleepMaxSeconds: 900 });
});

test("an idle sleep maximum below the idle sleep is accepted: the sleep then stays flat", () => {
  const limits = { idleSleepSeconds: 600, idleSleepMaxSeconds: 300 };

  assert.deepEqual(parseConfig({ ...minimal, limits }).limits, { ...DEFAULT_LIMITS, ...limits });
});

test("an idle sleep and its maximum that are not a positive whole number of seconds are rejected alike", () => {
  for (const key of ["idleSleepSeconds", "idleSleepMaxSeconds"]) {
    for (const value of [0, -1800, 1.5, "1800", "never", null, true]) {
      assert.deepEqual(
        problemsOf({ ...minimal, limits: { [key]: value } }),
        [`limits.${key} must be a positive integer`],
        `${key}: ${JSON.stringify(value)}`,
      );
    }
  }
});

test("the findings of a revise round are capped at 12000 characters unless the limits say otherwise", () => {
  assert.equal(DEFAULT_LIMITS.findingsMaxChars, 12000);
  assert.equal(parseConfig(minimal).limits.findingsMaxChars, 12000);
  assert.equal(parseConfig({ ...minimal, limits: {} }).limits.findingsMaxChars, 12000);
  const custom = parseConfig({ ...minimal, limits: { findingsMaxChars: 3000 } });
  assert.equal(custom.limits.findingsMaxChars, 3000);
});

test("a findings cap that is not a positive whole number of characters is rejected", () => {
  for (const findingsMaxChars of [0, -12000, 1.5, "12000", "many", null, true]) {
    assert.deepEqual(
      problemsOf({ ...minimal, limits: { findingsMaxChars } }),
      ["limits.findingsMaxChars must be a positive integer"],
      JSON.stringify(findingsMaxChars),
    );
  }
});

test("the functions with too many parameters are a source, the last one, on unless the sources say otherwise", () => {
  const name = "too-many-parameters";

  assert.deepEqual(SOURCE_NAMES, [
    "sonar",
    "github-issues",
    "github-ci",
    "coverage",
    "todo",
    "skipped-tests",
    "dependencies",
    "long-files",
    "undocumented-exports",
    name,
  ]);
  assert.ok(parseConfig(minimal).sources.includes(name));
  assert.deepEqual(parseConfig({ ...minimal, sources: [name] }).sources, [name]);
  assert.deepEqual(parseConfig({ ...minimal, sources: [name, "long-files", "todo"] }).sources, [
    "todo",
    "long-files",
    name,
  ]);
  assert.equal(parseConfig({ ...minimal, sources: ["todo"] }).sources.includes(name), false);
  assert.deepEqual(problemsOf({ ...minimal, sourceWeights: { [name]: 2 } }), []);
});

test("a function may have 4 parameters unless the limits say otherwise", () => {
  assert.equal(DEFAULT_LIMITS.maxFunctionParameters, 4);
  assert.equal(parseConfig(minimal).limits.maxFunctionParameters, 4);
  assert.equal(parseConfig({ ...minimal, limits: {} }).limits.maxFunctionParameters, 4);
  const custom = parseConfig({ ...minimal, limits: { maxFunctionParameters: 6 } });
  assert.equal(custom.limits.maxFunctionParameters, 6);
  assert.deepEqual(custom.limits, { ...DEFAULT_LIMITS, maxFunctionParameters: 6 });
});

test("a parameter threshold that is not a positive whole number is rejected", () => {
  for (const maxFunctionParameters of [0, -4, 1.5, "4", "few", null, true]) {
    assert.deepEqual(
      problemsOf({ ...minimal, limits: { maxFunctionParameters } }),
      ["limits.maxFunctionParameters must be a positive integer"],
      JSON.stringify(maxFunctionParameters),
    );
  }
});

test("the undocumented exports are a source, on unless the sources say otherwise", () => {
  const name = "undocumented-exports";

  assert.ok(parseConfig(minimal).sources.includes(name));
  assert.deepEqual(parseConfig({ ...minimal, sources: [name] }).sources, [name]);
  assert.deepEqual(parseConfig({ ...minimal, sources: [name, "long-files", "todo"] }).sources, [
    "todo",
    "long-files",
    name,
  ]);
  assert.equal(parseConfig({ ...minimal, sources: ["todo"] }).sources.includes(name), false);
  assert.deepEqual(problemsOf({ ...minimal, sourceWeights: { [name]: -1 } }), []);
});

test("the long files are a source, on unless the sources say otherwise", () => {
  assert.ok(parseConfig(minimal).sources.includes("long-files"));
  assert.deepEqual(parseConfig({ ...minimal, sources: ["long-files"] }).sources, ["long-files"]);
  assert.deepEqual(parseConfig({ ...minimal, sources: ["long-files", "todo"] }).sources, [
    "todo",
    "long-files",
  ]);
  assert.deepEqual(parseConfig({ ...minimal, sources: ["todo"] }).sources, ["todo"]);
  assert.deepEqual(problemsOf({ ...minimal, sourceWeights: { "long-files": 1 } }), []);
});

test("a file may have 300 lines unless the limits say otherwise", () => {
  assert.equal(DEFAULT_LIMITS.longFileLines, 300);
  assert.equal(parseConfig(minimal).limits.longFileLines, 300);
  assert.equal(parseConfig({ ...minimal, limits: {} }).limits.longFileLines, 300);
  const custom = parseConfig({ ...minimal, limits: { longFileLines: 120 } });
  assert.equal(custom.limits.longFileLines, 120);
  assert.deepEqual(custom.limits, { ...DEFAULT_LIMITS, longFileLines: 120 });
});

test("a line limit that is not a positive whole number of lines is rejected", () => {
  for (const longFileLines of [0, -300, 1.5, "300", "many", null, true]) {
    assert.deepEqual(
      problemsOf({ ...minimal, limits: { longFileLines } }),
      ["limits.longFileLines must be a positive integer"],
      JSON.stringify(longFileLines),
    );
  }
});

test("a configuration without source weights has none", () => {
  assert.equal(parseConfig(minimal).sourceWeights, undefined);
  assert.equal("sourceWeights" in parseConfig(minimal), false);
});

test("empty source weights are kept as they are", () => {
  assert.deepEqual(parseConfig({ ...minimal, sourceWeights: {} }).sourceWeights, {});
});

test("a source weight is any finite number: positive, negative, a fraction or zero", () => {
  const sourceWeights = { sonar: 0, "github-issues": -1, todo: 0.5, dependencies: 2 };

  assert.deepEqual(parseConfig({ ...minimal, sourceWeights }).sourceWeights, sourceWeights);
});

test("source weights that are not an object are rejected", () => {
  for (const sourceWeights of [[], [1], null, "todo", 3]) {
    assert.deepEqual(
      problemsOf({ ...minimal, sourceWeights }),
      ["sourceWeights must be an object"],
      JSON.stringify(sourceWeights),
    );
  }
});

test("a source weight that is not a finite number is rejected by the name of its source", () => {
  for (const weight of ["2", Number.NaN, Number.POSITIVE_INFINITY, null, true]) {
    assert.deepEqual(
      problemsOf({ ...minimal, sourceWeights: { sonar: 1, todo: weight } }),
      ["sourceWeights.todo must be a finite number"],
      String(weight),
    );
  }
});

test("a source weight for a source that does not exist is rejected by its name", () => {
  assert.deepEqual(problemsOf({ ...minimal, sourceWeights: { jira: 1, todo: 1 } }), [
    "sourceWeights.jira is not a known setting",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, sourceWeights: { "github-issue": 1 } }), [
    'sourceWeights.github-issue is not a known setting. Did you mean "github-issues"?',
  ]);
});

test("every problem of the source weights is reported at once", () => {
  const sourceWeights = { jira: 1, todo: "high", coverage: Number.NEGATIVE_INFINITY };

  assert.deepEqual(problemsOf({ ...minimal, sourceWeights }), [
    "sourceWeights.jira is not a known setting",
    "sourceWeights.coverage must be a finite number",
    "sourceWeights.todo must be a finite number",
  ]);
});

test("reports every problem at once", () => {
  const problems = problemsOf({
    target: { repo: "not-a-slug", path: "" },
    sonar: { region: "mars", organization: 7 },
    endTime: "7am",
    limits: { reviseRounds: 0, gatePollSeconds: 1.5, maxSupersteps: "many" },
    sources: ["todo", "jira"],
  });

  assert.deepEqual(problems, [
    'target.repo must look like "owner/name"',
    "target.path must be a non-empty string",
    "sonar.projectKey must be a non-empty string",
    "sonar.region must be one of eu, us",
    "sonar.organization must be a non-empty string",
    'endTime must be a time of day like "07:00"',
    "limits.reviseRounds must be a positive integer",
    "limits.gatePollSeconds must be a positive integer",
    "limits.maxSupersteps must be a positive integer",
    'sources: "jira" is not one of sonar, github-issues, github-ci, coverage, todo, skipped-tests, dependencies, long-files, undocumented-exports, too-many-parameters',
  ]);
});

test("requires the target repository and the Sonar project key", () => {
  assert.deepEqual(problemsOf({}), [
    "target.repo must be a non-empty string",
    "sonar.projectKey must be a non-empty string",
  ]);
});

test("rejects settings it does not know, so a typo is not silently ignored", () => {
  const problems = problemsOf({
    ...minimal,
    endtime: "07:00",
    limits: { reviseRound: 3 },
    target: { repo: "octo/widgets", branch: "main" },
  });

  assert.deepEqual(problems, [
    'config.endtime is not a known setting. Did you mean "endTime"?',
    "target.branch is not a known setting",
    'limits.reviseRound is not a known setting. Did you mean "reviseRounds"?',
  ]);
});

test("names the known setting an unknown one is close to", () => {
  assert.deepEqual(problemsOf({ ...minimal, endtime: "07:00" }), [
    'config.endtime is not a known setting. Did you mean "endTime"?',
  ]);
});

test("gives no hint for an unknown setting that is far from every known one", () => {
  assert.deepEqual(problemsOf({ ...minimal, zzzzqqqq: 1 }), [
    "config.zzzzqqqq is not a known setting",
  ]);
});

test("hints each unknown setting on its own, against the settings of its section", () => {
  const problems = problemsOf({
    ...minimal,
    zzzzqqqq: 1,
    sorces: ["todo"],
    sonar: { projectKey: "octo_widgets", endtime: "07:00", regoin: "us" },
  });

  assert.deepEqual(problems, [
    "config.zzzzqqqq is not a known setting",
    'config.sorces is not a known setting. Did you mean "sources"?',
    "sonar.endtime is not a known setting",
    'sonar.regoin is not a known setting. Did you mean "region"?',
  ]);
});

test("rejects sections and values of the wrong type", () => {
  assert.deepEqual(problemsOf([]), ["the configuration must be a JSON object"]);
  assert.deepEqual(problemsOf(null), ["the configuration must be a JSON object"]);
  assert.deepEqual(problemsOf({ ...minimal, limits: 3, sources: "todo", endTime: 7 }), [
    'endTime must be a time of day like "07:00"',
    "limits must be an object",
    "sources must be an array",
  ]);
  assert.deepEqual(problemsOf({ ...minimal, endTime: "24:00" }), [
    'endTime must be a time of day like "07:00"',
  ]);
});

test("the error message lists the problems", () => {
  assert.throws(() => parseConfig({}), {
    name: "ConfigError",
    message:
      "Invalid configuration:\n- target.repo must be a non-empty string\n- sonar.projectKey must be a non-empty string",
  });
});

test("loadConfig reads and validates the file", () => {
  const paths: string[] = [];
  const config = loadConfig(undefined, (path) => {
    paths.push(path);
    return JSON.stringify(minimal);
  });

  assert.deepEqual(paths, [DEFAULT_CONFIG_PATH]);
  assert.equal(config.target.repo, "octo/widgets");
});

test("loadConfig explains a missing or malformed file", () => {
  const missing = () => {
    throw Object.assign(new Error("no such file"), { code: "ENOENT" });
  };
  const denied = () => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  };

  assert.throws(() => loadConfig("custom.json", missing), /custom\.json does not exist/);
  assert.throws(() => loadConfig("custom.json", () => "{ nope"), /custom\.json is not valid JSON/);
  assert.throws(() => loadConfig("custom.json", denied), { code: "EACCES" });
});

test("the repository's own nightshift.config.json is valid", () => {
  const config = loadConfig();

  assert.match(config.target.repo, /^[\w.-]+\/[\w.-]+$/);
  assert.deepEqual(config.limits, DEFAULT_LIMITS);
});

test("readSecrets takes the credentials from the environment", () => {
  const secrets = readSecrets({
    ANTHROPIC_API_KEY: "model-credential",
    GITHUB_TOKEN: "github-credential",
    SONARQUBE_TOKEN: "sonar-credential",
    UNRELATED: "x",
  });

  assert.deepEqual(secrets, {
    anthropicApiKey: "model-credential",
    githubToken: "github-credential",
    sonarqubeToken: "sonar-credential",
  });
});

test("readSecrets names the missing variables and never a value", () => {
  const env = { ANTHROPIC_API_KEY: "model-credential", GITHUB_TOKEN: "" };

  assert.throws(
    () => readSecrets(env),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.problems, [
        "environment variable GITHUB_TOKEN is not set",
        "environment variable SONARQUBE_TOKEN is not set",
      ]);
      assert.doesNotMatch(error.message, /model-credential/);
      return true;
    },
  );
});

test("readSecrets reads only the credentials a command asks for", () => {
  const env = { GITHUB_TOKEN: "github-credential" };

  assert.deepEqual(readSecrets(env, ["githubToken"]), { githubToken: "github-credential" });
  assert.throws(
    () => readSecrets(env, ["githubToken", "sonarqubeToken"]),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.problems, ["environment variable SONARQUBE_TOKEN is not set"]);
      return true;
    },
  );
});

test("readEnvSettings defaults the model and the report issue flag", () => {
  assert.deepEqual(readEnvSettings({}), { model: DEFAULT_OMEGA_MODEL, reportIssue: false });
  assert.deepEqual(readEnvSettings({ OMEGA_MODEL: "", REPORT_ISSUE: "0" }), {
    model: DEFAULT_OMEGA_MODEL,
    reportIssue: false,
  });
  assert.deepEqual(readEnvSettings({ OMEGA_MODEL: "anthropic:other", REPORT_ISSUE: "1" }), {
    model: "anthropic:other",
    reportIssue: true,
  });
  assert.match(DEFAULT_OMEGA_MODEL, /^anthropic:/);
});

test("readNotifyWebhookUrl reads the optional webhook, and none from a blank variable", () => {
  const url = "https://hooks.example/services/T000/B000/secret-token";

  assert.equal(readNotifyWebhookUrl({ NOTIFY_WEBHOOK_URL: url }), url);
  assert.equal(readNotifyWebhookUrl({ NOTIFY_WEBHOOK_URL: ` ${url}\n` }), url);
  assert.equal(readNotifyWebhookUrl({}), undefined);
  assert.equal(readNotifyWebhookUrl({ NOTIFY_WEBHOOK_URL: "" }), undefined);
  assert.equal(readNotifyWebhookUrl({ NOTIFY_WEBHOOK_URL: "  " }), undefined);
  // Optional: not one of the credentials `readSecrets` and `doctor` ask for.
  assert.deepEqual(Object.values(SECRET_ENV), [
    "ANTHROPIC_API_KEY",
    "GITHUB_TOKEN",
    "SONARQUBE_TOKEN",
  ]);
});

test("resolveEndTime picks today when the time of day is still ahead", () => {
  const now = new Date(2026, 11, 23, 1, 30, 15);

  assert.deepEqual(resolveEndTime("07:00", now), new Date(2026, 11, 23, 7, 0, 0));
});

test("resolveEndTime picks tomorrow when the time of day has passed or is now", () => {
  assert.deepEqual(
    resolveEndTime("07:00", new Date(2026, 11, 22, 22, 0, 0)),
    new Date(2026, 11, 23, 7, 0, 0),
  );
  assert.deepEqual(
    resolveEndTime("07:00", new Date(2026, 11, 23, 7, 0, 0)),
    new Date(2026, 11, 24, 7, 0, 0),
  );
  assert.deepEqual(
    resolveEndTime("00:05", new Date(2026, 11, 31, 23, 59, 0)),
    new Date(2027, 0, 1, 0, 5, 0),
  );
});

test("resolveEndTime rejects a malformed time", () => {
  assert.throws(() => resolveEndTime("7", new Date(2026, 11, 22)), ConfigError);
});

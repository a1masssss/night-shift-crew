import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError } from "../src/config.ts";
import { EnvError } from "../src/env.ts";
import { EXIT_CODES, type ExitCode, exitCodeFor } from "../src/exit-codes.ts";

test("the six exit codes have their values, and no two are the same", () => {
  assert.deepEqual(EXIT_CODES, {
    OK: 0,
    FAILURE: 1,
    USAGE: 2,
    CONFIG: 78,
    LOCK_HELD: 75,
    INTERRUPTED: 130,
  });
  const values = Object.values(EXIT_CODES);
  assert.equal(new Set(values).size, values.length);
});

test("the exit codes cannot be changed or added to", () => {
  const codes: Record<string, number> = EXIT_CODES;

  assert.ok(Object.isFrozen(EXIT_CODES));
  assert.throws(() => {
    codes.OK = 1;
  }, TypeError);
  assert.throws(() => {
    codes.TIMEOUT = 124;
  }, TypeError);
  assert.equal(EXIT_CODES.OK, 0);
});

test("an error is the exit code of what went wrong, and a failure when nothing says more", () => {
  const cases: readonly (readonly [string, unknown, ExitCode])[] = [
    ["a configuration that cannot be used", new ConfigError(["endTime"]), EXIT_CODES.CONFIG],
    [
      "a credential that is missing",
      new EnvError([{ name: "GITHUB_TOKEN", reason: "is not set" }]),
      EXIT_CODES.CONFIG,
    ],
    ["a plain error", new Error("no model provider"), EXIT_CODES.FAILURE],
    ["a type error", new TypeError("not a function"), EXIT_CODES.FAILURE],
    ["a thrown text", "no model provider", EXIT_CODES.FAILURE],
    ["a thrown undefined", undefined, EXIT_CODES.FAILURE],
    ["a thrown look-alike", { name: "ConfigError", problems: [] }, EXIT_CODES.FAILURE],
  ];

  for (const [name, error, code] of cases) {
    assert.equal(exitCodeFor(error), code, name);
  }
});

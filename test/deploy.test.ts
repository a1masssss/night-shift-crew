import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT_CODES } from "../src/exit-codes.ts";

/** The `Name=value` settings of a unit file; comments and section headers are left out. */
function settings(file: string): Map<string, string> {
  const text = readFileSync(fileURLToPath(new URL(`../deploy/${file}`, import.meta.url)), "utf8");
  const pairs = text
    .split("\n")
    .filter((line) => /^[A-Za-z]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const);
  return new Map(pairs);
}

test("the service starts the supervisor again after a crash, and not after a finished shift", () => {
  const unit = settings("nightshift.service");

  assert.equal(unit.get("ExecStart"), "/usr/bin/env node src/cli.ts start");
  assert.equal(unit.get("Restart"), "always");
  assert.equal(unit.get("RestartPreventExitStatus"), `${EXIT_CODES.OK} ${EXIT_CODES.CONFIG}`);
  // Never gives up restarting.
  assert.equal(unit.get("StartLimitIntervalSec"), "0");
});

test("a stop signals the supervisor alone and gives the step in flight time to finish", () => {
  const unit = settings("nightshift.service");

  assert.equal(unit.get("KillMode"), "mixed");
  assert.equal(unit.get("KillSignal"), "SIGTERM");
  assert.equal(unit.get("TimeoutStopSec"), "45min");
});

test("the timer starts the service every evening", () => {
  const timer = settings("nightshift.timer");

  assert.equal(timer.get("Unit"), "nightshift.service");
  assert.equal(timer.get("OnCalendar"), "*-*-* 22:00:00");
  assert.equal(timer.get("WantedBy"), "timers.target");
});

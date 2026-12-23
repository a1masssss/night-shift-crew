import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildDigest,
  DAYS_FLAG,
  DEFAULT_DAYS,
  DIGEST_USAGE,
  type Digest,
  digestFileName,
  MAX_DAYS,
  NO_NIGHTS,
  NO_REASON,
  NO_REASONS,
  NO_SOURCES,
  NO_STEPS,
  parseDigestArgs,
  renderDigest,
  runDigest,
  SLOWEST_STEPS,
  UNKNOWN_SOURCE,
} from "../src/digest.ts";
import { EXIT_CODES } from "../src/exit-codes.ts";
import { type RunLogFile, readRunLogs } from "../src/history.ts";
import { Ledger, type LedgerEntry, type LedgerOutcome } from "../src/ledger.ts";
import type { RunEvent, RunLogEntry } from "../src/runlog.ts";
import { tempDir } from "./helpers.ts";

/**
 * Five nights and their ledger: one before the window, one the window starts in, two inside it
 * (one with a restart and a last line cut short) and one that goes on after `NOW`; beside them an
 * empty log and a file that is no log.
 */
const FIXTURE = fileURLToPath(new URL("./fixtures/digest", import.meta.url));
const RUNS = join(FIXTURE, "runs");
const LEDGER = join(FIXTURE, "ledger.jsonl");
/** The digest of the fixture for the seven days up to `NOW`. */
const EXPECTED = readFileSync(join(FIXTURE, "expected", "digest-2026-12-23.md"), "utf8");

const NOW = "2026-12-23T06:00:00.000Z";
/** Seven days before `NOW`: the first moment of the window. */
const FROM = "2026-12-16T06:00:00.000Z";

const WEEK = { days: 7, now: new Date(NOW) };

interface Scenario {
  readonly args?: readonly string[];
  readonly runsDir?: string;
  readonly ledgerPath?: string;
  readonly now?: string;
}

/** Runs `digest` into a fresh directory of reports and keeps what it printed. */
function digest(t: TestContext, scenario: Scenario = {}) {
  const reportsDir = join(tempDir(t), "reports");
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = runDigest({
    args: scenario.args ?? [],
    runsDir: scenario.runsDir ?? RUNS,
    ledgerPath: scenario.ledgerPath ?? LEDGER,
    reportsDir,
    now: () => new Date(scenario.now ?? NOW),
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
  });
  return { exitCode, out, err, reportsDir };
}

function entry(ts: string, event: RunEvent, fields: Partial<RunLogEntry> = {}): RunLogEntry {
  return { ts, run: "night-1", event, ...fields };
}

/** A finished step of `todo-1`, with its duration when one is given. */
function step(ts: string, name: string, durationMs?: unknown): RunLogEntry {
  const detail = { step: name, ...(durationMs === undefined ? {} : { durationMs }) };
  return entry(ts, "step.finished", {
    item: "todo-1",
    detail: detail as NonNullable<RunLogEntry["detail"]>,
  });
}

function night(runId: string, entries: readonly RunLogEntry[]): RunLogFile {
  return { runId, entries };
}

function ended(
  item: string,
  outcome: LedgerOutcome,
  fields: Partial<LedgerEntry> = {},
): LedgerEntry {
  return { ts: "2026-12-20T00:00:00.000Z", item, outcome, ...fields };
}

/** The sections of a digest by their title, each without its heading. */
function sections(text: string): Map<string, string> {
  const parts = text.split("\n## ").slice(1);
  return new Map(
    parts.map((part) => {
      const [title = "", ...body] = part.split("\n");
      return [title, body.join("\n").trim()];
    }),
  );
}

test("the digest of the fixture is written to digest-<date>.md, byte for byte the expected file", (t) => {
  const { exitCode, out, err, reportsDir } = digest(t);
  const file = join(reportsDir, "digest-2026-12-23.md");

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.deepEqual(out, [`Wrote ${file}`]);
  assert.deepEqual(err, []);
  assert.equal(readFileSync(file, "utf8"), EXPECTED);
  // Nothing is left beside it, and the week is what the command looks back without a flag.
  assert.deepEqual(readdirSync(reportsDir), ["digest-2026-12-23.md"]);
  assert.equal(DEFAULT_DAYS, 7);
  assert.equal(digestFileName("2026-12-23"), "digest-2026-12-23.md");
});

test("the same files and the same now give the same bytes, over the digest of the same day", (t) => {
  const reportsDir = join(tempDir(t), "reports");
  const file = join(reportsDir, "digest-2026-12-23.md");
  mkdirSync(reportsDir);
  writeFileSync(file, "what was here before");
  const options = {
    args: [DAYS_FLAG, "7"],
    runsDir: RUNS,
    ledgerPath: LEDGER,
    reportsDir,
    now: () => new Date(NOW),
    out: () => {},
    err: () => {},
  };

  assert.equal(runDigest(options), EXIT_CODES.OK);
  const first = readFileSync(file, "utf8");
  assert.equal(runDigest(options), EXIT_CODES.OK);

  assert.equal(first, EXPECTED);
  assert.equal(readFileSync(file, "utf8"), first);
  assert.deepEqual(readdirSync(reportsDir), ["digest-2026-12-23.md"]);
});

test("the digest is a pure function of the run logs, the ledger entries and now", () => {
  const runs = readRunLogs(RUNS);
  const ledger = new Ledger({ path: LEDGER }).entries();

  const built = buildDigest(runs, ledger, WEEK);

  assert.deepEqual(buildDigest(runs, ledger, { days: 7, now: new Date(NOW) }), built);
  assert.equal(renderDigest(built), EXPECTED);
  assert.deepEqual(
    { date: built.date, days: built.days, from: built.from, to: built.to },
    { date: "2026-12-23", days: 7, from: FROM, to: NOW },
  );
  // The night before the window and the empty log are no nights of the digest.
  assert.deepEqual(
    built.nights.map((each) => each.runId),
    [
      "night-20261215T220000Z",
      "night-20261220T220000Z",
      "night-20261221T220000Z",
      "night-20261222T220000Z",
    ],
  );
});

test("--days moves the start of the window, and one day is said as one day", (t) => {
  const { exitCode, reportsDir } = digest(t, { args: [DAYS_FLAG, "1"] });

  assert.equal(exitCode, EXIT_CODES.OK);
  const text = readFileSync(join(reportsDir, "digest-2026-12-23.md"), "utf8");
  assert.ok(text.includes(`The last 1 day, from 2026-12-22T06:00:00.000Z to ${NOW}.`));
  const parts = sections(text);
  assert.equal(
    parts.get("Merges per night"),
    [
      "| Night | Merged | Failed | Left for a human |",
      "| --- | --- | --- | --- |",
      "| night-20261221T220000Z | 0 | 0 | 0 |",
      "| night-20261222T220000Z | 1 | 0 | 0 |",
      "| Total | 1 | 0 | 0 |",
    ].join("\n"),
  );
  assert.equal(parts.get("Give-up reasons"), NO_REASONS);
  assert.equal(parts.get("Slowest steps"), "1. `plan` of `todo-6` in night-20261222T220000Z: 30s");
  assert.equal(
    parts.get("Sources that produced the most work"),
    [
      "| Source | Items | Merged | Failed | Left for a human |",
      "| --- | --- | --- | --- | --- |",
      "| todo | 1 | 1 | 0 | 0 |",
    ].join("\n"),
  );
});

test("the window has both its ends in it, and a time that cannot be read is outside", () => {
  const at = (ts: string, item: string) => ended(item, "merged", { ts, source: "todo" });
  const ledger = [
    at("2026-12-16T05:59:59.999Z", "too-old"),
    at(FROM, "first-moment"),
    at(NOW, "last-moment"),
    at("2026-12-23T06:00:00.001Z", "too-new"),
    at("some day", "undated"),
  ];
  const runs = [
    night("night-1", [
      step("2026-12-16T05:59:59.999Z", "plan", 9000),
      step(FROM, "code", 2000),
      step(NOW, "gate", 1000),
      step("2026-12-23T06:00:00.001Z", "merge", 9000),
      step("some day", "verify", 9000),
    ]),
  ];

  const built = buildDigest(runs, ledger, WEEK);

  assert.deepEqual(built.sources, [
    { source: "todo", items: 2, merged: 2, failed: 0, needsHuman: 0 },
  ]);
  assert.deepEqual(
    built.slowestSteps.map((each) => each.step),
    ["code", "gate"],
  );
});

test("a night counts each item once, by the last outcome its lines of the window state", () => {
  const finished = (ts: string, item: string, outcome: string) =>
    entry(ts, "item.finished", { item, detail: { outcome } });
  const runs = [
    night("night-a", [
      finished("2026-12-15T23:00:00.000Z", "before", "merged"),
      finished("2026-12-17T01:00:00.000Z", "todo-1", "failed"),
      finished("2026-12-17T02:00:00.000Z", "todo-1", "merged"),
      finished("2026-12-17T03:00:00.000Z", "todo-2", "needs-human"),
    ]),
    night("night-b", [entry("2026-12-18T22:00:00.000Z", "run.started")]),
    night("night-c", [finished("2026-12-01T22:00:00.000Z", "old", "merged")]),
  ];

  assert.deepEqual(buildDigest(runs, [], WEEK).nights, [
    { runId: "night-a", merged: 1, failed: 0, needsHuman: 1 },
    { runId: "night-b", merged: 0, failed: 0, needsHuman: 0 },
  ]);
});

test("the items that did not merge are grouped by their reason, the largest group first", () => {
  const ledger = [
    ended("a", "needs-human", { reason: "time budget exceeded" }),
    ended("b", "failed", { reason: "The pull request was not merged" }),
    ended("c", "needs-human", { reason: "  time budget\n exceeded " }),
    ended("d", "failed"),
    ended("e", "needs-human", { reason: " " }),
    ended("f", "merged", { reason: "time budget exceeded" }),
    ended("g", "failed", { reason: "Zero checks ran" }),
  ];

  const built = buildDigest([], ledger, WEEK);

  // Two groups of two: the reason that sorts first by its code units comes first.
  assert.deepEqual(built.reasons, [
    { reason: NO_REASON, items: ["d", "e"] },
    { reason: "time budget exceeded", items: ["a", "c"] },
    { reason: "The pull request was not merged", items: ["b"] },
    { reason: "Zero checks ran", items: ["g"] },
  ]);
  assert.equal(
    sections(renderDigest(built)).get("Give-up reasons"),
    [
      `- 2 × ${NO_REASON} (\`d\`, \`e\`)`,
      "- 2 × time budget exceeded (`a`, `c`)",
      "- 1 × The pull request was not merged (`b`)",
      "- 1 × Zero checks ran (`g`)",
    ].join("\n"),
  );
});

test("the slowest steps are the finished steps with a duration, ten at most, ties in log order", () => {
  const ts = "2026-12-20T00:00:00.000Z";
  const many = Array.from({ length: 12 }, (_, index) => step(ts, `step-${index}`, 1000));
  const runs = [
    night("night-a", [
      step(ts, "plan", 5000),
      step(ts, "no-duration"),
      step(ts, "zero", 0),
      step(ts, "negative", -5),
      step(ts, "text", "5000"),
      step(ts, "endless", Number.POSITIVE_INFINITY),
      entry(ts, "step.started", { item: "todo-1", detail: { step: "code", durationMs: 9000 } }),
      entry(ts, "step.finished", { detail: { step: "no-item", durationMs: 9000 } }),
      entry(ts, "step.finished", { item: "todo-1", detail: { durationMs: 9000 } }),
      entry(ts, "step.finished", { item: "todo-1" }),
    ]),
    night("night-b", [step(ts, "code", 7000), ...many]),
  ];

  const { slowestSteps } = buildDigest(runs, [], WEEK);

  assert.equal(SLOWEST_STEPS, 10);
  assert.deepEqual(slowestSteps.slice(0, 2), [
    { step: "code", item: "todo-1", runId: "night-b", durationMs: 7000 },
    { step: "plan", item: "todo-1", runId: "night-a", durationMs: 5000 },
  ]);
  assert.deepEqual(
    slowestSteps.slice(2).map((each) => each.step),
    Array.from({ length: 8 }, (_, index) => `step-${index}`),
  );
});

test("the sources come by their items, then by their merged items, then by name", () => {
  const ledger = [
    ended("a", "merged", { source: "todo" }),
    ended("b", "failed", { source: "todo" }),
    ended("c", "merged", { source: "sonar" }),
    ended("d", "merged", { source: "sonar" }),
    ended("e", "needs-human", { source: "coverage" }),
    ended("f", "needs-human"),
    ended("g", "failed", { source: "a|b" }),
  ];

  const built = buildDigest([], ledger, WEEK);

  assert.deepEqual(built.sources, [
    { source: "sonar", items: 2, merged: 2, failed: 0, needsHuman: 0 },
    { source: "todo", items: 2, merged: 1, failed: 1, needsHuman: 0 },
    { source: "a|b", items: 1, merged: 0, failed: 1, needsHuman: 0 },
    { source: "coverage", items: 1, merged: 0, failed: 0, needsHuman: 1 },
    { source: UNKNOWN_SOURCE, items: 1, merged: 0, failed: 0, needsHuman: 1 },
  ]);
  // A bar in a name does not end its cell.
  assert.ok(renderDigest(built).includes("| a\\|b | 1 | 0 | 1 | 0 |"));
});

test("without a run log and a ledger the digest is written, and every section says there is none", (t) => {
  const empty = tempDir(t);
  const scenario = { runsDir: join(empty, "runs"), ledgerPath: join(empty, "ledger.jsonl") };

  const { exitCode, out, err, reportsDir } = digest(t, scenario);

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(out.length, 1);
  assert.deepEqual(err, []);
  const text = readFileSync(join(reportsDir, "digest-2026-12-23.md"), "utf8");
  assert.deepEqual(
    [...sections(text)],
    [
      ["Merges per night", NO_NIGHTS],
      ["Give-up reasons", NO_REASONS],
      ["Slowest steps", NO_STEPS],
      ["Sources that produced the most work", NO_SOURCES],
    ],
  );
  assert.ok(text.startsWith("# Night shift digest 2026-12-23\n\nThe last 7 days, from "));
  assert.ok(text.endsWith(`${NO_SOURCES}\n`));
  // The command reads: it makes neither the directory of the logs nor the ledger.
  assert.deepEqual(readdirSync(empty), []);
});

test("the date of the file is the day of now in UTC, whatever the time of that day", (t) => {
  for (const [now, name] of [
    ["2026-12-23T00:00:00.000Z", "digest-2026-12-23.md"],
    ["2026-12-23T23:59:59.999Z", "digest-2026-12-23.md"],
    ["2027-01-01T00:00:00.000Z", "digest-2027-01-01.md"],
  ] as const) {
    const { exitCode, reportsDir } = digest(t, { now });

    assert.equal(exitCode, EXIT_CODES.OK);
    assert.deepEqual(readdirSync(reportsDir), [name]);
  }
});

test("only --days and a whole number from 1 to the maximum are the arguments of the command", (t) => {
  assert.equal(parseDigestArgs([]), 7);
  assert.equal(parseDigestArgs([DAYS_FLAG, "1"]), 1);
  assert.equal(parseDigestArgs([DAYS_FLAG, "030"]), 30);
  assert.equal(parseDigestArgs([DAYS_FLAG, String(MAX_DAYS)]), MAX_DAYS);
  assert.equal(DIGEST_USAGE, "Usage: npm run nightshift -- digest [--days <n>]");

  for (const args of [
    [DAYS_FLAG],
    [DAYS_FLAG, "0"],
    [DAYS_FLAG, "-7"],
    [DAYS_FLAG, "7.5"],
    [DAYS_FLAG, "1e2"],
    [DAYS_FLAG, "week"],
    [DAYS_FLAG, ""],
    [DAYS_FLAG, String(MAX_DAYS + 1)],
    [DAYS_FLAG, "7", "extra"],
    [DAYS_FLAG, "7", DAYS_FLAG, "7"],
    ["7"],
    ["--day", "7"],
  ]) {
    assert.equal(parseDigestArgs(args), undefined, args.join(" "));
    const { exitCode, out, err, reportsDir } = digest(t, { args });

    assert.equal(exitCode, EXIT_CODES.USAGE, args.join(" "));
    assert.deepEqual(out, []);
    assert.deepEqual(err, [DIGEST_USAGE]);
    assert.equal(existsSync(reportsDir), false);
  }
});

test("a corrupt run log is named on standard error, and no digest is written", (t) => {
  const runsDir = tempDir(t);
  writeFileSync(join(runsDir, "night-1.jsonl"), 'not json\n{"ts":"x","run":"y","event":"z"}\n');

  const { exitCode, out, err, reportsDir } = digest(t, { runsDir });

  assert.equal(exitCode, EXIT_CODES.FAILURE);
  assert.deepEqual(out, []);
  assert.deepEqual(err, ["Run log night-1.jsonl is corrupt: line 1 is not JSON."]);
  assert.equal(existsSync(reportsDir), false);
});

test("the furthest window still has a start that can be written as a time", () => {
  const built: Digest = buildDigest([], [], { days: MAX_DAYS, now: new Date(NOW) });

  assert.equal(built.from, "2016-12-25T06:00:00.000Z");
  assert.ok(renderDigest(built).includes(`The last ${MAX_DAYS} days, from ${built.from} to `));
});

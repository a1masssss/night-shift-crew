import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { EXIT_CODES } from "../src/exit-codes.ts";
import type { RunLogEntry } from "../src/runlog.ts";
import { parseTimelineArgs, runTimeline, TIMELINE_USAGE } from "../src/timeline-command.ts";
import { NO_ITEMS } from "../src/timeline-html.ts";
import { tempDir } from "./helpers.ts";

const LOG_NAME = "night-1.jsonl";

function line(ts: string, event: string, fields: Partial<RunLogEntry> = {}): string {
  return JSON.stringify({ ts: `2026-12-22T${ts}.000Z`, run: "night-1", event, ...fields });
}

/** One item through a plan and a restart in the middle of its code, with a last line cut short. */
const LOG_LINES = [
  line("20:00:00", "run.started", { role: "supervisor" }),
  line("20:01:00", "item.started", { item: "todo-1", detail: { title: "Fix <the> parser" } }),
  line("20:01:00", "step.started", { item: "todo-1", detail: { step: "plan" } }),
  line("20:02:00", "step.finished", { item: "todo-1", detail: { step: "plan" } }),
  line("20:02:00", "step.started", { item: "todo-1", detail: { step: "code" } }),
  line("20:10:00", "run.resumed", { role: "supervisor" }),
  line("20:11:00", "step.started", { item: "todo-1", detail: { step: "code" } }),
  '{"ts":"2026-12-22T20:12:00.000Z","run":"night-1","event":"step.fin',
];

/** A directory with the fixture log in it. */
function checkout(t: TestContext, lines: readonly string[] = LOG_LINES): string {
  const dir = tempDir(t);
  writeFileSync(join(dir, LOG_NAME), lines.join("\n"));
  return dir;
}

/** Runs `timeline` in a directory and keeps what it printed. */
function timeline(cwd: string, args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = runTimeline({
    args,
    cwd,
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
  });
  return { exitCode, out, err };
}

test("the page of a run log is written to the file --out names, and the exit code is 0", (t) => {
  const dir = checkout(t);
  const page = join(dir, "timeline.html");

  assert.deepEqual(timeline(dir, [LOG_NAME, "--out", "timeline.html"]), {
    exitCode: EXIT_CODES.OK,
    out: [`Wrote ${page}`],
    err: [],
  });

  const html = readFileSync(page, "utf8");
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes('<span class="item-title">Fix &lt;the&gt; parser</span>'));
  // The plan, the code the restart cut and the code the end of the log leaves open.
  assert.equal(html.split("<rect ").length - 1, 3);
  assert.equal(html.split('<line class="restart"').length - 1, 1);
  assert.ok(html.includes("Run night-1. From 2026-12-22T20:00:00Z to 2026-12-22T20:11:00Z"));
  assert.deepEqual(readdirSync(dir).sort(), [LOG_NAME, "timeline.html"]);
});

test("the flag may come first, paths may be absolute, and the same log gives the same page", (t) => {
  const dir = checkout(t);
  const first = join(dir, "first.html");
  const second = join(dir, "second.html");

  assert.equal(timeline(dir, [LOG_NAME, "--out", first]).exitCode, EXIT_CODES.OK);
  assert.equal(timeline(dir, ["--out", second, join(dir, LOG_NAME)]).exitCode, EXIT_CODES.OK);

  assert.equal(readFileSync(first, "utf8"), readFileSync(second, "utf8"));
});

test("a file that is already there is overwritten", (t) => {
  const dir = checkout(t);
  const page = join(dir, "timeline.html");
  writeFileSync(page, "what was here before");

  assert.equal(timeline(dir, [LOG_NAME, "--out", page]).exitCode, EXIT_CODES.OK);

  const html = readFileSync(page, "utf8");
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(!html.includes("what was here before"));
});

test("an empty log, and one without an item, give a page that says so and exit code 0", (t) => {
  for (const lines of [[], [line("20:00:00", "run.started"), "not json"]]) {
    const dir = checkout(t, lines);

    assert.equal(timeline(dir, [LOG_NAME, "--out", "empty.html"]).exitCode, EXIT_CODES.OK);

    assert.ok(readFileSync(join(dir, "empty.html"), "utf8").includes(NO_ITEMS));
  }
});

test("arguments that do not name one log and one page are one usage line and the exit code of usage", (t) => {
  const dir = checkout(t);

  for (const args of [
    [],
    [LOG_NAME],
    ["--out", "timeline.html"],
    [LOG_NAME, "--out"],
    [LOG_NAME, "other.jsonl", "--out", "timeline.html"],
  ]) {
    assert.deepEqual(timeline(dir, args), {
      exitCode: EXIT_CODES.USAGE,
      out: [],
      err: [TIMELINE_USAGE],
    });
  }
  assert.deepEqual(readdirSync(dir), [LOG_NAME]);
  assert.equal(TIMELINE_USAGE, "Usage: npm run nightshift -- timeline <run-log> --out <file.html>");
  assert.deepEqual(parseTimelineArgs(["a.jsonl", "--out", "b.html"]), {
    log: "a.jsonl",
    page: "b.html",
  });
});

test("a log that cannot be read is one line on standard error, exit code 1 and no page", (t) => {
  const dir = checkout(t);
  const page = join(dir, "timeline.html");

  for (const [name, code] of [
    ["night-0.jsonl", "ENOENT"],
    [".", "EISDIR"],
  ] as const) {
    const { exitCode, out, err } = timeline(dir, [name, "--out", page]);

    assert.equal(exitCode, EXIT_CODES.FAILURE);
    assert.deepEqual(out, []);
    assert.equal(err.length, 1);
    assert.match(String(err[0]), new RegExp(`^Cannot read the run log .*: ${code}`));
    assert.ok(!err[0]?.includes("\n"));
  }
  assert.equal(existsSync(page), false);
});

test("a page that cannot be written is one line on standard error and exit code 1", (t) => {
  const dir = checkout(t);
  const page = join(dir, "missing", "timeline.html");

  const { exitCode, out, err } = timeline(dir, [LOG_NAME, "--out", page]);

  assert.equal(exitCode, EXIT_CODES.FAILURE);
  assert.deepEqual(out, []);
  assert.equal(err.length, 1);
  assert.ok(err[0]?.startsWith(`Cannot write the timeline ${page}: ENOENT`), err[0]);
  assert.deepEqual(readdirSync(dir), [LOG_NAME]);
});

test("the page is never written over the run log it is made from", (t) => {
  const dir = checkout(t);
  const log = join(dir, LOG_NAME);

  assert.deepEqual(timeline(dir, [LOG_NAME, "--out", log]), {
    exitCode: EXIT_CODES.FAILURE,
    out: [],
    err: [`The timeline cannot be written over the run log ${log}.`],
  });
  assert.equal(readFileSync(log, "utf8"), LOG_LINES.join("\n"));
});

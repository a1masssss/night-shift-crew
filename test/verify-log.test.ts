import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { EXIT_CODES } from "../src/exit-codes.ts";
import { BAD_LINES_REPORTED, runVerifyLog, VERIFY_LOG_USAGE } from "../src/verify-log.ts";
import { tempDir } from "./helpers.ts";

const STARTED =
  '{"ts":"2026-12-22T20:00:00.000Z","run":"night-1","event":"run.started","role":"supervisor","detail":{"endAt":"2026-12-23T07:00:00.000Z"}}';
const BEAT =
  '{"ts":"2026-12-22T20:01:00.000Z","run":"night-1","event":"heartbeat","role":"supervisor","detail":{"beat":1}}';

/** Runs `verify-log` on a file and keeps what it printed. */
function verify(file: string | undefined) {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = runVerifyLog({
    file,
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
  });
  return { exitCode, out, err };
}

/** A run log of the given lines in a temporary directory, ended by a newline. */
function logOf(t: TestContext, lines: readonly string[]): string {
  const file = join(tempDir(t), "night-1.jsonl");
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

test("a log of valid lines is one line of output and exit code 0", (t) => {
  const file = logOf(t, [STARTED, BEAT]);
  const single = logOf(t, [STARTED]);

  assert.deepEqual(verify(file), {
    exitCode: EXIT_CODES.OK,
    out: [`${file}: 2 lines checked, all valid.`],
    err: [],
  });
  assert.deepEqual(verify(single).out, [`${single}: 1 line checked, all valid.`]);
});

test("a bad line is named by its number and its reason, and the exit code is 1", (t) => {
  const file = logOf(t, [STARTED, "not json", BEAT]);

  assert.deepEqual(verify(file), {
    exitCode: EXIT_CODES.FAILURE,
    out: ["line 2: not valid JSON", `${file}: 1 bad line among 3 lines checked.`],
    err: [],
  });
});

test("only the first ten bad lines are named, and all of them are counted", (t) => {
  // Every third line is good: the bad ones are not the first ten lines of the file.
  const lines = Array.from({ length: 18 }, (_, index) => (index % 3 === 0 ? BEAT : "{}"));
  const file = logOf(t, lines);

  const { exitCode, out, err } = verify(file);

  assert.equal(exitCode, EXIT_CODES.FAILURE);
  assert.equal(BAD_LINES_REPORTED, 10);
  assert.deepEqual(
    out.slice(0, -1),
    [2, 3, 5, 6, 8, 9, 11, 12, 14, 15].map((number) => `line ${number}: event is missing`),
  );
  assert.equal(out.at(-1), `${file}: 12 bad lines among 18 lines checked.`);
  assert.deepEqual(err, []);
});

test("without a file the usage is one line on standard error, and the exit code is the one of usage", () => {
  assert.deepEqual(verify(undefined), {
    exitCode: EXIT_CODES.USAGE,
    out: [],
    err: [VERIFY_LOG_USAGE],
  });
});

test("a file that cannot be read is one line on standard error, and the exit code is 1", (t) => {
  const dir = tempDir(t);
  const missing = join(dir, "night-0.jsonl");

  for (const [file, code] of [
    [missing, "ENOENT"],
    [dir, "EISDIR"],
  ] as const) {
    const { exitCode, out, err } = verify(file);

    assert.equal(exitCode, EXIT_CODES.FAILURE);
    assert.deepEqual(out, []);
    assert.equal(err.length, 1);
    assert.ok(err[0]?.startsWith(`Cannot read the run log ${file}: ${code}`), err[0]);
    assert.ok(!err[0]?.includes("\n"));
  }
});

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { EXIT_CODES } from "../src/exit-codes.ts";
import {
  NO_QUARANTINED,
  QUARANTINE_FILE,
  QUARANTINE_USAGE,
  type QuarantineEntry,
  QuarantineError,
  quarantinedAmong,
  quarantineReasons,
  REASON_FLAG,
  readQuarantine,
  runQuarantineCommand,
  SKIPPED_EVENT,
  skippedItems,
  writeQuarantine,
} from "../src/quarantine.ts";
import type { RunLogEntry } from "../src/runlog.ts";
import { tempDir } from "./helpers.ts";

const ISSUE: QuarantineEntry = { id: "github-issue-73", reason: "Waits for a decision" };
const SMELL: QuarantineEntry = { id: "sonar-AX1", reason: "A false positive" };
const FIXME: QuarantineEntry = { id: "todo-1", reason: "The owner is on it" };

/** The text the commands write for a list: sorted by id, indented, one newline at the end. */
function textOf(entries: readonly QuarantineEntry[]): string {
  return `${JSON.stringify(entries, null, 2)}\n`;
}

/** A quarantine file in a state directory that does not exist yet, as in a fresh checkout. */
function setup(t: TestContext, text?: string) {
  const stateDir = join(tempDir(t), ".nightshift");
  const path = join(stateDir, QUARANTINE_FILE);
  if (text !== undefined) {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path, text);
  }
  /** Runs `quarantine` on the file and keeps what it printed. */
  const run = (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const exitCode = runQuarantineCommand({
      args,
      path,
      out: (line) => void out.push(line),
      err: (line) => void err.push(line),
    });
    return { exitCode, out, err };
  };
  /** The text of the file, or undefined while there is none. */
  const fileText = () => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
  return { stateDir, path, run, text: fileText };
}

test("a list that is not there is empty, and one that is there is read in the order of the ids", (t) => {
  const missing = setup(t);
  const unsorted = setup(t, JSON.stringify([FIXME, { ...ISSUE, by: "the operator" }, SMELL]));

  assert.deepEqual(readQuarantine(missing.path), []);
  // Only the two fields of an entry are kept.
  assert.deepEqual(readQuarantine(unsorted.path), [ISSUE, SMELL, FIXME]);
  assert.deepEqual(readQuarantine(setup(t, "[]").path), []);
});

test("a list that is not a JSON array of entries is an error that names the file and the fault", (t) => {
  const cases: readonly (readonly [text: string, fault: string])[] = [
    ["{ not json", "it is not valid JSON"],
    ["", "it is not valid JSON"],
    ['{"id":"todo-1","reason":"x"}', "it is not a JSON array"],
    ['[{"id":"todo-1","reason":"x"},{"id":"todo-2"}]', "entry 2 is not"],
    ['[{"id":7,"reason":"x"}]', "entry 1 is not"],
    ['["todo-1"]', "entry 1 is not"],
  ];

  for (const [text, fault] of cases) {
    const { path } = setup(t, text);
    assert.throws(
      () => readQuarantine(path),
      (error) =>
        error instanceof QuarantineError &&
        error.message.startsWith(`The quarantine list ${path} cannot be read: ${fault}`),
      text,
    );
  }
  // Anything but a missing file is unreadable, a directory in its place too.
  const { stateDir } = setup(t, "[]");
  assert.throws(() => readQuarantine(stateDir), QuarantineError);
});

test("the list is written sorted by id, through a temporary file that does not stay", (t) => {
  const { stateDir, path, text } = setup(t);

  writeQuarantine(path, [FIXME, ISSUE]);

  assert.equal(text(), textOf([ISSUE, FIXME]));
  // By `localeCompare`: a bare sort would put `Zeta` before `alpha`.
  writeQuarantine(path, [
    { id: "Zeta", reason: "z" },
    { id: "alpha", reason: "a" },
  ]);
  assert.deepEqual(
    readQuarantine(path).map((entry) => entry.id),
    ["alpha", "Zeta"],
  );
  assert.deepEqual(readdirSync(stateDir), [QUARANTINE_FILE]);
});

test("add creates the file and the state directory, and keeps the list sorted by id", (t) => {
  const { stateDir, run, text } = setup(t);

  assert.deepEqual(run("add", FIXME.id, REASON_FLAG, FIXME.reason), {
    exitCode: EXIT_CODES.OK,
    out: ["Quarantined todo-1."],
    err: [],
  });
  assert.equal(text(), textOf([FIXME]));
  // The flag may stand before the id, and a reason is kept on one line.
  assert.deepEqual(run("add", REASON_FLAG, "  Waits for\n a decision ", ISSUE.id), {
    exitCode: EXIT_CODES.OK,
    out: ["Quarantined github-issue-73."],
    err: [],
  });
  assert.equal(text(), textOf([ISSUE, FIXME]));
  assert.deepEqual(readdirSync(stateDir), [QUARANTINE_FILE]);
});

test("add of an item that is already on the list fails and keeps its reason", (t) => {
  const { path, run, text } = setup(t, textOf([ISSUE]));

  assert.deepEqual(run("add", ISSUE.id, REASON_FLAG, "Another reason"), {
    exitCode: EXIT_CODES.FAILURE,
    out: [],
    err: ["github-issue-73 is already quarantined; nothing was changed."],
  });
  assert.equal(text(), textOf([ISSUE]));
  // The id is matched as it is written: another case is another item.
  assert.equal(run("add", "GitHub-Issue-73", REASON_FLAG, "x").exitCode, EXIT_CODES.OK);
  assert.deepEqual(
    readQuarantine(path).map((entry) => entry.id),
    ["github-issue-73", "GitHub-Issue-73"],
  );
});

test("remove takes the item off the list, and fails for one that is not on it", (t) => {
  const { run, text } = setup(t, textOf([ISSUE, FIXME]));

  assert.deepEqual(run("remove", ISSUE.id), {
    exitCode: EXIT_CODES.OK,
    out: ["Removed github-issue-73 from the quarantine list."],
    err: [],
  });
  assert.equal(text(), textOf([FIXME]));
  assert.deepEqual(run("remove", ISSUE.id), {
    exitCode: EXIT_CODES.FAILURE,
    out: [],
    err: ["github-issue-73 is not quarantined; nothing was changed."],
  });
  assert.equal(text(), textOf([FIXME]));
  // The last entry leaves an empty list, not a missing file.
  assert.equal(run("remove", FIXME.id).exitCode, EXIT_CODES.OK);
  assert.equal(text(), "[]\n");
});

test("remove from a list that is not there fails and creates no file", (t) => {
  const { stateDir, run } = setup(t);

  assert.equal(run("remove", ISSUE.id).exitCode, EXIT_CODES.FAILURE);
  assert.equal(existsSync(stateDir), false);
});

test("list prints one line per entry, sorted by id, and writes nothing", (t) => {
  const written = JSON.stringify([FIXME, SMELL, ISSUE]);
  const { run, text } = setup(t, written);

  assert.deepEqual(run("list"), {
    exitCode: EXIT_CODES.OK,
    out: [
      "github-issue-73\tWaits for a decision",
      "sonar-AX1\tA false positive",
      "todo-1\tThe owner is on it",
    ],
    err: [],
  });
  // As it was, also unsorted: list only reads.
  assert.equal(text(), written);
});

test("list of an empty list, or of none, says so and exits with 0", (t) => {
  const none = setup(t);
  const empty = setup(t, "[]\n");

  for (const { run } of [none, empty]) {
    assert.deepEqual(run("list"), { exitCode: EXIT_CODES.OK, out: [NO_QUARANTINED], err: [] });
  }
  assert.equal(NO_QUARANTINED, "No quarantined items.");
  assert.equal(existsSync(none.stateDir), false);
});

test("a line that is not one of the three commands prints the usage, exits with 1 and changes nothing", (t) => {
  const before = textOf([ISSUE]);
  const { run, text } = setup(t, before);
  const lines: readonly (readonly string[])[] = [
    [],
    ["purge"],
    ["add"],
    ["add", FIXME.id],
    ["add", FIXME.id, REASON_FLAG],
    ["add", FIXME.id, REASON_FLAG, "  \n "],
    ["add", REASON_FLAG, "No id"],
    ["add", " ", REASON_FLAG, "A blank id"],
    ["add", FIXME.id, "todo-2", REASON_FLAG, "Two ids"],
    ["add", FIXME.id, REASON_FLAG, "One", REASON_FLAG, "Two"],
    ["add", FIXME.id, REASON_FLAG, "x", "--force"],
    ["remove"],
    ["remove", ISSUE.id, FIXME.id],
    ["remove", ISSUE.id, REASON_FLAG, "No reason is taken"],
    ["remove", "--all"],
    ["list", ISSUE.id],
    ["list", "--json"],
  ];

  for (const line of lines) {
    assert.deepEqual(
      run(...line),
      { exitCode: EXIT_CODES.FAILURE, out: [], err: [QUARANTINE_USAGE] },
      line.join(" "),
    );
  }
  assert.equal(text(), before);
  assert.match(QUARANTINE_USAGE, /^Usage: .* quarantine add <item-id> --reason <text>\n/);
  assert.match(QUARANTINE_USAGE, /\n {7}.* quarantine remove <item-id>\n {7}.* quarantine list$/);
});

test("every command fails on a list that cannot be read, and leaves the file as it is", (t) => {
  for (const broken of ["{ not json", '{"id":"todo-1"}', '[{"id":"todo-1"}]']) {
    const { path, run, text, stateDir } = setup(t, broken);
    const lines = [["add", FIXME.id, REASON_FLAG, FIXME.reason], ["remove", FIXME.id], ["list"]];

    for (const line of lines) {
      const result = run(...line);
      assert.equal(result.exitCode, EXIT_CODES.FAILURE, line.join(" "));
      assert.deepEqual(result.out, []);
      assert.equal(result.err.length, 1);
      assert.ok(result.err[0]?.startsWith(`The quarantine list ${path} cannot be read: `));
    }
    assert.equal(text(), broken);
    assert.deepEqual(readdirSync(stateDir), [QUARANTINE_FILE]);
  }
});

test("an error that is not the list's is not taken for one", (t) => {
  // A directory where the temporary file goes: the list is missing, and it cannot be written.
  const { path, text } = setup(t);
  mkdirSync(`${path}.tmp`, { recursive: true });
  const options = { path, out: () => {}, err: () => {} };

  assert.throws(
    () => runQuarantineCommand({ ...options, args: ["add", "todo-1", REASON_FLAG, "x"] }),
    (error) => error instanceof Error && !(error instanceof QuarantineError),
  );
  assert.equal(text(), undefined);
});

test("the quarantined items among others are named with their reasons, in the order given", () => {
  const reasons = quarantineReasons([ISSUE, FIXME]);

  assert.deepEqual(
    [...reasons],
    [
      [ISSUE.id, ISSUE.reason],
      [FIXME.id, FIXME.reason],
    ],
  );
  assert.deepEqual(quarantinedAmong([{ id: "todo-1" }, { id: "todo-2" }, ISSUE], reasons), [
    FIXME,
    ISSUE,
  ]);
  assert.deepEqual(quarantinedAmong([{ id: "todo-2" }], reasons), []);
  assert.deepEqual(quarantinedAmong([FIXME], new Map()), []);
});

/** The line of a scan that left these quarantined items out. */
function scanned(skipped: unknown, event: RunLogEntry["event"] = SKIPPED_EVENT): RunLogEntry {
  return {
    ts: "2026-12-22T20:00:00.000Z",
    run: "night-1",
    event,
    detail: { items: 3, pending: 1, ...(skipped === undefined ? {} : { skipped }) } as never,
  };
}

test("the items a run log names as skipped are listed once each, by id, with the last reason", () => {
  const entries = [
    scanned([FIXME, ISSUE]),
    // A scan without a quarantined item, and one of an older log.
    scanned(undefined),
    { ts: "2026-12-22T20:01:00.000Z", run: "night-1", event: SKIPPED_EVENT } as RunLogEntry,
    // The reason of a later scan stands, and what is no entry is left out.
    scanned([{ ...ISSUE, reason: "Still waits" }, { id: "todo-2" }, "todo-3", null]),
    scanned("todo-4"),
    // Another event does not name skipped items.
    scanned([SMELL], "heartbeat"),
  ];

  assert.deepEqual(skippedItems(entries), [{ id: ISSUE.id, reason: "Still waits" }, FIXME]);
  assert.deepEqual(skippedItems([]), []);
  assert.equal(SKIPPED_EVENT, "backlog.scanned");
});

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger } from "../src/ledger.ts";
import { fakeClock, tempDir } from "./helpers.ts";

function lineCount(path: string): number {
  return readFileSync(path, "utf8").trimEnd().split("\n").length;
}

test("records an outcome with a timestamp and finds it again", (t) => {
  const ledger = new Ledger({ path: join(tempDir(t), "ledger.jsonl"), now: fakeClock() });

  const entry = ledger.record({
    item: "sonar-1",
    outcome: "merged",
    source: "sonar",
    title: "Remove unused import",
    pr: "https://github.com/o/r/pull/7",
  });

  assert.deepEqual(entry, {
    ts: "2026-12-22T20:00:00.000Z",
    item: "sonar-1",
    outcome: "merged",
    source: "sonar",
    title: "Remove unused import",
    pr: "https://github.com/o/r/pull/7",
  });
  assert.equal(ledger.has("sonar-1"), true);
  assert.deepEqual(ledger.get("sonar-1"), entry);
  assert.equal(ledger.has("sonar-2"), false);
  assert.equal(ledger.get("sonar-2"), undefined);
});

test("an empty ledger has no entries and no file", (t) => {
  const ledger = new Ledger({ path: join(tempDir(t), "ledger.jsonl") });

  assert.deepEqual(ledger.entries(), []);
  assert.equal(ledger.has("anything"), false);
});

test("recording the same item twice keeps exactly one entry", (t) => {
  const ledger = new Ledger({ path: join(tempDir(t), "ledger.jsonl"), now: fakeClock() });

  const first = ledger.record({ item: "todo-1", outcome: "merged" });
  const second = ledger.record({ item: "todo-1", outcome: "failed", reason: "ran again" });

  assert.deepEqual(second, first);
  assert.deepEqual(ledger.entries(), [first]);
  assert.equal(lineCount(ledger.path), 1);
});

test("a restarted process sees earlier entries and does not record them again", (t) => {
  const path = join(tempDir(t), "ledger.jsonl");
  const now = fakeClock();
  const before = new Ledger({ path, now });
  before.record({ item: "todo-1", outcome: "merged" });
  before.record({ item: "todo-2", outcome: "needs-human", reason: "3 revise rounds" });

  const after = new Ledger({ path, now });
  after.record({ item: "todo-2", outcome: "merged" });
  after.record({ item: "todo-3", outcome: "failed", lastError: "boom" });

  assert.deepEqual(
    after.entries().map((entry) => [entry.item, entry.outcome]),
    [
      ["todo-1", "merged"],
      ["todo-2", "needs-human"],
      ["todo-3", "failed"],
    ],
  );
  assert.equal(lineCount(path), 3);
});

test("an entry cut short by a kill does not count as finished", (t) => {
  const path = join(tempDir(t), "ledger.jsonl");
  writeFileSync(
    path,
    '{"ts":"2026-12-22T20:00:00.000Z","item":"todo-1","outcome":"merged"}\n{"ts":"2026-12-22T20:01:00.000Z","item":"todo-2","outc',
  );
  const ledger = new Ledger({ path, now: fakeClock() });

  assert.equal(ledger.has("todo-1"), true);
  assert.equal(ledger.has("todo-2"), false);

  ledger.record({ item: "todo-2", outcome: "merged" });

  assert.deepEqual(
    new Ledger({ path }).entries().map((entry) => entry.item),
    ["todo-1", "todo-2"],
  );
});

test("ignores lines that are not ledger entries and keeps the first of a duplicate", (t) => {
  const path = join(tempDir(t), "ledger.jsonl");
  writeFileSync(
    path,
    [
      '{"ts":"t1","item":"a","outcome":"merged"}',
      '{"ts":"t2","item":"b","outcome":"unknown"}',
      '{"ts":"t3","outcome":"merged"}',
      '"text"',
      '{"ts":"t4","item":"a","outcome":"failed"}',
      "",
    ].join("\n"),
  );

  assert.deepEqual(new Ledger({ path }).entries(), [{ ts: "t1", item: "a", outcome: "merged" }]);
});

test("the changed files of a merged item are kept, and a line without them still loads", (t) => {
  const path = join(tempDir(t), "ledger.jsonl");
  writeFileSync(path, '{"ts":"t1","item":"old","outcome":"merged","title":"Old line"}\n');
  const changedFiles = ["src/list.ts", "test/list.test.ts"];

  new Ledger({ path, now: fakeClock() }).record({ item: "new", outcome: "merged", changedFiles });

  const [old, added] = new Ledger({ path }).entries();
  assert.deepEqual(old, { ts: "t1", item: "old", outcome: "merged", title: "Old line" });
  assert.deepEqual(added?.changedFiles, changedFiles);
  assert.equal(lineCount(path), 2);
});

test("refuses an entry without an item id", (t) => {
  const ledger = new Ledger({ path: join(tempDir(t), "ledger.jsonl") });

  assert.throws(() => ledger.record({ item: "", outcome: "merged" }), /needs an item id/);
  assert.deepEqual(ledger.entries(), []);
});

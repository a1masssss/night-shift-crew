import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isMissingFile, isRecord, JsonlFile, parseJsonLines } from "../src/jsonl.ts";
import { tempDir } from "./helpers.ts";

test("appends one JSON object per line and reads them back in order", (t) => {
  const file = new JsonlFile(join(tempDir(t), "log.jsonl"));
  file.append({ n: 1 });
  file.append({ n: 2, text: "two\nlines" });

  assert.deepEqual(file.read(), [{ n: 1 }, { n: 2, text: "two\nlines" }]);
  assert.equal(readFileSync(file.path, "utf8").split("\n").length, 3);
});

test("reads a file that does not exist as empty", (t) => {
  assert.deepEqual(new JsonlFile(join(tempDir(t), "missing.jsonl")).read(), []);
});

test("creates the parent directories on the first append", (t) => {
  const file = new JsonlFile(join(tempDir(t), "a", "b", "log.jsonl"));
  file.append({ ok: true });

  assert.deepEqual(file.read(), [{ ok: true }]);
});

test("leaves out a last line cut short by a kill", (t) => {
  const path = join(tempDir(t), "log.jsonl");
  writeFileSync(path, '{"n":1}\n{"n":2,"te');

  assert.deepEqual(new JsonlFile(path).read(), [{ n: 1 }]);
});

test("starts a new line after a torn one, so the next record stays readable", (t) => {
  const path = join(tempDir(t), "log.jsonl");
  writeFileSync(path, '{"n":1}\n{"n":2,"te');

  const file = new JsonlFile(path);
  file.append({ n: 3 });
  file.append({ n: 4 });

  assert.deepEqual(file.read(), [{ n: 1 }, { n: 3 }, { n: 4 }]);
  assert.equal(readFileSync(path, "utf8"), '{"n":1}\n{"n":2,"te\n{"n":3}\n{"n":4}\n');
});

test("appends to an existing complete file without a blank line", (t) => {
  const path = join(tempDir(t), "log.jsonl");
  writeFileSync(path, '{"n":1}\n');

  new JsonlFile(path).append({ n: 2 });

  assert.equal(readFileSync(path, "utf8"), '{"n":1}\n{"n":2}\n');
});

test("sees records another writer appended", (t) => {
  const file = new JsonlFile(join(tempDir(t), "log.jsonl"));
  file.append({ n: 1 });
  appendFileSync(file.path, '{"n":2}\n');

  assert.deepEqual(file.read(), [{ n: 1 }, { n: 2 }]);
});

test("does not hide an error other than a missing file", (t) => {
  const dir = tempDir(t);

  assert.throws(() => new JsonlFile(dir).read(), { code: "EISDIR" });
  assert.throws(() => new JsonlFile(dir).append({}), { code: "EISDIR" });
});

test("parseJsonLines skips blank and invalid lines", () => {
  assert.deepEqual(parseJsonLines('\n{"a":1}\n\nnot json\n[2]\n'), [{ a: 1 }, [2]]);
  assert.deepEqual(parseJsonLines(""), []);
});

test("isRecord accepts only plain objects", () => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord("x"), false);
});

test("isMissingFile recognises ENOENT only", () => {
  assert.equal(isMissingFile(Object.assign(new Error("gone"), { code: "ENOENT" })), true);
  assert.equal(isMissingFile(Object.assign(new Error("denied"), { code: "EACCES" })), false);
  assert.equal(isMissingFile("ENOENT"), false);
});

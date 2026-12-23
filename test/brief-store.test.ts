import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  BRIEF_EXCERPT_CHARS,
  briefExcerpt,
  briefFile,
  briefFileName,
  recordBrief,
  saveBrief,
} from "../src/brief-store.ts";
import { tempDir } from "./helpers.ts";

const BRIEF = "# Brief: todo-1\n\n## 1. Goal\n\nHandle the empty list — no crash.\n";

test("the first brief is brief.md and a revision is named after its round", () => {
  assert.equal(briefFileName(0), "brief.md");
  assert.equal(briefFileName(1), "brief-round-1.md");
  assert.equal(briefFileName(3), "brief-round-3.md");
});

test("a brief is a file of the item's evidence", () => {
  assert.equal(
    briefFile(join("state", "tirion"), "todo-1", 0),
    join("state", "tirion", "todo-1", "brief.md"),
  );
  // The id is encoded as the evidence directory of the Tirion runs is: it cannot leave the root.
  assert.equal(briefFile("tirion", "../etc", 2), join("tirion", "..%2Fetc", "brief-round-2.md"));
});

test("the excerpt of a brief is its first 500 characters", () => {
  assert.equal(BRIEF_EXCERPT_CHARS, 500);
  assert.equal(briefExcerpt(""), "");
  assert.equal(briefExcerpt(BRIEF), BRIEF);
  assert.equal(briefExcerpt("a".repeat(500)), "a".repeat(500));
  assert.equal(briefExcerpt(`${"a".repeat(500)}b`), "a".repeat(500));
  assert.equal(briefExcerpt(`${"é".repeat(499)}xyz`), `${"é".repeat(499)}x`);
});

test("saving a brief writes the text as it is and returns its file", (t) => {
  const evidenceDir = join(tempDir(t), ".nightshift", "tirion");

  const file = saveBrief(evidenceDir, { item: "todo-1", round: 0, text: BRIEF });

  assert.equal(file, join(evidenceDir, "todo-1", "brief.md"));
  assert.equal(readFileSync(file, "utf8"), BRIEF);
});

test("the brief of a revise round goes beside the first one", (t) => {
  const evidenceDir = tempDir(t);

  saveBrief(evidenceDir, { item: "todo-1", round: 0, text: BRIEF });
  saveBrief(evidenceDir, { item: "todo-1", round: 2, text: "Revised." });

  const dir = join(evidenceDir, "todo-1");
  assert.deepEqual(readdirSync(dir).sort(), ["brief-round-2.md", "brief.md"]);
  assert.equal(readFileSync(join(dir, "brief.md"), "utf8"), BRIEF);
  assert.equal(readFileSync(join(dir, "brief-round-2.md"), "utf8"), "Revised.");
});

test("saving a brief again replaces its file and leaves nothing else behind", (t) => {
  const evidenceDir = tempDir(t);
  const brief = { item: "todo-1", round: 0, text: BRIEF };

  const first = saveBrief(evidenceDir, brief);
  assert.equal(saveBrief(evidenceDir, brief), first);
  assert.equal(readFileSync(first, "utf8"), BRIEF);

  saveBrief(evidenceDir, { ...brief, text: "Another answer." });
  assert.equal(readFileSync(first, "utf8"), "Another answer.");
  assert.deepEqual(readdirSync(join(evidenceDir, "todo-1")), ["brief.md"]);
});

test("recording a brief keeps the file and returns the excerpt for the run log", (t) => {
  const evidenceDir = tempDir(t);
  const text = `${"x".repeat(600)}\nend`;

  const detail = recordBrief(evidenceDir, { item: "todo-1", round: 0, text });

  assert.deepEqual(detail, { brief: "x".repeat(500) });
  assert.equal(readFileSync(join(evidenceDir, "todo-1", "brief.md"), "utf8"), text);
});

test("without an evidence directory the excerpt is all a brief leaves", () => {
  assert.deepEqual(recordBrief(undefined, { item: "todo-1", round: 0, text: BRIEF }), {
    brief: BRIEF,
  });
});

test("a brief that cannot be written is reported, not thrown", (t) => {
  const root = tempDir(t);
  // A file where the evidence directory should be: nothing can be created under it.
  writeFileSync(join(root, "tirion"), "");

  const detail = recordBrief(join(root, "tirion"), { item: "todo-1", round: 0, text: BRIEF });

  assert.equal(detail.brief, BRIEF);
  assert.match(String(detail.briefError), /ENOTDIR|EEXIST/);
  assert.equal(existsSync(join(root, "tirion", "todo-1")), false);
});

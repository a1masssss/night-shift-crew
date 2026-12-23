import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { capFindings, findingsFile, findingsForPrompt, saveFindings } from "../src/findings-cap.ts";
import { tempDir } from "./helpers.ts";

const PATH = ".nightshift/tirion/todo-1/round-1-findings.txt";

test("a text shorter than the limit is returned as it is", () => {
  assert.equal(capFindings("three failures", 20, PATH), "three failures");
  assert.equal(capFindings("", 20, PATH), "");
});

test("a text exactly at the limit is returned as it is", () => {
  assert.equal(capFindings("0123456789", 10, PATH), "0123456789");
});

test("a text one character over the limit loses that character to the marker", () => {
  assert.equal(
    capFindings("0123456789X", 10, PATH),
    `01234\n[... 1 characters cut; full text: ${PATH} ...]\n6789X`,
  );
});

test("an odd limit gives the head the larger half", () => {
  const text = `${"h".repeat(4)}${"m".repeat(100)}${"t".repeat(3)}`;

  const [head, marker, tail, ...rest] = capFindings(text, 7, PATH).split("\n");

  assert.equal(head, "hhhh");
  assert.equal(marker, `[... 100 characters cut; full text: ${PATH} ...]`);
  assert.equal(tail, "ttt");
  assert.deepEqual(rest, []);
});

test("a limit of one keeps the first character and no tail", () => {
  assert.equal(capFindings("abc", 1, "f.txt"), "a\n[... 2 characters cut; full text: f.txt ...]\n");
});

test("the marker names the file it is given", () => {
  assert.match(
    capFindings("x".repeat(50), 10, "elsewhere/full.txt"),
    /full text: elsewhere\/full\.txt \.\.\.\]/,
  );
});

test("the full findings of a round are a file of the item's evidence, one per round", () => {
  assert.equal(
    findingsFile(join("state", "tirion"), "todo-1", 2),
    join("state", "tirion", "todo-1", "round-2-findings.txt"),
  );
  // The id is encoded as the evidence directory of the Tirion runs is: it cannot leave the root.
  assert.equal(
    findingsFile("tirion", "../etc", 1),
    join("tirion", "..%2Fetc", "round-1-findings.txt"),
  );
});

test("saving the findings writes the whole text and returns its file", (t) => {
  const root = tempDir(t);
  const cap = { maxChars: 4, evidenceDir: join(root, ".nightshift", "tirion"), root };
  const text = "line one\nline two\n";

  const file = saveFindings(cap, { item: "todo-1", round: 3, text });

  assert.equal(file, join(root, ".nightshift", "tirion", "todo-1", "round-3-findings.txt"));
  assert.equal(readFileSync(file, "utf8"), text);
});

test("findings that fit the cap go to the prompt whole and leave no file", (t) => {
  const root = tempDir(t);
  const cap = { maxChars: 10, evidenceDir: join(root, ".nightshift", "tirion"), root };

  assert.equal(
    findingsForPrompt(cap, { item: "todo-1", round: 1, text: "0123456789" }),
    "0123456789",
  );
  assert.equal(existsSync(join(root, ".nightshift")), false);
});

test("findings over the cap are cut for the prompt and kept whole in the file it names", (t) => {
  const root = tempDir(t);
  const cap = { maxChars: 10, evidenceDir: join(root, ".nightshift", "tirion"), root };
  const text = `HEAD-${"middle ".repeat(40)}-TAIL`;

  const capped = findingsForPrompt(cap, { item: "todo-1", round: 1, text });

  // The path in the prompt is relative to the directory that holds `.nightshift`.
  assert.equal(
    capped,
    `HEAD-\n[... ${text.length - 10} characters cut; full text: ${PATH} ...]\n-TAIL`,
  );
  assert.equal(readFileSync(join(root, PATH), "utf8"), text);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { oneLine, place, TITLE_CHARS } from "../../src/scout/source.ts";

test("a title is one line of limited length", () => {
  assert.equal(oneLine("  Handle\n the\t empty   list "), "Handle the empty list");
  assert.equal(oneLine("abcdef", 4), "abc…");
  assert.equal(oneLine("abcd", 4), "abcd");
  assert.equal(oneLine("x".repeat(500)).length, TITLE_CHARS);
});

test("a place is the file and its line when there is one", () => {
  assert.equal(place("src/list.ts", 12), "src/list.ts:12");
  assert.equal(place("src/list.ts"), "src/list.ts");
});

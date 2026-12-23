import assert from "node:assert/strict";
import { test } from "node:test";
import type { LedgerEntry } from "../src/ledger.ts";
import {
  formatSimilarItems,
  SIMILAR_ITEMS_LIMIT,
  similarItems,
  similarItemsSection,
  titleWords,
} from "../src/similar-items.ts";

const ITEM = { id: "todo-9", title: "Handle the empty list of users" };

/** A merged ledger entry of the minute `minute`, with one changed file unless told otherwise. */
function merged(item: string, title: string, minute: number, more: Partial<LedgerEntry> = {}) {
  const entry: LedgerEntry = {
    ts: `2026-12-22T20:${String(minute).padStart(2, "0")}:00.000Z`,
    item,
    outcome: "merged",
    title,
    changedFiles: [`src/${item}.ts`],
    ...more,
  };
  return entry;
}

function ids(entries: readonly LedgerEntry[]): string[] {
  return entries.map((entry) => entry.item);
}

test("the words of a title are lower case, four characters or more, each one once", () => {
  assert.deepEqual(titleWords("Handle the EMPTY list: list_of users, v2 (#51)"), [
    "handle",
    "empty",
    "list",
    "users",
  ]);
  assert.deepEqual(titleWords("Fix it now"), []);
  assert.deepEqual(titleWords(""), []);
});

test("only merged items whose title shares a word are similar", () => {
  const entries = [
    merged("a", "Handle the missing user", 1),
    merged("b", "Bump zod to 4.1", 2),
    merged("c", "Handle the empty list", 3, { outcome: "failed" }),
    merged("d", "Handle the empty list", 4, { outcome: "needs-human" }),
    // `the` and `of` are shared and too short to count.
    merged("e", "The end of it", 5),
  ];

  assert.deepEqual(ids(similarItems(ITEM, entries)), ["a"]);
});

test("the entry of the item itself and an entry without changed files are left out", () => {
  const { changedFiles: _none, ...old } = merged("old", "Handle the empty list", 1);
  const entries = [
    old,
    merged("none", "Handle the empty list", 2, { changedFiles: [] }),
    merged("todo-9", "Handle the empty list of users", 3),
    { ts: "2026-12-22T20:04:00.000Z", item: "untitled", outcome: "merged" as const },
    merged("kept", "List the users", 5),
  ];

  assert.deepEqual(ids(similarItems(ITEM, entries)), ["kept"]);
});

test("at most three are kept: the most shared words first, then the one merged last", () => {
  const entries = [
    merged("one-old", "Handle it", 1),
    merged("three", "Handle the empty list", 2),
    merged("two-old", "Empty the list", 3),
    merged("two-new", "List of users", 4),
    merged("one-new", "Users", 5),
  ];

  assert.equal(SIMILAR_ITEMS_LIMIT, 3);
  assert.deepEqual(ids(similarItems(ITEM, entries)), ["three", "two-new", "two-old"]);
  assert.deepEqual(ids(similarItems(ITEM, entries.slice(0, 2))), ["three", "one-old"]);
  assert.deepEqual(similarItems(ITEM, []), []);
});

test("of two entries with as many shared words and one timestamp the later line leads", () => {
  const entries = [merged("first", "Handle it", 1), merged("second", "Users", 1)];

  assert.deepEqual(ids(similarItems(ITEM, entries)), ["second", "first"]);
});

test("a word said twice in a title is shared once", () => {
  const entries = [
    merged("twice", "List the list of lists: list", 1),
    merged("two", "Empty list", 2, { ts: "2026-12-21T20:00:00.000Z" }),
  ];

  assert.deepEqual(ids(similarItems(ITEM, entries)), ["two", "twice"]);
});

test("the section names each title on one line and every file under it", () => {
  const files = Array.from({ length: 40 }, (_, index) => `src/file-${index}.ts`);
  const section = formatSimilarItems([
    merged("a", "  Handle the\nempty   list ", 1, { changedFiles: ["src/list.ts", "README.md"] }),
    merged("b", "Rename the users", 2, { changedFiles: files }),
  ]);

  assert.deepEqual(section.split("\n"), [
    "Similar items merged earlier, with the files each one changed:",
    "- Handle the empty list",
    "  - src/list.ts",
    "  - README.md",
    "- Rename the users",
    ...files.map((file) => `  - ${file}`),
  ]);
});

test("an entry without a title is named by its item, and one without files has none", () => {
  const bare: LedgerEntry = { ts: "2026-12-22T20:00:00.000Z", item: "todo-1", outcome: "merged" };

  assert.equal(
    formatSimilarItems([bare]),
    "Similar items merged earlier, with the files each one changed:\n- todo-1",
  );
});

test("nothing selected is an empty section", () => {
  assert.equal(formatSimilarItems([]), "");
  assert.equal(similarItemsSection(ITEM, [merged("b", "Bump zod to 4.1", 1)]), "");
});

test("the section of an item is that of the entries selected for it", () => {
  const entries = [merged("a", "Handle the missing user", 1), merged("b", "Bump zod", 2)];

  assert.equal(
    similarItemsSection(ITEM, entries),
    "Similar items merged earlier, with the files each one changed:\n- Handle the missing user\n  - src/a.ts",
  );
});

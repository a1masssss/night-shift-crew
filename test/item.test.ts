import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BacklogItem,
  isBacklogItem,
  itemBranch,
  itemFromJson,
  itemSlug,
  itemToJson,
} from "../src/item.ts";

const ITEM: BacklogItem = {
  id: "todo-1",
  source: "todo",
  title: "Handle the empty list",
  detail: "src/list.ts:12 TODO handle the empty list",
  priority: 2,
};

test("an id that is already a safe name is used as it is", () => {
  assert.equal(itemSlug("todo-1"), "todo-1");
  assert.equal(itemSlug("dep_lodash-4"), "dep_lodash-4");
  assert.equal(itemBranch("todo-1"), "night/todo-1");
});

test("any other id becomes its words and a hash of the whole id", () => {
  const slug = itemSlug("sonar:AX1/src/a.ts#L12 Remove this");

  assert.match(slug, /^sonar-ax1-src-a-ts-l12-remove-this-[0-9a-f]{8}$/);
  assert.equal(itemSlug("sonar:AX1/src/a.ts#L12 Remove this"), slug);
  assert.notEqual(itemSlug("TODO-1"), itemSlug("todo-1"));
  assert.notEqual(itemSlug("a/b"), itemSlug("a:b"));
  assert.match(itemSlug("///"), /^[0-9a-f]{8}$/);
  assert.match(itemBranch("github-issues:12"), /^night\/github-issues-12-[0-9a-f]{8}$/);
});

test("a long id gives a slug of bounded length", () => {
  const slug = itemSlug(`coverage:${"very/long/path/".repeat(20)}file.ts`);

  assert.ok(slug.length <= 48 + 9, slug);
  assert.match(slug, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.match(itemSlug("x".repeat(65)), /^x{48}-[0-9a-f]{8}$/);
});

test("an item needs an id", () => {
  assert.throws(() => itemSlug(""), /needs an id/);
});

test("an item round-trips through the workflow input", () => {
  assert.deepEqual(itemFromJson(itemToJson(ITEM)), ITEM);
  assert.deepEqual(itemFromJson({ ...ITEM, extra: true }), ITEM);
});

test("refuses a value that is not an item", () => {
  assert.equal(isBacklogItem(ITEM), true);
  assert.equal(isBacklogItem({ ...ITEM, id: "" }), false);
  assert.equal(isBacklogItem({ ...ITEM, priority: "high" }), false);
  assert.equal(isBacklogItem(null), false);
  assert.throws(() => itemFromJson("todo-1"), /not a backlog item/);
});

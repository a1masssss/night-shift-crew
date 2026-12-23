import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  CrewMemory,
  FLAKY_TAG,
  flakyLesson,
  type Lesson,
  lessonOf,
  MEMORY_FILE,
} from "../src/memory.ts";
import type { Learned } from "../src/steps.ts";
import { ITEM } from "./fakes.ts";
import { tempDir } from "./helpers.ts";

const FIXED: Learned = {
  item: ITEM,
  outcome: "merged",
  rounds: 2,
  cause: "gate",
  feedback: "new_coverage is 61.5 (fails when LT 80)",
  summary: "Added tests for the empty list.",
};

const LESSON: Lesson = {
  key: "todo-1:fixed",
  content: "Coverage on new code in src/list.ts must reach 80 percent.",
  tags: ["lesson", "fixed"],
  importance: 0.6,
};

test("an item merged after a revision teaches what failed and how it was fixed", () => {
  assert.deepEqual(lessonOf(FIXED), {
    key: "todo-1:fixed",
    content: [
      'The todo item "Handle the empty list" was merged after 2 revise rounds: the quality gate did not pass at first.',
      "What was reported:\nnew_coverage is 61.5 (fails when LT 80)",
      "How it was fixed:\nAdded tests for the empty list.",
    ].join("\n"),
    tags: ["lesson", "fixed", "gate", "todo"],
    importance: 0.6,
  });
});

test("an item left for a human teaches what failed last, and matters more", () => {
  const lesson = lessonOf({
    ...FIXED,
    outcome: "needs-human",
    rounds: 1,
    cause: "check",
    feedback: `${"x".repeat(900)}`,
  });

  assert.equal(lesson?.key, "todo-1:unresolved");
  assert.match(
    String(lesson?.content),
    /^The todo item "Handle the empty list" was left for a human after 1 revise round: npm run check failed\.\nWhat was reported last:\nx{800}…$/,
  );
  assert.deepEqual(lesson?.tags, ["lesson", "unresolved", "check", "todo"]);
  assert.equal(lesson?.importance, 0.8);
});

test("a gate that gave no verdict in time is kept as a flaky check", () => {
  const lesson = lessonOf({
    ...FIXED,
    feedback: "No verdict after 30 minutes: still waiting for GitHub checks (scan).",
    summary: "",
  });

  assert.ok(lesson?.tags.includes(FLAKY_TAG));
  assert.doesNotMatch(String(lesson?.content), /How it was fixed/);
});

test("a flaky check teaches its name, where it ran and the commit, once for each check and commit", async (t) => {
  const flaky = { check: "lint", source: "github", sha: "abc1234def5678" } as const;

  const lesson = flakyLesson(flaky, ITEM);

  assert.deepEqual(lesson, {
    key: "flaky:github:lint:abc1234def5678",
    content: [
      'The GitHub check "lint" is flaky: it failed and then passed on commit abc1234 with nothing changed in between.',
      'Seen on the todo item "Handle the empty list". A failure of this check alone does not show that a change is wrong.',
    ].join("\n"),
    tags: ["lesson", FLAKY_TAG, "github"],
    importance: 0.7,
  });
  // The same check on the same commit is one lesson, whichever item it was seen on.
  const memory = new CrewMemory({ dir: tempDir(t), agentId: "planner" });
  assert.equal(await memory.remember(lesson), true);
  assert.equal(await memory.remember(flakyLesson(flaky, { ...ITEM, id: "todo-2" })), false);
  assert.equal(await memory.remember(flakyLesson({ ...flaky, source: "local" }, ITEM)), true);
  assert.equal((await memory.lessons()).length, 2);
});

test("an item that needed no revision, or failed outright, teaches nothing", () => {
  assert.equal(lessonOf({ ...FIXED, rounds: 0 }), undefined);
  assert.equal(lessonOf({ ...FIXED, outcome: "failed" }), undefined);
});

test("a lesson is kept once, on disk, for the agent that recalls it", async (t) => {
  const dir = join(tempDir(t), "memory");
  const memory = new CrewMemory({ dir, agentId: "planner" });

  assert.equal(await memory.remember(LESSON), true);
  // The step that keeps it runs again after a crash.
  assert.equal(await memory.remember(LESSON), false);
  await memory.learn(FIXED);
  await memory.learn({ ...FIXED, item: { ...ITEM, id: "todo-2" } });
  await memory.learn({ ...FIXED, rounds: 0, item: { ...ITEM, id: "todo-3" } });

  assert.ok(existsSync(join(dir, MEMORY_FILE)));
  // A later night opens the same directory.
  const later = new CrewMemory({ dir, agentId: "planner" });
  const kept = await later.lessons();
  assert.deepEqual(
    kept.map((record) => record.metadata?.key),
    ["todo-1:fixed", "todo-2:fixed"],
  );
  assert.equal(kept[0]?.content, LESSON.content);
  assert.equal(kept[0]?.scope, "agent");
  assert.equal(kept[0]?.agentId, "planner");
  assert.deepEqual(await new CrewMemory({ dir, agentId: "reporter" }).lessons(), []);
});

test("forgetting a lesson by its id removes that lesson alone", async (t) => {
  const dir = tempDir(t);
  const memory = new CrewMemory({ dir, agentId: "planner" });
  const other = new CrewMemory({ dir, agentId: "reporter" });
  await memory.remember(LESSON);
  await memory.remember({ ...LESSON, key: "todo-2:fixed" });
  await other.remember(LESSON);
  const [first, second] = await memory.lessons();
  const [foreign] = await other.lessons();

  assert.equal(await memory.forget(String(first?.id)), true);
  // Gone already, never there, or the lesson of another agent.
  assert.equal(await memory.forget(String(first?.id)), false);
  assert.equal(await memory.forget("mem_unknown"), false);
  assert.equal(await memory.forget(String(foreign?.id)), false);

  const later = new CrewMemory({ dir, agentId: "planner" });
  assert.deepEqual(await later.lessons(), [second]);
  assert.deepEqual(await other.lessons(), [foreign]);
  // The key of a forgotten lesson is free again.
  assert.equal(await later.remember(LESSON), true);
});

test("a search of the store ranks the lesson that shares most words with a work item first", async (t) => {
  const memory = new CrewMemory({ dir: tempDir(t), agentId: "planner" });
  await memory.remember(LESSON);
  await memory.remember({
    ...LESSON,
    key: "dep-1:fixed",
    content: "Run the formatter after a bump.",
  });

  const found = await memory.store.search({
    text: "Handle the empty list in src/list.ts",
    scopes: ["agent"],
    agentId: "planner",
  });

  assert.equal(found[0]?.record.metadata?.key, "todo-1:fixed");
  assert.equal(found[0]?.record.content, LESSON.content);
});

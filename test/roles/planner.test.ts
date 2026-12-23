import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PLANNER_AGENT_ID,
  PLANNER_INPUT_TEMPLATE,
  PLANNER_INSTRUCTIONS,
  PLANNER_MEMORY,
  PLANNER_RECALL_LIMIT,
  plannerAgent,
  plannerInput,
} from "../../src/roles/planner.ts";

test("the planner is an agent with the configured model and no tools", () => {
  const planner = plannerAgent("anthropic:claude-sonnet-5-5");

  assert.equal(planner.spec.id, PLANNER_AGENT_ID);
  assert.equal(planner.spec.name, "Planner");
  assert.equal(planner.spec.model, "anthropic:claude-sonnet-5-5");
  assert.equal(planner.spec.instructions, PLANNER_INSTRUCTIONS);
  assert.deepEqual(planner.tools, []);
});

test("the instructions ask for a brief with acceptance criteria", () => {
  assert.match(PLANNER_INSTRUCTIONS, /Acceptance criteria/);
  assert.match(PLANNER_INSTRUCTIONS, /npm run check/);
  assert.match(PLANNER_INSTRUCTIONS, /Nobody can answer questions/);
});

test("the planner recalls the lessons kept for it, and only reads the memory", () => {
  const { memory } = plannerAgent("fake").spec;

  assert.deepEqual(memory, PLANNER_MEMORY);
  assert.equal(memory?.enabled, true);
  assert.deepEqual(memory?.scopes, ["agent"]);
  assert.equal(memory?.topK, PLANNER_RECALL_LIMIT);
  // Nothing is written back, and nothing in the recall calls the model.
  assert.equal(memory?.writeUserMessages, false);
  assert.equal(memory?.writeAssistantMessages, false);
  assert.equal(memory?.proceduralLearning, false);
  assert.equal(memory?.retrieval?.answerTimeSelection, false);
  assert.match(PLANNER_INSTRUCTIONS, /lessons of earlier nights/);
});

test("the input template reads every field of the item", () => {
  for (const field of ["id", "source", "priority", "title", "detail"]) {
    assert.ok(PLANNER_INPUT_TEMPLATE.includes(`{{input.${field}}}`), field);
  }
});

test("the section on similar items follows the detail, after an empty line", () => {
  const item = { id: "todo-1", detail: "Do it." };

  assert.ok(PLANNER_INPUT_TEMPLATE.endsWith("{{input.detail}}{{input.similar}}"));
  assert.deepEqual(plannerInput(item, "Similar items:\n- One"), {
    ...item,
    similar: "\n\nSimilar items:\n- One",
  });
  // Nothing is appended for an empty section, not even the empty line.
  assert.deepEqual(plannerInput(item, ""), { ...item, similar: "" });
});

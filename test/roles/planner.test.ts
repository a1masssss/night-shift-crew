import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PLANNER_AGENT_ID,
  PLANNER_INPUT_TEMPLATE,
  PLANNER_INSTRUCTIONS,
  plannerAgent,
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

test("the input template reads every field of the item", () => {
  for (const field of ["id", "source", "priority", "title", "detail"]) {
    assert.ok(PLANNER_INPUT_TEMPLATE.includes(`{{input.${field}}}`), field);
  }
});

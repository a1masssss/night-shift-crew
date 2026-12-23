import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import {
  CONVENTIONS_INSTRUCTIONS,
  createReviewer,
  GATEKEEPER_AGENT_ID,
  GATEKEEPER_INSTRUCTIONS,
  gatekeeperAgent,
  type ReviewRequest,
  reviewInput,
} from "../../src/roles/gatekeeper.ts";
import { ITEM } from "../fakes.ts";

const REQUEST: ReviewRequest = {
  item: ITEM,
  pr: 7,
  summary: "SonarQube quality gate failed",
  findings: "- src/list.ts:12 [MINOR typescript:S1481] Remove this unused variable.",
};

/** A model that answers every request with `content` and keeps what it was asked. */
function fakeModel(content: ModelResponse["content"]) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fake",
    supports: ["text"],
    generate: async (request) => {
      requests.push(request);
      return { content };
    },
  };
  return { provider, requests };
}

test("the gatekeeper is an agent with the configured model and no tools", () => {
  const gatekeeper = gatekeeperAgent("anthropic:claude-sonnet-5-5");

  assert.equal(gatekeeper.spec.id, GATEKEEPER_AGENT_ID);
  assert.equal(gatekeeper.spec.name, "Gatekeeper");
  assert.equal(gatekeeper.spec.model, "anthropic:claude-sonnet-5-5");
  assert.equal(gatekeeper.spec.instructions, GATEKEEPER_INSTRUCTIONS);
  assert.deepEqual(gatekeeper.tools, []);
});

test("the same agent goes by other instructions when it names the conventions of a merge", () => {
  const gatekeeper = gatekeeperAgent("fake", CONVENTIONS_INSTRUCTIONS);

  assert.equal(gatekeeper.spec.id, GATEKEEPER_AGENT_ID);
  assert.equal(gatekeeper.spec.instructions, CONVENTIONS_INSTRUCTIONS);
  assert.deepEqual(gatekeeper.tools, []);
  assert.match(CONVENTIONS_INSTRUCTIONS, /Do not invent a convention/);
  assert.match(CONVENTIONS_INSTRUCTIONS, /Answer with the JSON array you are asked for only/);
});

test("the instructions keep the note to the findings and the gate untouched", () => {
  assert.match(GATEKEEPER_INSTRUCTIONS, /Use only what the findings say/);
  assert.match(
    GATEKEEPER_INSTRUCTIONS,
    /Never suggest marking an issue as accepted or false positive/,
  );
  assert.match(GATEKEEPER_INSTRUCTIONS, /Nobody can answer questions/);
});

test("the agent is told the pull request, the gate result and the findings", () => {
  assert.equal(
    reviewInput(REQUEST),
    [
      "Pull request #7 for work item todo-1: Handle the empty list",
      "Gate result: SonarQube quality gate failed",
      "",
      "Findings:",
      "- src/list.ts:12 [MINOR typescript:S1481] Remove this unused variable.",
    ].join("\n"),
  );
});

test("the reviewer runs the agent once and returns its note", async () => {
  const { provider, requests } = fakeModel("  1. src/list.ts:12: remove `unused`.\n");
  const review = createReviewer({ agent: gatekeeperAgent("fake"), providers: [provider] });

  assert.equal(await review(REQUEST), "1. src/list.ts:12: remove `unused`.");
  assert.equal(requests.length, 1);
  assert.deepEqual(
    requests[0]?.messages.map((message) => [message.role, message.content]),
    [
      ["system", GATEKEEPER_INSTRUCTIONS],
      ["user", reviewInput(REQUEST)],
    ],
  );
});

test("a note in content parts is read as its text", async () => {
  const { provider } = fakeModel([
    { type: "text", text: "Fix " },
    { type: "event", name: "noise", payload: {} },
    { type: "text", text: "the list." },
  ]);
  const review = createReviewer({ agent: gatekeeperAgent("fake"), providers: [provider] });

  assert.equal(await review(REQUEST), "Fix the list.");
});

test("a reviewer does not run the agent once its signal has fired", async () => {
  const { provider, requests } = fakeModel("late");
  const review = createReviewer({
    agent: gatekeeperAgent("fake"),
    providers: [provider],
    signal: () => AbortSignal.abort(),
  });

  await assert.rejects(review(REQUEST));
  assert.equal(requests.length, 0);
});

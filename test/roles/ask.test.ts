import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, type ModelProvider, type ModelRequest } from "@future-agi/omega-core";
import { askAgent, contentText } from "../../src/roles/ask.ts";

const AGENT = agent({ id: "asked", name: "Asked", instructions: "Answer.", model: "fake" });

function fakeModel(content: string) {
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

test("an agent is run once on the input and its answer is trimmed", async () => {
  const { provider, requests } = fakeModel("\n  The answer. \n");

  const answer = await askAgent({ agent: AGENT, providers: [provider] }, "The question");

  assert.equal(answer, "The answer.");
  assert.deepEqual(
    requests.map((request) => request.messages.map((message) => message.content)),
    [["Answer.", "The question"]],
  );
});

test("an agent is not run once its signal has fired", async () => {
  const { provider, requests } = fakeModel("late");
  const options = { agent: AGENT, providers: [provider], signal: () => AbortSignal.abort() };

  await assert.rejects(askAgent(options, "The question"));
  assert.equal(requests.length, 0);
});

test("the text of an answer leaves out the parts that are not text", () => {
  assert.equal(contentText("plain"), "plain");
  assert.equal(
    contentText([
      { type: "text", text: "Fix " },
      { type: "event", name: "noise", payload: {} },
      { type: "text", text: "the list." },
    ]),
    "Fix the list.",
  );
});

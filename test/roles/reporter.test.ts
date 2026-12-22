import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";
import { collectFacts, type ReportFacts } from "../../src/report.ts";
import {
  createNarrator,
  NEXT_HEADING,
  narrativeInput,
  parseNarrative,
  REPORTER_AGENT_ID,
  REPORTER_INSTRUCTIONS,
  reporterAgent,
  SUMMARY_HEADING,
} from "../../src/roles/reporter.ts";
import { ITEM } from "../fakes.ts";

const FACTS: ReportFacts = collectFacts({
  run: {
    runId: "night-1",
    startedAt: "2026-12-22T20:00:00.000Z",
    endAt: new Date(2026, 11, 23, 7, 0).toISOString(),
    restarts: 0,
  },
  entries: [],
  ledger: [
    {
      ts: "2026-12-22T21:00:00.000Z",
      item: "sonar-1",
      outcome: "merged",
      title: "Remove the unused variable",
    },
  ],
  pending: [ITEM],
  now: new Date("2026-12-23T06:00:00.000Z"),
});

const ANSWER = [
  "Here is the report.",
  "## Summary",
  "One item was merged.",
  "",
  "The gate stayed green.",
  "## What the crew would do next",
  "- Start with `todo-1`.",
  "### A sub-heading stays in its part",
  "## Thanks",
  "Not a part of the report.",
].join("\n");

test("the reporter is an agent with the configured model and no tools", () => {
  const reporter = reporterAgent("anthropic:claude-sonnet-5-5");

  assert.equal(reporter.spec.id, REPORTER_AGENT_ID);
  assert.equal(reporter.spec.name, "Reporter");
  assert.equal(reporter.spec.model, "anthropic:claude-sonnet-5-5");
  assert.equal(reporter.spec.instructions, REPORTER_INSTRUCTIONS);
  assert.deepEqual(reporter.tools, []);
});

test("the instructions keep the reporter to the facts and name its two headings", () => {
  assert.match(REPORTER_INSTRUCTIONS, /Use only what you are given/);
  assert.match(REPORTER_INSTRUCTIONS, /Nobody can answer questions/);
  assert.ok(REPORTER_INSTRUCTIONS.includes(`\n${SUMMARY_HEADING}\n`));
  assert.ok(REPORTER_INSTRUCTIONS.includes(`\n${NEXT_HEADING}\n`));
});

test("the reporter is given the facts of the report and the waiting backlog", () => {
  const input = narrativeInput(FACTS);

  assert.match(
    input,
    /^Night shift report 2026-12-23, run night-1\.\n\n## Headline\n\n- Merged: 1\n/,
  );
  assert.match(input, /### Remove the unused variable/);
  assert.match(
    input,
    /## Waiting in the backlog \(1 of 1 shown\)\n\n- `todo-1` \(todo, priority 2\): Handle the empty list$/,
  );
  assert.match(
    narrativeInput({ ...FACTS, pending: [], pendingTotal: 0 }),
    /\(0 of 0 shown\)\n\nNothing waits in the backlog\.$/,
  );
});

test("the two parts are read from under their headings", () => {
  assert.deepEqual(parseNarrative(ANSWER), {
    summary: "One item was merged.\n\nThe gate stayed green.",
    next: "- Start with `todo-1`.\n### A sub-heading stays in its part",
  });
  assert.deepEqual(parseNarrative("## Next\nSleep."), { summary: "", next: "Sleep." });
  assert.deepEqual(parseNarrative("No headings at all."), { summary: "", next: "" });
});

test("the narrator runs the agent once on the facts and returns its two parts", async () => {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fake",
    supports: ["text"],
    generate: async (request) => {
      requests.push(request);
      return { content: ANSWER };
    },
  };
  const narrate = createNarrator({ agent: reporterAgent("fake"), providers: [provider] });

  assert.deepEqual(await narrate(FACTS), parseNarrative(ANSWER));
  assert.deepEqual(
    requests.map((request) => request.messages.map((message) => message.content)),
    [[REPORTER_INSTRUCTIONS, narrativeInput(FACTS)]],
  );
});

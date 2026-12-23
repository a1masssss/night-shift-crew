import { agent, type JsonObject, type MemoryPolicy, type OmegaAgent } from "@future-agi/omega-core";

export const PLANNER_AGENT_ID = "planner";

export const PLANNER_INSTRUCTIONS = `You are the Planner of an unattended overnight engineering crew.
You are given one work item from a repository's routine backlog. Write the task brief the Coder will implement.

The brief has these parts, in this order:
1. Goal: one or two sentences on what must be true when the work is done.
2. Scope: the files or areas to change, and what to leave alone.
3. Acceptance criteria: a short checklist, each line something a reviewer can verify.
4. Tests: the tests to add or update.

Rules:
- Keep the change as small as the item allows. One logical change.
- The work must pass \`npm run check\` and the SonarQube quality gate: small functions, no duplication, new code covered by tests.
- Nobody can answer questions. Where the item is unclear, choose the most conservative reading and say so in the brief.
- Your memory context, when there is one, holds lessons of earlier nights: what failed the checks or the gate on similar work and how it was fixed. Where a lesson applies to this item, plan for it in the scope, the acceptance criteria and the tests. Leave out the lessons that do not apply.
- Answer with the brief only.`;

/** How many lessons of earlier nights one brief is written with, at most. */
export const PLANNER_RECALL_LIMIT = 5;

/**
 * How the Planner uses the crew's memory: before it writes a brief the runtime searches the
 * store for the lessons kept for this agent that match the work item, and adds them to its
 * context. It only reads. Nothing here costs a model call: no selector, no learner.
 */
export const PLANNER_MEMORY: MemoryPolicy = {
  enabled: true,
  scopes: ["agent"],
  topK: PLANNER_RECALL_LIMIT,
  workingMemory: false,
  proceduralInstructions: false,
  proceduralLearning: false,
  writeUserMessages: false,
  writeAssistantMessages: false,
  retrieval: { mode: "hybrid", answerTimeSelection: false },
};

/**
 * What the Planner is asked, as a workflow input template: the `{{input.*}}` placeholders are
 * filled from the backlog item the workflow runs for. `{{input.similar}}` is the section on the
 * earlier items like it (`plannerInput`), which is empty when there is none.
 */
export const PLANNER_INPUT_TEMPLATE = [
  "Work item {{input.id}} (source: {{input.source}}, priority {{input.priority}})",
  "Title: {{input.title}}",
  "",
  "{{input.detail}}{{input.similar}}",
].join("\n");

/**
 * The workflow input of an item (`itemToJson`) with the section on similar items merged earlier
 * (`similarItemsSection`), set off from the detail by an empty line. An empty section adds
 * nothing to the prompt.
 */
export function plannerInput(item: JsonObject, similar: string): JsonObject {
  return { ...item, similar: similar === "" ? "" : `\n\n${similar}` };
}

/** The Planner agent. It has no tools: it reads the item and its lessons, and writes the brief. */
export function plannerAgent(model: string): OmegaAgent {
  return agent({
    id: PLANNER_AGENT_ID,
    name: "Planner",
    description: "Picks up a backlog item and writes a task brief with acceptance criteria.",
    instructions: PLANNER_INSTRUCTIONS,
    model,
    tools: [],
    memory: PLANNER_MEMORY,
  });
}

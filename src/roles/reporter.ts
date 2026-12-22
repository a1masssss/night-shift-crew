import { agent, type OmegaAgent } from "@future-agi/omega-core";
import { type Narrative, pendingList, type ReportFacts, renderFacts } from "../report.ts";
import { type AskOptions, askAgent } from "./ask.ts";

export const REPORTER_AGENT_ID = "reporter";

/** The headings the Reporter agent answers under. */
export const SUMMARY_HEADING = "## Summary";
export const NEXT_HEADING = "## Next";

export const REPORTER_INSTRUCTIONS = `You are the Reporter of an unattended overnight engineering crew.
The crew worked through a repository's routine backlog last night. You are given the facts of the shift, exactly as the morning report will state them, and the backlog items that still wait. A developer reads the report over the first coffee. Write its two parts that are not facts.

Answer with exactly these two sections, under these headings:

${SUMMARY_HEADING}
Two to four sentences on how the night went: what got done, what did not, and anything in the numbers a reader should not miss, such as restarts survived or a quality trend that moved.

${NEXT_HEADING}
What the crew would do next, as a short list of at most five lines, the most valuable first. Draw on the items left for a human, the failures and the waiting backlog. Say which items a human must look at before the crew can go on.

Rules:
- Use only what you are given. Do not invent items, pull requests, numbers or causes.
- Do not repeat the lists of the report: it has them already.
- Refer to an item by its id in backticks.
- Nobody can answer questions. Do not ask any.
- Plain Markdown, no headings other than the two above, at most 250 words in all.`;

/** The Reporter agent. It has no tools: the facts are gathered for it, it only words them. */
export function reporterAgent(model: string): OmegaAgent {
  return agent({
    id: REPORTER_AGENT_ID,
    name: "Reporter",
    description: "Writes the account of the night and what to do next for the morning report.",
    instructions: REPORTER_INSTRUCTIONS,
    model,
    tools: [],
  });
}

/** What the Reporter agent is asked about one shift. */
export function narrativeInput(facts: ReportFacts): string {
  const waiting = pendingList(facts) || "Nothing waits in the backlog.";
  return [
    `Night shift report ${facts.date}, run ${facts.runId}.`,
    renderFacts(facts),
    `## Waiting in the backlog (${facts.pending.length} of ${facts.pendingTotal} shown)\n\n${waiting}`,
  ].join("\n\n");
}

/** Which part of the answer a heading opens; undefined for a heading that is neither. */
function partOf(line: string): keyof Narrative | undefined {
  if (!line.startsWith("## ")) return undefined;
  const title = line.slice(3).trim().toLowerCase();
  if (title.startsWith("summary")) return "summary";
  return title.includes("next") ? "next" : undefined;
}

/**
 * Reads the two sections out of the Reporter agent's answer. A section it left out is empty, and
 * the report then states that part from the facts alone.
 */
export function parseNarrative(answer: string): Narrative {
  const parts: Record<keyof Narrative, string[]> = { summary: [], next: [] };
  let current: keyof Narrative | undefined;
  for (const line of answer.split("\n")) {
    if (line.startsWith("## ")) current = partOf(line);
    else if (current) parts[current].push(line);
  }
  return { summary: parts.summary.join("\n").trim(), next: parts.next.join("\n").trim() };
}

/** Writes the two parts of a report that are not facts; tests pass a fake. */
export type Narrator = (facts: ReportFacts) => Promise<Narrative>;

/** A `Narrator` that runs the Reporter agent once for each report. */
export function createNarrator(options: AskOptions): Narrator {
  return async (facts) => parseNarrative(await askAgent(options, narrativeInput(facts)));
}

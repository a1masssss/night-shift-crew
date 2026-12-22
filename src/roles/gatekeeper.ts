import {
  agent,
  type ModelProvider,
  type OmegaAgent,
  type RunOutput,
  runAgent,
} from "@future-agi/omega-core";
import type { BacklogItem } from "../item.ts";

export const GATEKEEPER_AGENT_ID = "gatekeeper";

export const GATEKEEPER_INSTRUCTIONS = `You are the Gatekeeper of an unattended overnight engineering crew.
A pull request written by the Coder did not pass the gate: the SonarQube quality gate, the GitHub checks, or both. You are given what they reported. Write the review note the Coder will fix the pull request from.

The note has these parts, in this order:
1. What blocks the merge: one or two sentences.
2. Fixes: a numbered list, the most severe first. Each line names the file and line, says what is wrong and what to change. Group findings that share one cause.
3. Coverage: when new code is not covered enough, name the files that need tests.

Rules:
- Use only what the findings say. Do not invent files, lines or rules.
- Every finding must be fixed in the code. Never suggest marking an issue as accepted or false positive, weakening the quality gate, excluding files from analysis or disabling a rule.
- Nobody can answer questions. Do not ask any.
- Answer with the note only, in at most 300 words.`;

/** The Gatekeeper agent. It has no tools: the gate decides, the agent only words the findings. */
export function gatekeeperAgent(model: string): OmegaAgent {
  return agent({
    id: GATEKEEPER_AGENT_ID,
    name: "Gatekeeper",
    description: "Turns the findings on a pull request that failed the gate into a review note.",
    instructions: GATEKEEPER_INSTRUCTIONS,
    model,
    tools: [],
  });
}

/** A red gate, as the Gatekeeper agent is told about it. */
export interface ReviewRequest {
  readonly item: BacklogItem;
  /** Number of the pull request. */
  readonly pr: number;
  /** One line on the gate. */
  readonly summary: string;
  /** What GitHub and SonarQube reported. */
  readonly findings: string;
}

/** What the Gatekeeper agent is asked about one red gate. */
export function reviewInput(request: ReviewRequest): string {
  return [
    `Pull request #${request.pr} for work item ${request.item.id}: ${request.item.title}`,
    `Gate result: ${request.summary}`,
    "",
    "Findings:",
    request.findings,
  ].join("\n");
}

/** Writes the review note of a red gate; tests pass a fake. */
export type Reviewer = (request: ReviewRequest) => Promise<string>;

export interface ReviewerOptions {
  /** The Gatekeeper agent (`gatekeeperAgent`). */
  readonly agent: OmegaAgent;
  /** The model providers the agent's model is served by; tests pass a fake. */
  readonly providers?: readonly ModelProvider[];
  /**
   * Makes the signal that stops one note, such as `() => AbortSignal.timeout(120_000)`.
   * @default a note is not stopped
   */
  readonly signal?: () => AbortSignal;
}

function contentText(content: RunOutput["content"]): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** A `Reviewer` that runs the Gatekeeper agent once for each note. */
export function createReviewer(options: ReviewerOptions): Reviewer {
  return async (request) => {
    const output = await runAgent(options.agent, reviewInput(request), {
      ...(options.providers ? { providers: options.providers } : {}),
      ...(options.signal ? { run: { signal: options.signal() } } : {}),
    });
    return contentText(output.content).trim();
  };
}

import {
  type ModelProvider,
  type OmegaAgent,
  type RunOutput,
  runAgent,
} from "@future-agi/omega-core";

/** How one of the crew's agents is run for a single answer. */
export interface AskOptions {
  readonly agent: OmegaAgent;
  /** The model providers the agent's model is served by; tests pass a fake. */
  readonly providers?: readonly ModelProvider[];
  /**
   * Makes the signal that stops one run, such as `() => AbortSignal.timeout(120_000)`.
   * @default a run is not stopped
   */
  readonly signal?: () => AbortSignal;
}

/** The text of an answer; parts that are not text are left out. */
export function contentText(content: RunOutput["content"]): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** Runs the agent once on one input and returns its answer, trimmed. */
export async function askAgent(options: AskOptions, input: string): Promise<string> {
  const output = await runAgent(options.agent, input, {
    ...(options.providers ? { providers: options.providers } : {}),
    ...(options.signal ? { run: { signal: options.signal() } } : {}),
  });
  return contentText(output.content).trim();
}

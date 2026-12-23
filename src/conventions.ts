import type { MemoryRecord } from "@future-agi/omega-memory";
import { CONVENTION_TAG, LESSON_TAG, type Lesson } from "./memory.ts";

/** The most conventions one merged item adds to the memory. */
export const MAX_CONVENTIONS = 2;

/** The most characters of one convention, which is one line. */
export const MAX_CONVENTION_CHARS = 160;

/** Under the lesson of a fix (0.6): a convention is a habit to keep, not a failure to avoid. */
const IMPORTANCE = 0.5;

const KEY_PREFIX = "convention:";
const CONTENT_PREFIX = "Repo convention: ";

/** A merged item, as far as the Gatekeeper already holds it. */
export interface MergedChange {
  readonly title: string;
  /** The Coder's own words on the change. */
  readonly summary: string;
}

/** The crew's memory, as far as this step uses it (`CrewMemory`); tests pass a fake. */
export interface ConventionMemory {
  lessons(): Promise<readonly Pick<MemoryRecord, "tags" | "metadata">[]>;
  remember(lesson: Lesson): Promise<boolean>;
}

/** What the conventions of a merged item are asked from and kept in. */
export interface ConventionDeps {
  /** Runs the Gatekeeper agent once on a prompt and returns its answer; tests pass a fake. */
  readonly ask: (prompt: string) => Promise<string>;
  readonly memory: ConventionMemory;
}

/** What the Gatekeeper agent is asked about one merged item. */
export function conventionsPrompt(change: MergedChange): string {
  return [
    `Merged work item: ${change.title}`,
    "",
    "What changed, in the Coder's words:",
    change.summary,
    "",
    `Answer with a JSON array of zero to ${MAX_CONVENTIONS} strings and nothing else. Each string is one general convention of this repository that the change followed, such as how things are named or where tests go, in one sentence of at most ${MAX_CONVENTION_CHARS} characters. Leave out file paths, issue numbers and names that belong to this item alone. When the change shows no convention, answer [].`,
  ].join("\n");
}

/**
 * The entries of a reply, which may have a code fence around it. Throws when the reply is not a
 * JSON array of strings.
 */
export function parseConventions(reply: string): string[] {
  const json = reply
    .trim()
    .replace(/^```(?:json)?/, "")
    .replace(/```$/, "");
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === "string")) {
    throw new TypeError("The reply is not a JSON array of strings");
  }
  return parsed;
}

/** A text on one line: trimmed, with each run of whitespace as one space. */
function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * What two wordings of one convention share: the text on one line, in lower case, without a
 * full stop at its end.
 */
export function normaliseConvention(text: string): string {
  return oneLine(text).toLowerCase().replace(/\.$/, "");
}

function isShort(text: string): boolean {
  return normaliseConvention(text) !== "" && text.length <= MAX_CONVENTION_CHARS;
}

/** A convention as the memory keeps it: its key is the same for every wording of it. */
export function conventionLesson(text: string): Lesson {
  return {
    key: `${KEY_PREFIX}${normaliseConvention(text)}`,
    content: `${CONTENT_PREFIX}${text}`,
    tags: [LESSON_TAG, CONVENTION_TAG],
    importance: IMPORTANCE,
  };
}

/**
 * The conventions to keep of the entries of one reply: those that are short, not said twice and
 * not among the `known` keys, and of those the first `MAX_CONVENTIONS`. An entry that is empty or
 * too long is dropped, not cut.
 */
export function newConventions(entries: readonly string[], known: ReadonlySet<string>): Lesson[] {
  const fresh = new Map<string, Lesson>();
  for (const lesson of entries.map(oneLine).filter(isShort).map(conventionLesson)) {
    if (!known.has(lesson.key) && !fresh.has(lesson.key)) fresh.set(lesson.key, lesson);
  }
  return [...fresh.values()].slice(0, MAX_CONVENTIONS);
}

/** The keys of the conventions the memory holds. */
async function knownConventions(memory: ConventionMemory): Promise<Set<string>> {
  const kept = await memory.lessons();
  return new Set(
    kept
      .filter((record) => record.tags.includes(CONVENTION_TAG))
      .map((record) => String(record.metadata?.key)),
  );
}

/**
 * Asks the Gatekeeper agent for the conventions a merged item followed and keeps the new ones in
 * the memory, tagged `convention`, for the Planner to recall. It never throws: when the model or
 * the memory fails, or the reply is not what was asked for, nothing more is kept and the item is
 * as merged as before.
 */
export async function recordConventions(deps: ConventionDeps, change: MergedChange): Promise<void> {
  try {
    const entries = parseConventions(await deps.ask(conventionsPrompt(change)));
    const fresh = newConventions(entries, await knownConventions(deps.memory));
    for (const lesson of fresh) await deps.memory.remember(lesson);
  } catch {
    // Skipped: a convention helps later briefs, and the merged item needs nothing from it.
  }
}

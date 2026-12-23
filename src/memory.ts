import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FileMemoryStore, type MemoryRecord } from "@future-agi/omega-memory";
import { type CheckSource, type FlakyCheck, shortSha } from "./flaky.ts";
import { NO_VERDICT } from "./gate.ts";
import type { BacklogItem } from "./item.ts";
import { CAUSE_TEXT, type Learned } from "./steps.ts";

/** The file of the lessons in the memory directory, `.nightshift/memory` in production. */
export const MEMORY_FILE = "lessons.json";

/** On every lesson of the crew. */
export const LESSON_TAG = "lesson";

/**
 * On the lesson of a check that failed and then passed on the same commit (`flakyLesson`), and on
 * the one of a gate that gave no verdict in time: a check that is slow or flaky.
 */
export const FLAKY_TAG = "flaky-check";

/** On a convention of the repository that a merged item followed (`recordConventions`). */
export const CONVENTION_TAG = "convention";

const TEXT_CHARS = 800;

/** One thing the crew learned on an item, as it is kept for later nights. */
export interface Lesson {
  /** Stable for the item, so a step that runs twice after a crash keeps one record. */
  readonly key: string;
  /** What a later brief should know. Recall matches the words of a work item against it. */
  readonly content: string;
  readonly tags: readonly string[];
  /** From 0 to 1; recall ranks a lesson that matters more higher. */
  readonly importance: number;
}

function clip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > TEXT_CHARS ? `${trimmed.slice(0, TEXT_CHARS)}…` : trimmed;
}

function rounds(count: number): string {
  return `${count} revise round${count === 1 ? "" : "s"}`;
}

function part(title: string, text: string): string[] {
  return text.trim() === "" ? [] : [`${title}\n${clip(text)}`];
}

/**
 * The lesson of an item: what failed and how it was fixed when it was merged after a revision,
 * what failed last when it was left for a human. Any other end teaches nothing worth keeping.
 */
export function lessonOf(learned: Learned): Lesson | undefined {
  const { item, outcome, cause } = learned;
  if (outcome === "failed" || learned.rounds < 1) return undefined;
  const fixed = outcome === "merged";
  const flaky = cause === "gate" && learned.feedback.startsWith(NO_VERDICT);
  const headline = fixed
    ? `The ${item.source} item "${item.title}" was merged after ${rounds(learned.rounds)}: ${CAUSE_TEXT[cause]} at first.`
    : `The ${item.source} item "${item.title}" was left for a human after ${rounds(learned.rounds)}: ${CAUSE_TEXT[cause]}.`;
  return {
    key: `${item.id}:${fixed ? "fixed" : "unresolved"}`,
    content: [
      headline,
      ...part(fixed ? "What was reported:" : "What was reported last:", learned.feedback),
      ...(fixed ? part("How it was fixed:", learned.summary) : []),
    ].join("\n"),
    tags: [
      LESSON_TAG,
      fixed ? "fixed" : "unresolved",
      cause,
      item.source,
      ...(flaky ? [FLAKY_TAG] : []),
    ],
    importance: fixed ? 0.6 : 0.8,
  };
}

/** Where a check ran, as a lesson says it. */
const SOURCE_NAMES: Record<CheckSource, string> = { local: "local", github: "GitHub" };

/**
 * The lesson of a flaky check, seen while the crew worked on `item`: its name, where it ran and
 * the commit it failed and then passed on. Its key is the check and the commit, so the check is
 * kept once however often the supervisor comes by it.
 */
export function flakyLesson(flaky: FlakyCheck, item: BacklogItem): Lesson {
  const { check, source, sha } = flaky;
  return {
    key: `flaky:${source}:${check}:${sha}`,
    content: [
      `The ${SOURCE_NAMES[source]} check "${check}" is flaky: it failed and then passed on commit ${shortSha(sha)} with nothing changed in between.`,
      `Seen on the ${item.source} item "${item.title}". A failure of this check alone does not show that a change is wrong.`,
    ].join("\n"),
    tags: [LESSON_TAG, FLAKY_TAG, source],
    importance: 0.7,
  };
}

export interface CrewMemoryOptions {
  /** Directory of the memory, `.nightshift/memory` in production. */
  readonly dir: string;
  /** The agent the lessons are kept for: the one that recalls them. */
  readonly agentId: string;
}

/**
 * What the crew learned on earlier nights, in an Omega `FileMemoryStore`: what failed the gate
 * and how it was fixed, what was left for a human, which checks gave no verdict in time, which
 * conventions of the repository the merged items followed. Each
 * lesson is a record in the `agent` scope of the Planner, whose memory policy recalls the ones
 * that match a work item before it writes the brief.
 */
export class CrewMemory {
  /** The store, as the runtime of the Planner reads it. */
  readonly store: FileMemoryStore;
  readonly #agentId: string;

  constructor(options: CrewMemoryOptions) {
    mkdirSync(options.dir, { recursive: true });
    this.store = new FileMemoryStore(join(options.dir, MEMORY_FILE));
    this.#agentId = options.agentId;
  }

  /** Every lesson kept, oldest first. */
  async lessons(): Promise<MemoryRecord[]> {
    const records = await this.store.list("agent");
    return records
      .filter((record) => record.agentId === this.#agentId && record.tags.includes(LESSON_TAG))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Keeps a lesson, unless one with its key is kept already. True when it was written. */
  async remember(lesson: Lesson): Promise<boolean> {
    const kept = await this.lessons();
    if (kept.some((record) => record.metadata?.key === lesson.key)) return false;
    await this.store.put({
      scope: "agent",
      agentId: this.#agentId,
      kind: "episodic",
      content: lesson.content,
      tags: [...lesson.tags],
      importance: lesson.importance,
      metadata: { key: lesson.key },
    });
    return true;
  }

  /** Removes the lesson with this id. True when it was kept and is gone; no other record is touched. */
  async forget(id: string): Promise<boolean> {
    const kept = await this.lessons();
    if (!kept.some((record) => record.id === id)) return false;
    return this.store.delete(id);
  }

  /** Keeps the lesson of an item, when it has one. */
  async learn(learned: Learned): Promise<void> {
    const lesson = lessonOf(learned);
    if (lesson) await this.remember(lesson);
  }
}

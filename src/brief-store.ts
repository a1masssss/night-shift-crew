import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { itemEvidenceDir } from "./tirion-usage.ts";

/** Characters of a brief the `step.finished` line of the plan step carries. */
export const BRIEF_EXCERPT_CHARS = 500;

/** One brief of the Planner, as it answered. */
export interface ItemBrief {
  /** The backlog item's id. */
  readonly item: string;
  /** The revise round the brief was written in, 0 for the first brief of the item. */
  readonly round: number;
  readonly text: string;
}

/** What the `step.finished` line of the plan step says of the brief. */
export interface BriefDetail {
  /** The start of the brief (`briefExcerpt`). */
  readonly brief: string;
  /** Why the brief's file could not be written; left out when it was, or none was asked for. */
  readonly briefError?: string;
}

/** The name of a brief's file: `brief.md` for the first one, `brief-round-<n>.md` for a revision. */
export function briefFileName(round: number): string {
  return round > 0 ? `brief-round-${round}.md` : "brief.md";
}

/** The file of a brief, in the evidence directory of its item. */
export function briefFile(evidenceDir: string, item: string, round: number): string {
  return join(itemEvidenceDir(evidenceDir, item), briefFileName(round));
}

/** The first 500 characters of a brief, one character being one string unit. */
export function briefExcerpt(text: string): string {
  return text.slice(0, BRIEF_EXCERPT_CHARS);
}

/**
 * Keeps a brief as the Planner returned it, with nothing added, and returns its file. The file is
 * replaced in one step, so a plan step repeated after a restart writes it again and never fails
 * on the one that is there.
 */
export function saveBrief(evidenceDir: string, brief: ItemBrief): string {
  const file = briefFile(evidenceDir, brief.item, brief.round);
  writeFileAtomic(file, brief.text);
  return file;
}

/**
 * Keeps a brief under `evidenceDir`, when there is one, and returns what the run log says of it.
 * The file is evidence: a brief that cannot be written goes to the Coder all the same, and the
 * line says why it is missing.
 */
export function recordBrief(evidenceDir: string | undefined, brief: ItemBrief): BriefDetail {
  const detail = { brief: briefExcerpt(brief.text) };
  if (evidenceDir === undefined) return detail;
  try {
    saveBrief(evidenceDir, brief);
    return detail;
  } catch (error) {
    return { ...detail, briefError: String(error) };
  }
}

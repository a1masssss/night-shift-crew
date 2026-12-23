import { join, relative } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { itemEvidenceDir } from "./tirion-usage.ts";

/** The line that stands for the part cut out of the findings. */
function cutMarker(cut: number, path: string): string {
  return `[... ${cut} characters cut; full text: ${path} ...]`;
}

/**
 * The text as a prompt carries it. At most `limit` characters are returned as they are. A longer
 * text keeps its first `ceil(limit / 2)` and its last `floor(limit / 2)` characters, with one
 * line between them that says how many were cut and names `path`, the file of the full text.
 */
export function capFindings(text: string, limit: number, path: string): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, Math.ceil(limit / 2));
  const tail = text.slice(text.length - Math.floor(limit / 2));
  return [head, cutMarker(text.length - limit, path), tail].join("\n");
}

/** Where the findings of a revise round go when they are too long for the Coder's prompt. */
export interface FindingsCap {
  /** Characters of the findings a prompt carries (`limits.findingsMaxChars`). */
  readonly maxChars: number;
  /** Root of Tirion's evidence, `.nightshift/tirion` in production. */
  readonly evidenceDir: string;
  /** The directory the path in the prompt is relative to: the one that holds `.nightshift`. */
  readonly root: string;
}

/** What one revise round hands back to the Coder. */
export interface RoundFindings {
  /** The backlog item's id. */
  readonly item: string;
  /** The revise round, numbered as the Tirion run that reads the findings (`round-<n>`). */
  readonly round: number;
  readonly text: string;
}

/** The file of a round's full findings, beside the evidence of that round's Tirion run. */
export function findingsFile(evidenceDir: string, item: string, round: number): string {
  return join(itemEvidenceDir(evidenceDir, item), `round-${round}-findings.txt`);
}

/** Keeps the full findings of a round and returns their file. A repeated round writes it again. */
export function saveFindings(cap: FindingsCap, findings: RoundFindings): string {
  const file = findingsFile(cap.evidenceDir, findings.item, findings.round);
  writeFileAtomic(file, findings.text);
  return file;
}

/**
 * The findings of a round as its prompt carries them: whole when they fit the cap, with no file
 * written, and cut by `capFindings` when they do not, with the full text kept in a file.
 */
export function findingsForPrompt(cap: FindingsCap, findings: RoundFindings): string {
  if (findings.text.length <= cap.maxChars) return findings.text;
  const file = saveFindings(cap, findings);
  return capFindings(findings.text, cap.maxChars, relative(cap.root, file));
}

import type { GitHubClient } from "./github.ts";
import type { BacklogItem } from "./item.ts";
import type { StepLog } from "./steps.ts";

/** Hidden in the crew's summary comment on a pull request, so it is found again and updated. */
export const PR_SUMMARY_MARKER = "<!-- nightshift:pr-summary -->";

/** What the comment says of a brief that has no acceptance criteria. */
export const NO_CRITERIA_LINE = "No acceptance criteria found";

/** GitHub takes a comment of up to 65536 characters; the summary stays well under that. */
const BODY_CHARS = 60_000;

/** The line that opens the criteria of a brief: the words alone, numbered or as a heading. */
const CRITERIA_HEADING = /^[\s#*_\d.)]*acceptance criteria[\s*_:]*$/i;
/** The part of a brief that follows its criteria, on a line of its own or with its text. */
const TESTS_HEADING = /^[\s#*_\d.)]*tests[\s*_]*(?::|$)/i;
const MARKDOWN_HEADING = /^\s*#{1,6}\s/;
/** What a line of a list starts with: a bullet or a number, then a checkbox, ticked or not. */
const LIST_PREFIX = /^(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]?\]\s*)?/;

function endsCriteria(line: string): boolean {
  return MARKDOWN_HEADING.test(line) || TESTS_HEADING.test(line);
}

/**
 * The acceptance criteria of the Planner's brief, each as an unchecked `- [ ] …` line: the lines
 * between the heading `Acceptance criteria` and the next part of the brief. A plain line, a
 * bulleted one and one that has a checkbox already read the same. [] for a brief without them.
 */
export function acceptanceCriteria(brief: string): string[] {
  const lines = brief.split(/\r?\n/);
  const heading = lines.findIndex((line) => CRITERIA_HEADING.test(line));
  if (heading < 0) return [];
  const rest = lines.slice(heading + 1);
  const end = rest.findIndex(endsCriteria);
  return rest
    .slice(0, end < 0 ? rest.length : end)
    .map((line) => line.trim().replace(LIST_PREFIX, "").trim())
    .filter((text) => text !== "")
    .map((text) => `- [ ] ${text}`);
}

/** What the summary comment of a pull request is written from. */
export interface PrSummary {
  readonly item: BacklogItem;
  /** The Planner's brief: its acceptance criteria become the checklist. */
  readonly brief: string;
  /** Revise rounds run so far, 0 for a pull request that opens on the first pass. */
  readonly rounds: number;
}

/**
 * The text of the summary comment: the marker, the backlog item, how many revise rounds have
 * run and the acceptance criteria as a checklist. The crew ticks nothing: it claims no check.
 */
export function renderPrSummary(summary: PrSummary): string {
  const { item } = summary;
  const criteria = acceptanceCriteria(summary.brief);
  return [
    PR_SUMMARY_MARKER,
    "**Night Shift summary**",
    [
      `- Source: ${item.source}`,
      `- Id: \`${item.id}\``,
      `- Title: ${item.title.replace(/\s+/g, " ").trim()}`,
      `- Revise rounds run: ${summary.rounds}`,
    ].join("\n"),
    "**Acceptance criteria** (from the Planner's brief)",
    criteria.length === 0 ? NO_CRITERIA_LINE : criteria.join("\n"),
  ]
    .join("\n\n")
    .slice(0, BODY_CHARS);
}

/** The part of the GitHub client the summary comment is written with; tests pass a fake. */
export type PrSummaryApi = Pick<GitHubClient, "listComments" | "comment" | "updateComment">;

export interface PrSummaryRequest extends PrSummary {
  readonly github: PrSummaryApi;
  /** The number of the pull request. */
  readonly pr: number;
  /** Writes the run log event of a comment that could not be written. */
  readonly log?: StepLog;
}

/**
 * Writes the summary comment of a pull request, or updates the one that is there. Nothing is
 * kept in memory: the comment is found by its marker among the comments GitHub lists, so a run
 * that was restarted updates the same one. Of several comments with the marker the oldest is
 * updated and the others stay as they are. The comment is a convenience: a call that fails is
 * logged as `pr.summary.failed` and changes nothing for the item or its pull request.
 */
export async function upsertPrSummary(request: PrSummaryRequest): Promise<void> {
  const { github, pr } = request;
  try {
    const body = renderPrSummary(request);
    const comments = await github.listComments(pr);
    const existing = comments.find((comment) => comment.body.includes(PR_SUMMARY_MARKER));
    if (existing) await github.updateComment(existing.id, body);
    else await github.comment(pr, body);
  } catch (error) {
    request.log?.("pr.summary.failed", {
      item: request.item.id,
      role: "gatekeeper",
      detail: { pr, error: String(error) },
    });
  }
}

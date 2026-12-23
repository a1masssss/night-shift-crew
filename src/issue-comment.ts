import { type GitHubClient, githubIssueNumber } from "./github.ts";
import type { BacklogItem } from "./item.ts";
import type { LedgerEntry } from "./ledger.ts";
import type { StepLog } from "./steps.ts";

/** Hidden on the first line of the crew's comment on an issue it gave up, so it is written once. */
export const GIVEN_UP_MARKER = "<!-- nightshift:given-up -->";

/** Characters of the findings the comment carries (one character being one string unit). */
export const FINDINGS_MAX_CHARS = 1500;

/** What the comment says of an item that never had a pull request. */
export const NO_PULL_REQUEST_LINE = "No pull request was opened.";

/** What the comment says of an item that was given up with no check or gate findings. */
export const NO_FINDINGS_LINE = "No check or gate findings were recorded.";

/** What the comment says of an item whose ledger entry has no reason. */
export const NO_REASON = "no reason was recorded";

/** The kind of the `notify.failed` of a comment that could not be written. */
export const ISSUE_COMMENT_KIND = "issue-comment";

const ERROR_CHARS = 500;
const FENCE_CHARS = 3;
const HIGH_SURROGATE = { first: 0xd800, last: 0xdbff };

/**
 * How an item that was given up ended, as its ledger entry holds it: the reason, the revise
 * rounds used, what the last check or gate that failed said, and the URL of its pull request.
 */
export type GivenUpEnd = Pick<LedgerEntry, "reason" | "reviseRounds" | "lastError" | "pr">;

/** The line under findings that were cut: how many characters are shown, and of how many. */
export function truncationNote(total: number): string {
  return `Findings truncated: the first ${FINDINGS_MAX_CHARS} of ${total} characters are shown.`;
}

/** The first `limit` characters of a text, without half of a character pair at its end. */
function headOf(text: string, limit: number): string {
  const head = text.slice(0, limit);
  const last = head.charCodeAt(head.length - 1);
  return last >= HIGH_SURROGATE.first && last <= HIGH_SURROGATE.last ? head.slice(0, -1) : head;
}

/**
 * A fenced code block of the text. The fence is longer than any run of backticks in the text, so
 * nothing in it ends the block: no mention in it pings a user and no Markdown in it is rendered.
 */
function fenced(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const longest = Math.max(0, ...runs.map((run) => run.length));
  const fence = "`".repeat(Math.max(FENCE_CHARS, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/**
 * The findings as the comment carries them: in a fenced block, whole when they are at most
 * `FINDINGS_MAX_CHARS` characters, and otherwise cut to that many and followed by a line that
 * says so. Without findings the comment has one line that says there are none.
 */
export function cappedFindings(findings: string | undefined): string {
  const text = (findings ?? "").trim();
  if (text === "") return NO_FINDINGS_LINE;
  if (text.length <= FINDINGS_MAX_CHARS) return fenced(text);
  return `${fenced(headOf(text, FINDINGS_MAX_CHARS))}\n\n${truncationNote(text.length)}`;
}

function oneLine(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function pullRequestLine(pr: string | undefined): string {
  const url = oneLine(pr);
  return url === "" ? NO_PULL_REQUEST_LINE : `Pull request, closed without a merge: ${url}`;
}

/**
 * The text of the comment on the issue of an item that was given up: the marker on its first
 * line, then the reason, the revise rounds used, the closed pull request and the last findings.
 */
export function givenUpComment(end: GivenUpEnd): string {
  return [
    `${GIVEN_UP_MARKER}\n**The Night Shift crew stopped work on this issue and left it for a human.**`,
    [
      `- Reason: ${oneLine(end.reason) || NO_REASON}`,
      `- Revise rounds: ${end.reviseRounds ?? 0}`,
      `- ${pullRequestLine(end.pr)}`,
    ].join("\n"),
    "**Last check or gate findings**",
    cappedFindings(end.lastError),
  ].join("\n\n");
}

/** The part of the GitHub client the comment is written with; tests pass a fake. */
export type IssueCommentApi = Pick<GitHubClient, "listComments" | "comment">;

/**
 * True when a comment on the issue has the marker. Every comment is read, page by page
 * (`GitHubClient.listComments`), so one on a later page is found too.
 */
export async function hasGivenUpComment(
  github: Pick<IssueCommentApi, "listComments">,
  issue: number,
): Promise<boolean> {
  const comments = await github.listComments(issue);
  return comments.some((comment) => comment.body.includes(GIVEN_UP_MARKER));
}

export interface IssueCommentRequest {
  readonly github: IssueCommentApi;
  readonly item: BacklogItem;
  /** How the item ended, from its ledger entry. */
  readonly end: GivenUpEnd;
  /** Writes the run log event of a comment that could not be written. */
  readonly log?: StepLog;
}

/** The error as it is logged: with the issue and the item it is about, cut to a line's length. */
function failureText(issue: number, item: BacklogItem, error: unknown): string {
  return `Comment on issue #${issue} (${item.id}) not written: ${String(error)}`.slice(
    0,
    ERROR_CHARS,
  );
}

/**
 * Writes the one comment of the crew on the GitHub issue of an item it left for a human. An item
 * of any other source has no issue and gets no call. Nothing is kept in memory or on disk: the
 * issue's comments are read first, and one with the marker means the comment is there, so nothing
 * is written a second time after a restart or on a later night, and nothing is edited.
 *
 * The comment is a convenience and never throws: a call that fails is logged as `notify.failed`
 * with the kind `issue-comment`, and the item stays as the ledger holds it. When the comments
 * cannot be read nothing is posted, since a missing comment is better than a second one.
 */
export async function commentOnGivenUpIssue(request: IssueCommentRequest): Promise<void> {
  const { github, item } = request;
  const issue = githubIssueNumber(item);
  if (issue === undefined) return;
  try {
    if (await hasGivenUpComment(github, issue)) return;
    await github.comment(issue, givenUpComment(request.end));
  } catch (error) {
    request.log?.("notify.failed", {
      role: "supervisor",
      detail: { kind: ISSUE_COMMENT_KIND, error: failureText(issue, item, error) },
    });
  }
}

/** Comments on the issue of an item that was given up, as the supervisor asks for it. */
export type GivenUpCommenter = (item: BacklogItem, end: GivenUpEnd) => Promise<void>;

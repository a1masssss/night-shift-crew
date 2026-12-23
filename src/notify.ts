import type { HttpRequestInit, HttpResponse } from "./http.ts";
import type { LedgerOutcome } from "./ledger.ts";
import type { StepLog } from "./steps.ts";

/** How long one post may take: a webhook that never answers cannot hold the run up. */
export const NOTIFY_TIMEOUT_MS = 5000;

/** What stands for the webhook URL in a logged error. The URL is a secret and is never logged. */
export const WEBHOOK_PLACEHOLDER = "[webhook]";

const ERROR_CHARS = 500;

/** The messages of a run: its start, an item given up for a human, and its end. */
export type NotifyKind = "start" | "given-up" | "end";

export interface NotifyRequestInit extends HttpRequestInit {
  /** Ends the request once its time is up. */
  readonly signal: AbortSignal;
}

/** `fetch`, as far as a notification uses it; tests pass a fake. */
export type NotifyFetch = (
  url: string,
  init: NotifyRequestInit,
) => Promise<Pick<HttpResponse, "status">>;

/** Where the messages go, and where a post that failed is logged. */
export interface Webhook {
  /**
   * The Slack-compatible webhook, from `NOTIFY_WEBHOOK_URL`. Undefined or empty turns the
   * notifications off: nothing is posted and nothing is logged.
   */
  readonly url: string | undefined;
  /** Writes `notify.failed` to the run log. */
  readonly log: StepLog;
  /** @default the global `fetch` */
  readonly fetch?: NotifyFetch;
}

export interface RunStart {
  readonly runId: string;
  /** When the run stops taking work, ISO 8601 UTC. */
  readonly endAt: string;
}

/** An item the crew left for a human. */
export interface GivenUp {
  readonly id: string;
  readonly title: string;
  /** Why, as the ledger records it. */
  readonly reason?: string | undefined;
}

/** The items a run finished, by outcome: the first numbers of the report's headline. */
export type OutcomeCounts = Readonly<Record<LedgerOutcome, number>>;

export interface RunEnd {
  readonly runId: string;
  readonly counts: OutcomeCounts;
  /** Where the morning report is; undefined when it could not be written. */
  readonly report: string | undefined;
}

export function startText(run: RunStart): string {
  return `Night shift run ${run.runId} started; it ends at ${run.endAt}.`;
}

export function givenUpText(item: GivenUp): string {
  const reason = item.reason ? ` Reason: ${item.reason}` : "";
  return `Night shift left an item for a human: ${item.id} (${item.title}).${reason}`;
}

export function endText(end: RunEnd): string {
  const { counts } = end;
  const numbers = `${counts.merged} merged, ${counts.failed} failed, ${counts["needs-human"]} left for a human`;
  const report = end.report === undefined ? "The report was not written." : `Report: ${end.report}`;
  return `Night shift run ${end.runId} finished: ${numbers}. ${report}`;
}

/** What went wrong, with its cause when the error names one: `fetch` says the most there. */
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { cause } = error;
  return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
}

/** The error as it is logged: without the webhook URL, and cut to a line's length. */
function failureText(error: unknown, url: string): string {
  return errorText(error).replaceAll(url, WEBHOOK_PLACEHOLDER).slice(0, ERROR_CHARS);
}

/** One POST of `{"text": ...}`. Throws when it is not answered with a 2xx in time. */
async function post(fetchOnce: NotifyFetch, url: string, text: string): Promise<void> {
  const response = await fetchOnce(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
  });
  if (response.status < 200 || response.status > 299) {
    throw new Error(`the webhook answered ${response.status}`);
  }
}

/**
 * Posts one message to the webhook, once: a post that fails is logged as `notify.failed`, with
 * the kind of the message and the error or the status, and is not tried again. It never throws,
 * so a notification cannot change how a run ends. Without a URL it does nothing.
 */
export async function send(webhook: Webhook, kind: NotifyKind, text: string): Promise<void> {
  const { url, log } = webhook;
  if (!url) return;
  try {
    await post(webhook.fetch ?? fetch, url, text);
  } catch (error) {
    log("notify.failed", {
      role: "supervisor",
      detail: { kind, error: failureText(error, url) },
    });
  }
}

/** The three messages of a run, as the supervisor asks for them; tests pass a fake. */
export interface RunNotifier {
  /** The run started; `endAt` is when it stops taking work, ISO 8601 UTC. */
  started(endAt: string): Promise<void>;
  /** An item was given up for a human. */
  givenUp(item: GivenUp): Promise<void>;
  /** The run ended; `report` is where its morning report is, when one was written. */
  finished(report: string | undefined): Promise<void>;
}

export interface NotifierOptions extends Webhook {
  readonly runId: string;
  /** The items the run finished so far, by outcome: the numbers of the end message. */
  readonly counts: () => OutcomeCounts;
}

/** The notifier of one run on a Slack-compatible webhook. */
export function createNotifier(options: NotifierOptions): RunNotifier {
  const { runId } = options;
  return {
    started: (endAt) => send(options, "start", startText({ runId, endAt })),
    givenUp: (item) => send(options, "given-up", givenUpText(item)),
    finished: (report) =>
      send(options, "end", endText({ runId, counts: options.counts(), report })),
  };
}

import { type BackoffOptions, backoffDelay } from "./backoff.ts";
import { isRecord } from "./jsonl.ts";

/** The part of a `fetch` response the clients read. */
export interface HttpResponse {
  readonly status: number;
  /** The response headers; a fake that has none to send leaves them out. */
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface HttpRequestInit {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

/** `fetch`, as far as the clients use it; tests pass a fake. */
export type Fetch = (url: string, init: HttpRequestInit) => Promise<HttpResponse>;

export type Sleep = (ms: number) => Promise<void>;

/** Waits on the wall clock; tests pass a fake instead. */
export const wallSleep: Sleep = (ms) =>
  new Promise<void>((resolve) => void setTimeout(resolve, ms));

export const REQUEST_TIMEOUT_MS = 30_000;

/** The global `fetch` with a time limit, so a silent server cannot hang the crew. */
const timedFetch: Fetch = (url, init) =>
  fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

const BODY_CHARS = 500;

/** A response that is not a success. The message never carries a request header. */
export class HttpError extends Error {
  readonly status: number;
  /** The start of the response body. */
  readonly body: string;
  /** The `Retry-After` header of the response, empty when it has none. */
  readonly retryAfter: string;

  constructor(request: string, status: number, body: string, retryAfter = "") {
    super(`${request} failed: ${status} ${errorDetail(body)}`.trimEnd());
    this.name = "HttpError";
    this.status = status;
    this.body = body.slice(0, BODY_CHARS);
    this.retryAfter = retryAfter;
  }
}

/**
 * What an error body says: GitHub's `message` and `errors[].message`, SonarQube's `errors[].msg`,
 * or the first characters of a body that is not JSON.
 */
function errorDetail(body: string): string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return body.trim().slice(0, BODY_CHARS);
  }
  if (!isRecord(value)) return "";
  const errors = Array.isArray(value.errors) ? value.errors : [];
  const details = errors.map((error) => (isRecord(error) ? (error.msg ?? error.message) : error));
  return [value.message, ...details].filter((part) => typeof part === "string").join(": ");
}

const TRANSIENT_STATUS = [429, 500, 502, 503, 504];

/** True for a failure worth trying again: the network, a rate limit or a server error. */
export function isTransient(error: unknown): boolean {
  return !(error instanceof HttpError) || TRANSIENT_STATUS.includes(error.status);
}

/** The statuses whose `Retry-After` header says when to try again. */
const RETRY_AFTER_STATUS = [429, 503];

const WHOLE_SECONDS = /^\d+$/;
/** The date format of RFC 9110, such as `Sun, 06 Nov 1994 08:49:37 GMT`. */
const HTTP_DATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * The wait a `Retry-After` header asks for, in milliseconds from `nowMs`: whole seconds, or an
 * HTTP date, which is no wait once it has passed. Undefined when the value is neither.
 */
export function parseRetryAfter(value: string, nowMs: number): number | undefined {
  const text = value.trim();
  if (WHOLE_SECONDS.test(text)) return Number(text) * 1000;
  const date = HTTP_DATE.test(text) ? Date.parse(text) : Number.NaN;
  return Number.isNaN(date) ? undefined : Math.max(0, date - nowMs);
}

/** The wait the server asked for with a 429 or a 503, undefined when it asked for none. */
function requestedWaitMs(error: unknown, nowMs: number): number | undefined {
  if (!(error instanceof HttpError) || !RETRY_AFTER_STATUS.includes(error.status)) return undefined;
  return parseRetryAfter(error.retryAfter, nowMs);
}

export interface RetryDelay {
  /** The wait of the client's own backoff for this retry. */
  readonly backoffMs: number;
  /** The longest wait a `Retry-After` header is given. */
  readonly maxRetryAfterMs: number;
  readonly nowMs: number;
}

/**
 * The wait before a failed read is tried again: what the server asked for with a 429 or a 503,
 * up to the maximum, and the backoff when it asked for nothing that can be read.
 */
export function retryDelayMs(error: unknown, delay: RetryDelay): number {
  const requested = requestedWaitMs(error, delay.nowMs);
  return requested === undefined ? delay.backoffMs : Math.min(requested, delay.maxRetryAfterMs);
}

export type Query = Readonly<Record<string, string | number | boolean | undefined>>;

export interface JsonApiOptions {
  /** Names the service in error messages, such as `GitHub`. */
  readonly name: string;
  readonly baseUrl: string;
  /** Sent with every request; the credential goes here. */
  readonly headers: Record<string, string>;
  /** @default the global `fetch` with a 30 second limit */
  readonly fetch?: Fetch;
  /** Retries of a read that failed transiently. @default 2 */
  readonly retries?: number;
  /** Wait before the first retry; it doubles for each later one. @default 1000 */
  readonly backoffMs?: number;
  /**
   * The longest wait a `Retry-After` header of a 429 or a 503 is given; a longer one is cut to
   * this. @default 60000
   */
  readonly maxRetryAfterMs?: number;
  readonly sleep?: Sleep;
  /** The clock a `Retry-After` date is measured from. @default the wall clock */
  readonly now?: () => Date;
}

export const DEFAULT_HTTP_RETRIES = 2;
export const DEFAULT_HTTP_BACKOFF_MS = 1000;
/** The wait before a retry doubles for each later one, with no upper limit. */
export const HTTP_BACKOFF: Omit<BackoffOptions, "base"> = {
  factor: 2,
  cap: Number.POSITIVE_INFINITY,
};
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

function queryString(query: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/**
 * A JSON REST API behind one base URL. Reads are tried again after a transient failure, after the
 * wait a 429 or a 503 asks for in `Retry-After` or else a backoff. Writes are sent once: the
 * caller looks at what is there before it writes again.
 */
export class JsonApi {
  readonly #options: JsonApiOptions;
  readonly #fetch: Fetch;
  readonly #sleep: Sleep;
  readonly #now: () => Date;

  constructor(options: JsonApiOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? timedFetch;
    this.#sleep = options.sleep ?? wallSleep;
    this.#now = options.now ?? (() => new Date());
  }

  /** The parsed body of a GET. */
  async get(path: string, query: Query = {}): Promise<unknown> {
    const target = `${path}${queryString(query)}`;
    const retries = this.#options.retries ?? DEFAULT_HTTP_RETRIES;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.send("GET", target);
      } catch (error) {
        if (attempt >= retries || !isTransient(error)) throw error;
        await this.#sleep(this.#retryDelayMs(error, attempt));
      }
    }
  }

  /** The wait before retry number `attempt`, counted from 0. */
  #retryDelayMs(error: unknown, attempt: number): number {
    const base = this.#options.backoffMs ?? DEFAULT_HTTP_BACKOFF_MS;
    return retryDelayMs(error, {
      backoffMs: backoffDelay({ base, ...HTTP_BACKOFF }, attempt),
      maxRetryAfterMs: this.#options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS,
      nowMs: this.#now().getTime(),
    });
  }

  /** Sends one request and returns the parsed body, undefined when there is none. */
  async send(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await this.#fetch(`${this.#options.baseUrl}${path}`, {
      method,
      headers: {
        ...this.#options.headers,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    // The path without its query: enough to name the request.
    const request = `${this.#options.name} ${method} ${path.split("?")[0]}`;
    if (response.status < 200 || response.status >= 300) {
      const retryAfter = response.headers?.get("retry-after") ?? "";
      throw new HttpError(request, response.status, text, retryAfter);
    }
    return parseBody(request, response.status, text);
  }
}

function parseBody(request: string, status: number, text: string): unknown {
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(request, status, "The response is not JSON");
  }
}

/** The value as an object, {} when it is not one. */
export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** The value as a list of objects; anything else in it is left out. */
export function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

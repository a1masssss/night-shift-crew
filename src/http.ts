import { isRecord } from "./jsonl.ts";

/** The part of a `fetch` response the clients read. */
export interface HttpResponse {
  readonly status: number;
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

  constructor(request: string, status: number, body: string) {
    super(`${request} failed: ${status} ${errorDetail(body)}`.trimEnd());
    this.name = "HttpError";
    this.status = status;
    this.body = body.slice(0, BODY_CHARS);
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
  readonly sleep?: Sleep;
}

export const DEFAULT_HTTP_RETRIES = 2;
export const DEFAULT_HTTP_BACKOFF_MS = 1000;

function queryString(query: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

/**
 * A JSON REST API behind one base URL. Reads are tried again after a transient failure. Writes
 * are sent once: the caller looks at what is there before it writes again.
 */
export class JsonApi {
  readonly #options: JsonApiOptions;
  readonly #fetch: Fetch;
  readonly #sleep: Sleep;

  constructor(options: JsonApiOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? timedFetch;
    this.#sleep = options.sleep ?? wallSleep;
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
        await this.#sleep((this.#options.backoffMs ?? DEFAULT_HTTP_BACKOFF_MS) * 2 ** attempt);
      }
    }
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
      throw new HttpError(request, response.status, text);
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

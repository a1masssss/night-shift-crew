import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asRecord,
  asRecords,
  asString,
  DEFAULT_HTTP_BACKOFF_MS,
  DEFAULT_MAX_RETRY_AFTER_MS,
  type Fetch,
  HttpError,
  isTransient,
  JsonApi,
  type JsonApiOptions,
  parseRetryAfter,
  REQUEST_TIMEOUT_MS,
  retryDelayMs,
} from "../src/http.ts";
import { type FakeReply, fakeFetch } from "./helpers.ts";

function api(routes: Record<string, FakeReply | readonly FakeReply[]>, options = {}) {
  const { fetch, requests } = fakeFetch(routes);
  const sleeps: number[] = [];
  const settings: JsonApiOptions = {
    name: "Service",
    baseUrl: "https://api.example",
    headers: { Authorization: "Bearer credential" },
    fetch,
    sleep: async (ms) => void sleeps.push(ms),
    ...options,
  };
  return { api: new JsonApi(settings), requests, sleeps };
}

test("a GET sends the headers and the query and returns the parsed body", async () => {
  const { api: service, requests } = api({ "GET https://api.example/things": { json: { n: 1 } } });

  const body = await service.get("/things", { page: 2, open: true, skip: undefined, q: "a b" });

  assert.deepEqual(body, { n: 1 });
  assert.deepEqual(requests, [
    {
      method: "GET",
      url: "https://api.example/things?page=2&open=true&q=a+b",
      headers: { Authorization: "Bearer credential" },
    },
  ]);
});

test("a GET without a query has no question mark", async () => {
  const { api: service, requests } = api({ "/things": { json: [] } });

  await service.get("/things");

  assert.equal(requests[0]?.url, "https://api.example/things");
});

test("a read is tried again after a transient failure, with a growing wait", async () => {
  const {
    api: service,
    requests,
    sleeps,
  } = api({
    "/things": [{ status: 503, text: "busy" }, new Error("socket hang up"), { json: { ok: true } }],
  });

  assert.deepEqual(await service.get("/things"), { ok: true });
  assert.equal(requests.length, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
});

/** The injected clock: a fixed instant, so no test reads the wall clock. */
const NOW_MS = Date.UTC(2026, 9, 21, 7, 28, 0);
const httpDate = (offsetMs: number) => new Date(NOW_MS + offsetMs).toUTCString();

/**
 * A service that answers `/things` with `status` and then with a success, sending the
 * `Retry-After` header given with both.
 */
function throttled(status: number, retryAfter?: string, options: Partial<JsonApiOptions> = {}) {
  const { fetch, requests } = fakeFetch({
    "/things": [{ status, text: "slow down" }, { json: { ok: true } }],
  });
  const sent = new Headers(retryAfter === undefined ? {} : { "Retry-After": retryAfter });
  const withHeaders: Fetch = async (url, init) => ({ ...(await fetch(url, init)), headers: sent });
  const sleeps: number[] = [];
  const service = new JsonApi({
    name: "Service",
    baseUrl: "https://api.example",
    headers: {},
    fetch: withHeaders,
    sleep: async (ms) => void sleeps.push(ms),
    now: () => new Date(NOW_MS),
    ...options,
  });
  return { api: service, requests, sleeps };
}

interface DelayCase {
  readonly name: string;
  readonly status: number;
  readonly retryAfter?: string;
  readonly options?: Partial<JsonApiOptions>;
  readonly delay: number;
}

const DELAY_CASES: readonly DelayCase[] = [
  { name: "429 with seconds", status: 429, retryAfter: "7", delay: 7000 },
  { name: "503 with seconds", status: 503, retryAfter: "7", delay: 7000 },
  { name: "429 with a date to come", status: 429, retryAfter: httpDate(30_000), delay: 30_000 },
  { name: "429 with a date gone by", status: 429, retryAfter: httpDate(-30_000), delay: 0 },
  { name: "429 with zero seconds", status: 429, retryAfter: "0", delay: 0 },
  {
    name: "429 with seconds over the default maximum",
    status: 429,
    retryAfter: "3600",
    delay: DEFAULT_MAX_RETRY_AFTER_MS,
  },
  {
    name: "429 with a date over the default maximum",
    status: 429,
    retryAfter: httpDate(3_600_000),
    delay: DEFAULT_MAX_RETRY_AFTER_MS,
  },
  {
    name: "429 with seconds over a maximum of its own",
    status: 429,
    retryAfter: "120",
    options: { maxRetryAfterMs: 10_000 },
    delay: 10_000,
  },
  { name: "429 without the header", status: 429, delay: DEFAULT_HTTP_BACKOFF_MS },
  { name: "429 with words", status: 429, retryAfter: "abc", delay: DEFAULT_HTTP_BACKOFF_MS },
  { name: "429 with a decimal", status: 429, retryAfter: "1.5", delay: DEFAULT_HTTP_BACKOFF_MS },
  { name: "429 with a negative", status: 429, retryAfter: "-5", delay: DEFAULT_HTTP_BACKOFF_MS },
  {
    name: "429 with an unreadable header and a backoff of its own",
    status: 429,
    retryAfter: "soon",
    options: { backoffMs: 5 },
    delay: 5,
  },
  { name: "500 with seconds", status: 500, retryAfter: "7", delay: DEFAULT_HTTP_BACKOFF_MS },
  { name: "502 with seconds", status: 502, retryAfter: "7", delay: DEFAULT_HTTP_BACKOFF_MS },
];

for (const { name, status, retryAfter, options, delay } of DELAY_CASES) {
  test(`a read waits ${delay} ms after a ${name}`, async () => {
    const { api: service, requests, sleeps } = throttled(status, retryAfter, options);

    assert.deepEqual(await service.get("/things"), { ok: true });
    assert.equal(requests.length, 2);
    assert.deepEqual(sleeps, [delay]);
  });
}

test("a read that is told when to come back waits that long once, then succeeds", async () => {
  const { api: service, requests, sleeps } = throttled(429, "12");

  assert.deepEqual(await service.get("/things", { page: 1 }), { ok: true });
  assert.deepEqual(
    requests.map((request) => request.url),
    ["https://api.example/things?page=1", "https://api.example/things?page=1"],
  );
  assert.deepEqual(sleeps, [12_000]);
});

test("a read that is told to come back at once still stops at its retries", async () => {
  const { fetch, requests } = fakeFetch({ "/things": { status: 429, text: "slow down" } });
  const sleeps: number[] = [];
  const service = new JsonApi({
    name: "Service",
    baseUrl: "https://api.example",
    headers: {},
    fetch: async (url, init) => ({
      ...(await fetch(url, init)),
      headers: new Headers({ "Retry-After": "0" }),
    }),
    sleep: async (ms) => void sleeps.push(ms),
    now: () => new Date(NOW_MS),
  });

  await assert.rejects(service.get("/things"), (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.retryAfter, "0");
    assert.equal(error.message, "Service GET /things failed: 429 slow down");
    return true;
  });
  assert.equal(requests.length, 3);
  assert.deepEqual(sleeps, [0, 0]);
});

test("a Retry-After header is read as whole seconds or as an HTTP date", () => {
  assert.equal(parseRetryAfter("7", NOW_MS), 7000);
  assert.equal(parseRetryAfter(" 120 ", NOW_MS), 120_000);
  assert.equal(parseRetryAfter("0", NOW_MS), 0);
  assert.equal(parseRetryAfter("Wed, 21 Oct 2026 07:28:30 GMT", NOW_MS), 30_000);
  assert.equal(parseRetryAfter(httpDate(90_000), NOW_MS), 90_000);
  assert.equal(parseRetryAfter(httpDate(0), NOW_MS), 0);
  assert.equal(parseRetryAfter(httpDate(-1000), NOW_MS), 0);
  assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", NOW_MS), 0);
});

test("a Retry-After header that is neither seconds nor an HTTP date is not read", () => {
  const unreadable = [
    "",
    "   ",
    "abc",
    "1.5",
    "-5",
    "+5",
    "7s",
    "0x10",
    "2026-10-21T07:28:30Z",
    "21 Oct 2026",
    "Wed, 21 Foo 2026 07:28:30 GMT",
  ];

  for (const value of unreadable) assert.equal(parseRetryAfter(value, NOW_MS), undefined, value);
});

test("the wait before a retry is the one asked for, up to the maximum, or else the backoff", () => {
  const delay = { backoffMs: 250, maxRetryAfterMs: 5000, nowMs: NOW_MS };
  const answer = (status: number, retryAfter?: string) =>
    new HttpError("S GET /p", status, "", retryAfter);

  assert.equal(retryDelayMs(answer(429, "3"), delay), 3000);
  assert.equal(retryDelayMs(answer(503, "3"), delay), 3000);
  assert.equal(retryDelayMs(answer(429, "5"), delay), 5000);
  assert.equal(retryDelayMs(answer(429, "6"), delay), 5000);
  assert.equal(retryDelayMs(answer(503, httpDate(2000)), delay), 2000);
  assert.equal(retryDelayMs(answer(429), delay), 250);
  assert.equal(retryDelayMs(answer(504, "3"), delay), 250);
  assert.equal(retryDelayMs(new Error("socket hang up"), delay), 250);
  assert.equal(answer(429).retryAfter, "");
});

test("a read gives up after its retries", async () => {
  const {
    api: service,
    requests,
    sleeps,
  } = api({ "/things": { status: 502, text: "bad gateway" } }, { retries: 1, backoffMs: 5 });

  await assert.rejects(service.get("/things"), /Service GET \/things failed: 502 bad gateway/);
  assert.equal(requests.length, 2);
  assert.deepEqual(sleeps, [5]);
});

test("a read is not tried again after an answer that will not change", async () => {
  const { api: service, requests } = api({});

  await assert.rejects(service.get("/missing", { secret: "q" }), (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 404);
    // The request is named without its query.
    assert.equal(error.message, "Service GET /missing failed: 404 Not Found");
    return true;
  });
  assert.equal(requests.length, 1);
});

test("a write sends its JSON body once, whatever comes back", async () => {
  const {
    api: service,
    requests,
    sleeps,
  } = api({
    "POST https://api.example/things": { status: 500, text: "boom" },
    "PUT https://api.example/things/1": { status: 204 },
  });

  await assert.rejects(service.send("POST", "/things", { name: "x" }), /500 boom/);
  assert.equal(await service.send("PUT", "/things/1"), undefined);
  assert.deepEqual(sleeps, []);
  assert.deepEqual(requests, [
    {
      method: "POST",
      url: "https://api.example/things",
      headers: { Authorization: "Bearer credential", "Content-Type": "application/json" },
      body: { name: "x" },
    },
    {
      method: "PUT",
      url: "https://api.example/things/1",
      headers: { Authorization: "Bearer credential" },
    },
  ]);
});

test("an error says what the service said, and never a header", () => {
  const github = JSON.stringify({
    message: "Validation Failed",
    errors: [{ code: "custom", message: "No commits between main and night/x" }, "plain"],
  });
  const sonar = JSON.stringify({ errors: [{ msg: "Project not found" }, { msg: "Again" }, 7] });

  const message = (body: string) => new HttpError("S GET /p", 422, body).message;

  assert.equal(
    message(github),
    "S GET /p failed: 422 Validation Failed: No commits between main and night/x: plain",
  );
  assert.equal(message(sonar), "S GET /p failed: 422 Project not found: Again");
  assert.equal(message("[1]"), "S GET /p failed: 422");
  assert.equal(message(""), "S GET /p failed: 422");
  assert.equal(new HttpError("S GET /p", 500, "x".repeat(900)).body.length, 500);
});

test("a success that is not JSON is an error", async () => {
  const { api: service } = api({ "/page": { text: "<html>" } }, { retries: 0 });

  await assert.rejects(
    service.get("/page"),
    /Service GET \/page failed: 200 The response is not JSON/,
  );
});

test("only the network, a rate limit and a server error are transient", () => {
  assert.equal(isTransient(new Error("ECONNRESET")), true);
  assert.equal(isTransient(new HttpError("r", 429, "")), true);
  assert.equal(isTransient(new HttpError("r", 503, "")), true);
  assert.equal(isTransient(new HttpError("r", 401, "")), false);
  assert.equal(isTransient(new HttpError("r", 404, "")), false);
});

test("without a fetch of its own a client uses the global one, with a time limit", async (t) => {
  const calls: { url: unknown; init: RequestInit | undefined }[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response('{"ok":true}', { status: 200 });
  });
  const service = new JsonApi({ name: "Service", baseUrl: "https://api.example", headers: {} });

  assert.deepEqual(await service.get("/things"), { ok: true });
  assert.equal(calls[0]?.url, "https://api.example/things");
  assert.equal(calls[0]?.init?.method, "GET");
  assert.ok(calls[0]?.init?.signal instanceof AbortSignal);
  assert.equal(REQUEST_TIMEOUT_MS, 30_000);
});

test("the readers of a response take what is there and nothing else", () => {
  assert.deepEqual(asRecord({ a: 1 }), { a: 1 });
  assert.deepEqual(asRecord([1]), {});
  assert.deepEqual(asRecord(null), {});
  assert.deepEqual(asRecords([{ a: 1 }, 2, null, [3], { b: 2 }]), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(asRecords({ a: 1 }), []);
  assert.equal(asString("x"), "x");
  assert.equal(asString(5), "");
});

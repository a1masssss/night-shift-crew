import assert from "node:assert/strict";
import { test } from "node:test";
import {
  asRecord,
  asRecords,
  asString,
  HttpError,
  isTransient,
  JsonApi,
  type JsonApiOptions,
  REQUEST_TIMEOUT_MS,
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

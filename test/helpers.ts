import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { RequestListener, ServerFactory } from "../src/dashboard.ts";
import type { Fetch } from "../src/http.ts";
import { CrewMemory, LESSON_TAG } from "../src/memory.ts";
import { PLANNER_AGENT_ID } from "../src/roles/planner.ts";
import type { IntervalTimers } from "../src/runlog.ts";

/** A fresh directory that is deleted when the test ends. */
export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "nightshift-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A clock that starts at `start` and moves `stepMs` forward on every read. */
export function fakeClock(start = "2026-12-22T20:00:00.000Z", stepMs = 1000): () => Date {
  let next = Date.parse(start);
  return () => {
    const now = new Date(next);
    next += stepMs;
    return now;
  };
}

/** A lesson a test puts in a memory, and the time the store is to date it. */
export interface LessonSeed {
  /** ISO 8601: what the store reads on its clock when it writes the lesson. */
  readonly at: string;
  readonly content: string;
  /** The tags beside `lesson`. @default none */
  readonly tags?: readonly string[];
}

/**
 * The Planner's memory in a directory, with one lesson written at each of the given times, in the
 * order given. The store dates a record on `Date`, which is faked while the lessons are written.
 */
export async function memoryWith(
  t: TestContext,
  dir: string,
  seeds: readonly LessonSeed[],
): Promise<CrewMemory> {
  const memory = new CrewMemory({ dir, agentId: PLANNER_AGENT_ID });
  t.mock.timers.enable({ apis: ["Date"] });
  for (const [index, seed] of seeds.entries()) {
    t.mock.timers.setTime(Date.parse(seed.at));
    await memory.remember({
      key: `seed-${index}`,
      content: seed.content,
      tags: [LESSON_TAG, ...(seed.tags ?? [])],
      importance: 0.5,
    });
  }
  t.mock.timers.reset();
  return memory;
}

/** Interval timers that fire only when the test calls `tick`. */
export function manualTimers() {
  const intervals = new Map<number, { callback: () => void; ms: number }>();
  let nextHandle = 1;
  const timers: IntervalTimers = {
    setInterval(callback, ms) {
      intervals.set(nextHandle, { callback, ms });
      return nextHandle++;
    },
    clearInterval(handle) {
      intervals.delete(handle as number);
    },
  };
  const tick = () => {
    for (const { callback } of [...intervals.values()]) callback();
  };
  return { timers, intervals, tick };
}

/** What the listener of a fake HTTP server wrote for one request. */
export interface FakeAnswer {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface FakeServerOptions {
  /** Runs when the server is asked to listen, before it says that it does. */
  readonly onListen?: () => void;
  /** The error the server reports in place of listening, such as a port in use. */
  readonly fail?: Error;
}

/**
 * An HTTP server that opens no socket. `calls` is what was asked of it, in order, and `request`
 * hands one request to the listener the server was made with and returns what it wrote.
 */
export function fakeServer(options: FakeServerOptions = {}) {
  const calls: string[] = [];
  let listener: RequestListener | undefined;
  let failed: (error: Error) => void = () => {};
  const createServer: ServerFactory = (handler) => {
    calls.push("create");
    listener = handler;
    return {
      once(_event, onError) {
        failed = onError;
      },
      listen(port, host, listening) {
        calls.push(`listen ${host}:${port}`);
        if (options.fail) return failed(options.fail);
        options.onListen?.();
        listening();
      },
      close(closed) {
        calls.push("close");
        closed();
      },
    };
  };
  const request = (method?: string, url?: string): FakeAnswer => {
    assert.ok(listener, "no server was made");
    let head = { status: 0, headers: {} as Record<string, string> };
    let body: string | undefined;
    listener(
      { method, url },
      {
        writeHead(status, headers) {
          head = { status, headers };
        },
        end(text) {
          body = text;
        },
      },
    );
    assert.ok(body !== undefined, "the listener did not end its answer");
    return { ...head, body };
  };
  return { createServer, calls, request };
}

/** What a fake server answers: a response, or the error a dead connection throws. */
export type FakeReply =
  { readonly status?: number; readonly json?: unknown; readonly text?: string } | Error;

export interface FakeRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  /** The parsed JSON body, when the request has one. */
  readonly body?: unknown;
}

/**
 * A `fetch` that reaches no network. A request is answered by the first route whose key is part
 * of its `METHOD url` line; a list of replies is served in order and its last one repeats. A
 * request no route matches gets a 404.
 */
export function fakeFetch(routes: Record<string, FakeReply | readonly FakeReply[]>) {
  const requests: FakeRequest[] = [];
  const served = new Map<string, number>();
  const next = (key: string): FakeReply => {
    const route = routes[key];
    const replies: readonly FakeReply[] = Array.isArray(route) ? route : [route as FakeReply];
    const index = served.get(key) ?? 0;
    served.set(key, index + 1);
    return replies[Math.min(index, replies.length - 1)] ?? {};
  };
  const fetch: Fetch = async (url, init) => {
    requests.push({
      method: init.method,
      url,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: JSON.parse(init.body) }),
    });
    const line = `${init.method} ${url}`;
    const key = Object.keys(routes).find((route) => line.includes(route));
    const reply = key === undefined ? { status: 404, json: { message: "Not Found" } } : next(key);
    if (reply instanceof Error) throw reply;
    const text = reply.text ?? (reply.json === undefined ? "" : JSON.stringify(reply.json));
    return { status: reply.status ?? 200, text: async () => text };
  };
  return { fetch, requests };
}

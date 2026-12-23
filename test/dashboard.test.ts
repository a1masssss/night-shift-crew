import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  DASHBOARD_HOST,
  DASHBOARD_USAGE,
  type DashboardSource,
  type DashboardStatus,
  dashboardStatus,
  EVENTS_SHOWN,
  handleRequest,
  nodeServer,
  POLL_INTERVAL_MS,
  parsePort,
  readDashboardStatus,
  requestListener,
  runDashboard,
  STATUS_PATH,
} from "../src/dashboard.ts";
import { EXIT_CODES } from "../src/exit-codes.ts";
import type { LedgerEntry, LedgerOutcome } from "../src/ledger.ts";
import type { RunEvent, RunLogEntry, RunLogFields } from "../src/runlog.ts";
import type { RunState } from "../src/runstate.ts";
import { fakeServer } from "./helpers.ts";

const RUN: RunState = {
  runId: "night-1",
  startedAt: "2026-12-22T20:00:00.000Z",
  endAt: "2026-12-23T07:00:00.000Z",
  restarts: 1,
};

const NO_COUNTS = { merged: 0, failed: 0, "needs-human": 0 };

const EMPTY: DashboardStatus = {
  run: null,
  item: null,
  step: null,
  counts: NO_COUNTS,
  events: [],
  ledger: [],
};

/** The `n`th line of the log of `RUN`, one second after the line before it. */
function logged(n: number, event: RunEvent = "heartbeat", fields: RunLogFields = {}): RunLogEntry {
  const ts = new Date(Date.parse(RUN.startedAt) + n * 1000).toISOString();
  return { ts, run: RUN.runId, event, ...fields };
}

function finished(item: string, outcome: LedgerOutcome, more: Partial<LedgerEntry> = {}) {
  return { ts: "2026-12-22T21:00:00.000Z", item, outcome, ...more } satisfies LedgerEntry;
}

/** A run in the middle of the `code` step of `todo-2`, after `todo-1` was merged. */
const IN_FLIGHT: readonly RunLogEntry[] = [
  logged(0, "run.started", { role: "supervisor" }),
  logged(1, "item.started", { item: "todo-1", role: "supervisor" }),
  logged(2, "step.started", { item: "todo-1", role: "planner", detail: { step: "plan" } }),
  logged(3, "item.finished", { item: "todo-1", role: "supervisor" }),
  logged(4, "item.started", { item: "todo-2", role: "supervisor" }),
  logged(5, "step.started", { item: "todo-2", role: "planner", detail: { step: "plan" } }),
  logged(6, "step.started", { item: "todo-2", role: "coder", detail: { step: "code" } }),
];

const LEDGER: readonly LedgerEntry[] = [
  finished("todo-1", "merged", { title: "Handle the empty list", pr: "https://example.test/pr/1" }),
  finished("todo-3", "failed", { reason: "tests failed" }),
  finished("sonar-1", "merged"),
  finished("todo-4", "needs-human", { reason: "time budget exceeded" }),
];

interface SourceData {
  readonly run?: RunState;
  readonly events?: readonly RunLogEntry[];
  readonly ledger?: readonly LedgerEntry[];
}

/**
 * A source of the three read functions and nothing else. `calls` names every property that was
 * reached for, so that a handler that looked for anything but a read function shows up in it.
 */
function spySource(data: SourceData = {}) {
  const calls: string[] = [];
  const logsRead: string[] = [];
  const reads: DashboardSource = Object.freeze({
    run: () => data.run,
    events: (runId: string) => {
      logsRead.push(runId);
      return data.events ?? [];
    },
    ledger: () => data.ledger ?? [],
  });
  const source = new Proxy(reads, {
    get(target, key, receiver) {
      calls.push(String(key));
      return Reflect.get(target, key, receiver);
    },
  });
  return { source, calls, logsRead };
}

function get(url: string, source: DashboardSource = spySource().source) {
  return handleRequest({ method: "GET", url }, source);
}

test("a run in flight gives its run, item and step, and every key of the status", () => {
  const status = dashboardStatus({ run: RUN, events: IN_FLIGHT, ledger: LEDGER });

  assert.deepEqual(status.run, RUN);
  assert.equal(status.item, "todo-2");
  assert.equal(status.step, "code");
  assert.deepEqual(status.events, IN_FLIGHT);
  assert.deepEqual(status.ledger, LEDGER);
  assert.deepEqual(Object.keys(status), ["run", "item", "step", "counts", "events", "ledger"]);
});

test("between items there is no item and no step, and a new item has no step yet", () => {
  const between = dashboardStatus({ run: RUN, events: IN_FLIGHT.slice(0, 4) });
  const started = dashboardStatus({ run: RUN, events: IN_FLIGHT.slice(0, 5) });

  assert.deepEqual([between.item, between.step], [null, null]);
  assert.deepEqual([started.item, started.step], ["todo-2", null]);
});

test("the counts are the entries of the ledger by outcome", () => {
  const status = dashboardStatus({ run: RUN, events: [], ledger: LEDGER });

  assert.deepEqual(status.counts, { merged: 2, failed: 1, "needs-human": 1 });
  // Without a run too: the ledger holds every night.
  assert.deepEqual(dashboardStatus({ ledger: LEDGER }).counts, status.counts);
});

test("the events are the last 50 of the log, in its order; fewer are all of them", () => {
  const sixty = [
    logged(0, "item.started", { item: "todo-9" }),
    ...Array.from({ length: 59 }, (_, index) => logged(index + 1)),
  ];

  const status = dashboardStatus({ run: RUN, events: sixty });

  assert.equal(EVENTS_SHOWN, 50);
  assert.deepEqual(status.events, sixty.slice(10));
  assert.equal(status.events[0]?.ts, "2026-12-22T20:00:10.000Z");
  assert.equal(status.events.at(-1)?.ts, "2026-12-22T20:00:59.000Z");
  // The item in flight is read from the whole log, not only from the events shown.
  assert.equal(status.item, "todo-9");
  assert.deepEqual(dashboardStatus({ run: RUN, events: sixty.slice(0, 50) }).events.length, 50);
  assert.deepEqual(dashboardStatus({ run: RUN, events: sixty.slice(0, 3) }).events.length, 3);
});

test("without a run in progress the status is nulls and empty collections", () => {
  assert.deepEqual(dashboardStatus({}), EMPTY);
  assert.deepEqual(
    dashboardStatus({ run: undefined, events: undefined, ledger: undefined }),
    EMPTY,
  );
  // Events without a run to belong to are not shown.
  assert.deepEqual(dashboardStatus({ events: IN_FLIGHT }), EMPTY);
  // A run that is over is not in progress; the ledger is still the ledger.
  const over = { ...RUN, finishedAt: "2026-12-23T07:00:05.000Z" };
  assert.deepEqual(dashboardStatus({ run: over, events: IN_FLIGHT, ledger: LEDGER }), {
    ...EMPTY,
    counts: { merged: 2, failed: 1, "needs-human": 1 },
    ledger: LEDGER,
  });
  assert.deepEqual(dashboardStatus({ run: RUN }), { ...EMPTY, run: RUN });
});

test("the status is read through the source, and a log only for a run in progress", () => {
  const live = spySource({ run: RUN, events: IN_FLIGHT, ledger: LEDGER });
  const none = spySource({ events: IN_FLIGHT });
  const over = spySource({ run: { ...RUN, finishedAt: RUN.endAt }, events: IN_FLIGHT });

  assert.deepEqual(
    readDashboardStatus(live.source),
    dashboardStatus({ run: RUN, events: IN_FLIGHT, ledger: LEDGER }),
  );
  assert.deepEqual(live.logsRead, [RUN.runId]);
  assert.deepEqual(readDashboardStatus(none.source), EMPTY);
  assert.deepEqual(readDashboardStatus(over.source), EMPTY);
  assert.deepEqual([...none.logsRead, ...over.logsRead], []);
});

test("GET / is one page that asks /api/status again on an interval and loads nothing else", () => {
  const { source, calls } = spySource({ run: RUN, events: IN_FLIGHT, ledger: LEDGER });

  const page = get("/", source);

  assert.equal(page.status, 200);
  assert.match(String(page.headers["content-type"]), /^text\/html\b/);
  assert.match(page.body, /^<!doctype html>/);
  assert.equal(STATUS_PATH, "/api/status");
  assert.equal(POLL_INTERVAL_MS, 5000);
  assert.ok(page.body.includes('const STATUS_URL = "/api/status";'));
  assert.ok(page.body.includes("const POLL_INTERVAL_MS = 5000;"));
  assert.ok(page.body.includes("setInterval(refresh, POLL_INTERVAL_MS);"));
  for (const id of ["state", "run", "item", "step", "counts", "events", "ledger"]) {
    assert.ok(page.body.includes(` id="${id}"`), id);
  }
  // Inline script and style alone, and text is never written as markup.
  assert.doesNotMatch(page.body, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.doesNotMatch(page.body, /\b(src|href)=|https?:|@import|url\(/);
  // The page is the same whatever the state is: it reads nothing.
  assert.deepEqual(calls, []);
  assert.equal(get("/?from=bookmark").body, page.body);
});

test("GET /api/status is the status as JSON, with exactly its six keys", () => {
  const { source } = spySource({ run: RUN, events: IN_FLIGHT, ledger: LEDGER });
  const built = dashboardStatus({ run: RUN, events: IN_FLIGHT, ledger: LEDGER });

  const answer = get("/api/status", source);

  assert.equal(answer.status, 200);
  assert.match(String(answer.headers["content-type"]), /^application\/json\b/);
  assert.deepEqual(JSON.parse(answer.body), JSON.parse(JSON.stringify(built)));
  assert.deepEqual(Object.keys(JSON.parse(answer.body)), [
    "run",
    "item",
    "step",
    "counts",
    "events",
    "ledger",
  ]);
  assert.equal(get("/api/status?t=1", source).body, answer.body);
});

test("GET /api/status without any state is 200 with nulls and empty collections", () => {
  const answer = get("/api/status");

  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.body), EMPTY);
});

test("an unknown path is a 404 and a method other than GET a 405, and neither reads", () => {
  const { source, calls } = spySource({ run: RUN, events: IN_FLIGHT, ledger: LEDGER });

  for (const url of ["/nope", "/api", "/api/status/", "/index.html", "", "//", "/API/STATUS"]) {
    const missing = get(url, source);
    assert.equal(missing.status, 404, url);
    assert.equal(missing.body, "Not Found\n");
  }
  assert.equal(handleRequest({ method: "POST", url: "/nope" }, source).status, 404);
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "get", ""]) {
    for (const url of ["/api/status", "/"]) {
      const refused = handleRequest({ method, url }, source);
      assert.equal(refused.status, 405, `${method} ${url}`);
      assert.equal(refused.headers.allow, "GET");
      assert.match(String(refused.headers["content-type"]), /^text\/plain\b/);
      assert.equal(refused.body, "Method Not Allowed\n");
    }
  }
  assert.deepEqual(calls, []);
});

test("a source that throws is a 500 that says nothing of the error", () => {
  const secret = "EACCES: /home/crew/.nightshift/run.json token=ghp_secret";
  const broken = (): never => {
    throw new Error(secret);
  };
  const sources: DashboardSource[] = [
    { ...spySource().source, run: broken },
    { ...spySource({ run: RUN }).source, events: broken },
    { ...spySource({ run: RUN }).source, ledger: broken },
  ];

  for (const source of sources) {
    const answer = get("/api/status", source);
    assert.equal(answer.status, 500);
    assert.match(String(answer.headers["content-type"]), /^text\/plain\b/);
    assert.equal(answer.body, "Internal Server Error\n");
    // The page itself reads nothing, so it is still served.
    assert.equal(get("/", source).status, 200);
  }
});

test("the handlers reach for the read functions of the source and for nothing else", () => {
  const { source, calls } = spySource({ run: RUN, events: IN_FLIGHT, ledger: LEDGER });
  const listener = requestListener(source);
  const written: number[] = [];
  const response = {
    writeHead: (status: number) => void written.push(status),
    end: () => {},
  };

  for (const url of ["/", "/api/status", "/nope"]) {
    listener({ method: "GET", url }, response);
    listener({ method: "POST", url }, response);
  }

  assert.deepEqual(written, [200, 405, 200, 405, 404, 404]);
  assert.deepEqual(calls, ["run", "events", "ledger"]);
  assert.deepEqual(Object.keys(source), ["run", "events", "ledger"]);
  assert.ok(Object.isFrozen(source));
  // What was read is as it was.
  assert.deepEqual(source.run(), RUN);
  assert.equal(source.ledger().length, LEDGER.length);
});

test("the module imports no file system and names no function that writes", () => {
  const path = fileURLToPath(new URL("../src/dashboard.ts", import.meta.url));
  const text = readFileSync(path, "utf8");
  const imported = [...text.matchAll(/^import .* from "(.+)";$/gm)].map((match) => match[1]);

  assert.deepEqual(imported, [
    "node:http",
    "./exit-codes.ts",
    "./ledger.ts",
    "./runlog.ts",
    "./runstate.ts",
    "./status.ts",
    "./supervisor.ts",
  ]);
  assert.doesNotMatch(text, /node:fs|writeFile|appendFile|mkdir|\brm\b|rmSync|unlink|rename/);
  assert.doesNotMatch(text, /\.(save|record|append)\(|process\.env/);
});

/** An element as far as the script of the page uses one. */
class FakeElement {
  textContent = "";
  children: FakeElement[] = [];

  appendChild(child: FakeElement): void {
    this.children.push(child);
  }

  replaceChildren(...children: FakeElement[]): void {
    this.children = children;
  }
}

interface FakeReply {
  readonly ok: boolean;
  readonly status: number;
  readonly json?: unknown;
}

/**
 * Runs the script of the page as a browser would, with the elements the page has an id for, a
 * `fetch` that answers with `reply`, a timer that never fires and a clock that stands still.
 */
function openPage(reply: FakeReply) {
  const page = get("/").body;
  const script = /<script>([\s\S]*)<\/script>/.exec(page)?.[1];
  assert.ok(script);
  const ids = [...page.matchAll(/ id="([a-z]+)"/g)].map((match) => String(match[1]));
  const elements = new Map(ids.map((id) => [id, new FakeElement()]));
  const fetched: string[] = [];
  const intervals: { callback: () => Promise<void>; ms: number }[] = [];
  runInNewContext(script, {
    document: {
      getElementById: (id: string) => elements.get(id),
      createElement: () => new FakeElement(),
    },
    fetch: async (url: string) => {
      fetched.push(url);
      return { ok: reply.ok, status: reply.status, json: async () => reply.json };
    },
    setInterval: (callback: () => Promise<void>, ms: number) =>
      void intervals.push({ callback, ms }),
    Date: class {
      toLocaleTimeString(): string {
        return "20:00:07";
      }
    },
  });
  const text = (id: string) => elements.get(id)?.textContent;
  const rows = (id: string) =>
    (elements.get(id)?.children ?? []).map((tr) => tr.children.map((td) => td.textContent));
  return { fetched, intervals, text, rows };
}

test("the script of the page fetches the status at once and renders every part as text", async () => {
  const markup = '<img src=x onerror="alert(1)">';
  const ledger = [...LEDGER, finished("todo-5", "failed", { title: markup, reason: markup })];
  const status = dashboardStatus({ run: RUN, events: IN_FLIGHT, ledger });
  const page = openPage({ ok: true, status: 200, json: JSON.parse(JSON.stringify(status)) });

  assert.deepEqual(page.fetched, ["/api/status"]);
  assert.deepEqual(
    page.intervals.map((interval) => interval.ms),
    [POLL_INTERVAL_MS],
  );
  // The interval asks again; by the time that answer is rendered, so is the first.
  await page.intervals[0]?.callback();

  assert.deepEqual(page.fetched, ["/api/status", "/api/status"]);
  assert.equal(page.text("state"), "Updated 20:00:07");
  assert.equal(page.text("run"), RUN.runId);
  assert.equal(page.text("started"), RUN.startedAt);
  assert.equal(page.text("ends"), RUN.endAt);
  assert.equal(page.text("item"), "todo-2");
  assert.equal(page.text("step"), "code");
  assert.deepEqual(page.rows("counts"), [
    ["merged", "2"],
    ["failed", "2"],
    ["needs-human", "1"],
  ]);
  assert.equal(page.rows("events").length, IN_FLIGHT.length);
  assert.deepEqual(page.rows("events")[0], [RUN.startedAt, "run.started", "", "supervisor", ""]);
  assert.deepEqual(page.rows("events").at(-1), [
    "2026-12-22T20:00:06.000Z",
    "step.started",
    "todo-2",
    "coder",
    '{"step":"code"}',
  ]);
  assert.equal(page.rows("ledger").length, ledger.length);
  assert.deepEqual(page.rows("ledger")[0], [
    "2026-12-22T21:00:00.000Z",
    "todo-1",
    "merged",
    "Handle the empty list",
    "https://example.test/pr/1",
    "",
  ]);
  assert.deepEqual(page.rows("ledger").at(-1)?.slice(3), [markup, "", markup]);
});

test("the script of the page shows a status without a run, and says when it cannot read one", async () => {
  const empty = openPage({ ok: true, status: 200, json: EMPTY });
  await empty.intervals[0]?.callback();

  for (const id of ["run", "started", "ends", "item", "step"]) {
    assert.equal(empty.text(id), "none", id);
  }
  assert.deepEqual(empty.rows("events"), []);
  assert.deepEqual(empty.rows("ledger"), []);
  assert.deepEqual(empty.rows("counts"), [
    ["merged", "0"],
    ["failed", "0"],
    ["needs-human", "0"],
  ]);

  const failing = openPage({ ok: false, status: 500 });
  await failing.intervals[0]?.callback();

  assert.equal(failing.text("state"), "Cannot read the status: HTTP 500");
  assert.equal(failing.text("run"), "");
});

test("a port is a whole number from 1 to 65535 after --port, and nothing else", () => {
  assert.equal(parsePort(["--port", "8080"]), 8080);
  assert.equal(parsePort(["--port", "1"]), 1);
  assert.equal(parsePort(["--port", "65535"]), 65_535);

  for (const args of [
    [],
    ["--port"],
    ["--port", ""],
    ["--port", "0"],
    ["--port", "65536"],
    ["--port", "99999"],
    ["--port", "100000"],
    ["--port", "abc"],
    ["--port", "80.5"],
    ["--port", "-80"],
    ["--port", "+80"],
    ["--port", "080"],
    ["--port", "8e3"],
    ["--port", " 80"],
    ["--port", "0x50"],
    ["--port", "8080", "extra"],
    ["--port=8080"],
    ["8080"],
    ["-p", "8080"],
    ["--host", "0.0.0.0", "--port", "8080"],
  ]) {
    assert.equal(parsePort(args), undefined, JSON.stringify(args));
  }
});

/** Runs the dashboard on a fake server until `stop` is aborted, and keeps what it printed. */
function serve(
  args: readonly string[],
  server = fakeServer(),
  onOut: () => void = () => {},
  stop = new AbortController(),
) {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = runDashboard({
    args,
    source: spySource({ run: RUN, events: IN_FLIGHT, ledger: LEDGER }).source,
    out: (line) => {
      out.push(line);
      onOut();
    },
    err: (line) => void err.push(line),
    stop: stop.signal,
    createServer: server.createServer,
  });
  return { exitCode, out, err, stop, server };
}

test("the server listens on 127.0.0.1 and the port, prints the URL once and closes on a stop", async () => {
  const statuses: number[] = [];
  const headers: Record<string, string>[] = [];
  const running = serve(["--port", "8080"], fakeServer(), () => {
    // The URL is out: the server answers, and the stop comes while it waits for one.
    for (const url of ["/", "/api/status", "/nope"]) {
      const answer = running.server.request("GET", url);
      statuses.push(answer.status);
      headers.push(answer.headers);
    }
    statuses.push(running.server.request("POST", "/api/status").status);
    statuses.push(running.server.request().status);
    queueMicrotask(() => running.stop.abort());
  });

  assert.equal(await running.exitCode, EXIT_CODES.OK);

  assert.equal(DASHBOARD_HOST, "127.0.0.1");
  assert.deepEqual(running.server.calls, ["create", "listen 127.0.0.1:8080", "close"]);
  assert.deepEqual(running.out, ["Dashboard: http://127.0.0.1:8080/ (read-only; Ctrl+C stops it)"]);
  assert.deepEqual(running.err, []);
  assert.deepEqual(statuses, [200, 200, 404, 405, 404]);
  assert.match(String(headers[0]?.["content-type"]), /^text\/html\b/);
  assert.match(String(headers[1]?.["content-type"]), /^application\/json\b/);
  for (const sent of headers) {
    assert.equal(sent["cache-control"], "no-store");
    assert.equal(sent["x-content-type-options"], "nosniff");
    assert.match(String(sent["content-security-policy"]), /^default-src 'none';/);
  }
});

test("a stop asked for before the server listens closes it as soon as it does", async () => {
  const stop = new AbortController();
  const server = fakeServer({ onListen: () => stop.abort() });
  const running = serve(["--port", "65535"], server, undefined, stop);

  assert.equal(await running.exitCode, EXIT_CODES.OK);

  assert.deepEqual(server.calls, ["create", "listen 127.0.0.1:65535", "close"]);
  assert.equal(running.out.length, 1);
});

test("without a usable port the usage is printed, the exit code is the one of usage and no server is made", async () => {
  for (const args of [[], ["--port"], ["--port", "0"], ["--port", "65536"], ["--port", "abc"]]) {
    const refused = serve(args);

    assert.equal(await refused.exitCode, EXIT_CODES.USAGE, JSON.stringify(args));
    assert.deepEqual(refused.err, [DASHBOARD_USAGE]);
    assert.deepEqual(refused.out, []);
    assert.deepEqual(refused.server.calls, []);
  }
  const fraction = serve(["--port", "80.5"]);
  assert.equal(await fraction.exitCode, EXIT_CODES.USAGE);
  assert.deepEqual(fraction.server.calls, []);
  assert.equal(DASHBOARD_USAGE, "Usage: npm run nightshift -- dashboard --port <1-65535>");
});

test("a port that cannot be listened on is an error, and no URL is printed", async () => {
  const inUse = new Error("listen EADDRINUSE: address already in use 127.0.0.1:8080");
  const running = serve(["--port", "8080"], fakeServer({ fail: inUse }));

  await assert.rejects(running.exitCode, inUse);

  assert.deepEqual(running.server.calls, ["create", "listen 127.0.0.1:8080"]);
  assert.deepEqual(running.out, []);
});

test("the server of node:http is made without opening a socket", () => {
  const server = nodeServer(requestListener(spySource().source)) as Server;

  assert.equal(server.listening, false);
  assert.equal(server.address(), null);
});

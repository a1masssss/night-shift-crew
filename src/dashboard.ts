import { createServer } from "node:http";
import type { LedgerEntry, LedgerOutcome } from "./ledger.ts";
import type { RunLogEntry } from "./runlog.ts";
import type { RunState } from "./runstate.ts";
import { countOutcomes } from "./status.ts";
import { Activity } from "./supervisor.ts";

export const DASHBOARD_OK = 0;
export const DASHBOARD_FAILED = 1;

/** The only address the dashboard listens on: this machine, never the network. */
export const DASHBOARD_HOST = "127.0.0.1";

/** The flag that names the port. It has no default. */
export const PORT_FLAG = "--port";
export const MAX_PORT = 65_535;

export const DASHBOARD_USAGE = `Usage: npm run nightshift -- dashboard ${PORT_FLAG} <1-${MAX_PORT}>`;

/** The route of the status as JSON; the page is at `/`. */
export const STATUS_PATH = "/api/status";

/** How often the page asks for the status again. */
export const POLL_INTERVAL_MS = 5000;

/** How many run log events the status carries: the last ones, in the order of the log. */
export const EVENTS_SHOWN = 50;

/** Where the dashboard reads from. It is given read functions alone, so it cannot write state. */
export interface DashboardSource {
  /** The run on disk, when there is one. */
  readonly run: () => RunState | undefined;
  /** The lines of a run's log, oldest first; none when the run has no log. */
  readonly events: (runId: string) => readonly RunLogEntry[];
  /** Every ledger entry, oldest first. */
  readonly ledger: () => readonly LedgerEntry[];
}

/** What a status is built from. Whatever is missing counts as not there. */
export interface DashboardInput {
  readonly run?: RunState | undefined;
  /** The lines of that run's log. */
  readonly events?: readonly RunLogEntry[] | undefined;
  readonly ledger?: readonly LedgerEntry[] | undefined;
}

/** The body of `GET /api/status`: every key is always there, and what is unknown is null. */
export interface DashboardStatus {
  /** The run in progress; null when there is none or the last one is over. */
  readonly run: RunState | null;
  /** The item in flight and the step it last started. */
  readonly item: string | null;
  readonly step: string | null;
  /** The items of the ledger, by outcome. */
  readonly counts: Readonly<Record<LedgerOutcome, number>>;
  /** The last `EVENTS_SHOWN` events of the run's log, oldest first. */
  readonly events: readonly RunLogEntry[];
  readonly ledger: readonly LedgerEntry[];
}

/** The run, when it is still in progress. */
function inProgress(run: RunState | undefined): RunState | undefined {
  return run?.finishedAt === undefined ? run : undefined;
}

/** The item in flight and its step, as the events of the log leave them. */
function inFlight(events: readonly RunLogEntry[]): Pick<DashboardStatus, "item" | "step"> {
  const activity = new Activity();
  for (const entry of events) activity.observe(entry.event, entry);
  const { item, step } = activity.detail();
  return {
    item: typeof item === "string" ? item : null,
    step: typeof step === "string" ? step : null,
  };
}

/** The status of a run, its log and the ledger. The events of a run that is over are left out. */
export function dashboardStatus(input: DashboardInput): DashboardStatus {
  const run = inProgress(input.run);
  const events = run ? (input.events ?? []) : [];
  const ledger = input.ledger ?? [];
  return {
    run: run ?? null,
    ...inFlight(events),
    counts: countOutcomes(ledger),
    events: events.slice(-EVENTS_SHOWN),
    ledger,
  };
}

/** The status of what the source reads now. A log is read only for a run in progress. */
export function readDashboardStatus(source: DashboardSource): DashboardStatus {
  const run = inProgress(source.run());
  return dashboardStatus({
    run,
    events: run ? source.events(run.runId) : [],
    ledger: source.ledger(),
  });
}

/** The port `--port <n>` names, or undefined when the arguments are anything else. */
export function parsePort(args: readonly string[]): number | undefined {
  const [flag, value = "", ...rest] = args;
  if (flag !== PORT_FLAG || rest.length > 0 || !/^[1-9]\d{0,4}$/.test(value)) return undefined;
  const port = Number(value);
  return port <= MAX_PORT ? port : undefined;
}

const PAGE_STYLE = `
body { font: 14px/1.45 system-ui, sans-serif; margin: 1.5rem; color: #1b1f24; background: #fff; }
h1 { font-size: 1.4rem; margin: 0 0 0.25rem; }
h2 { font-size: 1.05rem; margin: 1.5rem 0 0.5rem; }
#state { color: #57606a; margin: 0 0 1rem; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 1rem; margin: 0; }
dt { color: #57606a; }
dd { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; vertical-align: top; padding: 0.25rem 0.75rem 0.25rem 0; }
th { color: #57606a; font-weight: 600; border-bottom: 1px solid #d0d7de; }
td { border-bottom: 1px solid #eaeef2; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
@media (prefers-color-scheme: dark) {
  body { color: #e6edf3; background: #0d1117; }
  #state, dt, th { color: #8b949e; }
  th { border-bottom-color: #30363d; }
  td { border-bottom-color: #21262d; }
}
`;

/** The script of the page. Every value is written with `textContent`, never as markup. */
const PAGE_SCRIPT = `
"use strict";
const STATUS_URL = ${JSON.stringify(STATUS_PATH)};
const POLL_INTERVAL_MS = ${POLL_INTERVAL_MS};
const EVENT_FIELDS = ["ts", "event", "item", "role", "detail"];
const LEDGER_FIELDS = ["ts", "item", "outcome", "title", "pr", "reason"];

function show(value) {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function setText(id, value) {
  document.getElementById(id).textContent = show(value) || "none";
}

function row(cells) {
  const tr = document.createElement("tr");
  for (const cell of cells) {
    const td = document.createElement("td");
    td.textContent = show(cell);
    tr.appendChild(td);
  }
  return tr;
}

function fill(id, rows) {
  document.getElementById(id).replaceChildren(...rows.map(row));
}

function pick(fields) {
  return (entry) => fields.map((field) => entry[field]);
}

function render(status) {
  const run = status.run;
  setText("run", run && run.runId);
  setText("started", run && run.startedAt);
  setText("ends", run && run.endAt);
  setText("item", status.item);
  setText("step", status.step);
  fill("counts", Object.entries(status.counts));
  fill("events", status.events.map(pick(EVENT_FIELDS)));
  fill("ledger", status.ledger.map(pick(LEDGER_FIELDS)));
}

async function refresh() {
  try {
    const response = await fetch(STATUS_URL, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    render(await response.json());
    setText("state", "Updated " + new Date().toLocaleTimeString());
  } catch (error) {
    setText("state", "Cannot read the status: " + error.message);
  }
}

refresh();
setInterval(refresh, POLL_INTERVAL_MS);
`;

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Night Shift Crew</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<h1>Night Shift Crew</h1>
<p id="state">Loading</p>
<dl>
<dt>Run</dt><dd id="run">none</dd>
<dt>Started</dt><dd id="started">none</dd>
<dt>Ends</dt><dd id="ends">none</dd>
<dt>Item</dt><dd id="item">none</dd>
<dt>Step</dt><dd id="step">none</dd>
</dl>
<h2>Counts by outcome</h2>
<table>
<thead><tr><th>Outcome</th><th>Items</th></tr></thead>
<tbody id="counts"></tbody>
</table>
<h2>Last ${EVENTS_SHOWN} events</h2>
<table>
<thead><tr><th>Time</th><th>Event</th><th>Item</th><th>Role</th><th>Detail</th></tr></thead>
<tbody id="events"></tbody>
</table>
<h2>Ledger</h2>
<table>
<thead><tr><th>Time</th><th>Item</th><th>Outcome</th><th>Title</th><th>Pull request</th><th>Reason</th></tr></thead>
<tbody id="ledger"></tbody>
</table>
<script>${PAGE_SCRIPT}</script>
</body>
</html>
`;

/** A request as the handler reads it: nothing but its method and its URL. */
export interface DashboardRequest {
  readonly method: string;
  readonly url: string;
}

export interface DashboardResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const TEXT_TYPE = "text/plain; charset=utf-8";

function reply(status: number, contentType: string, body: string): DashboardResponse {
  return { status, headers: { "content-type": contentType }, body };
}

const NOT_FOUND = reply(404, TEXT_TYPE, "Not Found\n");
/** Said without the reason: an error may quote a path or the text of a file. */
const FAILED = reply(500, TEXT_TYPE, "Internal Server Error\n");
const NOT_ALLOWED: DashboardResponse = {
  status: 405,
  headers: { "content-type": TEXT_TYPE, allow: "GET" },
  body: "Method Not Allowed\n",
};

type Route = (source: DashboardSource) => DashboardResponse;

const ROUTES: ReadonlyMap<string, Route> = new Map<string, Route>([
  ["/", () => reply(200, "text/html; charset=utf-8", PAGE)],
  [
    STATUS_PATH,
    (source) =>
      reply(200, "application/json; charset=utf-8", JSON.stringify(readDashboardStatus(source))),
  ],
]);

/** The path of a request URL, without its query. */
function pathOf(url: string): string {
  const query = url.indexOf("?");
  return query < 0 ? url : url.slice(0, query);
}

/**
 * Answers one request: the page at `/` and the status at `STATUS_PATH`, to a GET alone. Any other
 * path is a 404, any other method a 405, and a source that cannot be read a 500 that says no more.
 */
export function handleRequest(
  request: DashboardRequest,
  source: DashboardSource,
): DashboardResponse {
  const route = ROUTES.get(pathOf(request.url));
  if (!route) return NOT_FOUND;
  if (request.method !== "GET") return NOT_ALLOWED;
  try {
    return route(source);
  } catch {
    return FAILED;
  }
}

/** Sent with every answer: nothing is cached, and the page loads nothing from elsewhere. */
const FIXED_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "connect-src 'self'; base-uri 'none'; form-action 'none'",
};

/** The part of an incoming `node:http` request the dashboard reads. */
export interface IncomingRequest {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
}

/** The part of a `node:http` response the dashboard writes. */
export interface ResponseWriter {
  writeHead(status: number, headers: Record<string, string>): unknown;
  end(body: string): unknown;
}

export type RequestListener = (request: IncomingRequest, response: ResponseWriter) => void;

/** The listener of the server: one request in, one whole answer out. */
export function requestListener(source: DashboardSource): RequestListener {
  return (request, response) => {
    const answer = handleRequest({ method: request.method ?? "", url: request.url ?? "" }, source);
    response.writeHead(answer.status, { ...FIXED_HEADERS, ...answer.headers });
    response.end(answer.body);
  };
}

/** The part of a `node:http` server the dashboard uses; tests pass a fake. */
export interface DashboardServer {
  once(event: "error", listener: (error: Error) => void): unknown;
  listen(port: number, host: string, listening: () => void): unknown;
  close(closed: () => void): unknown;
}

export type ServerFactory = (listener: RequestListener) => DashboardServer;

/** A `node:http` server that answers with the listener. It opens no socket until it listens. */
export const nodeServer: ServerFactory = (listener) => createServer(listener);

export interface DashboardOptions {
  /** What followed the command: `--port <n>`. */
  readonly args: readonly string[];
  readonly source: DashboardSource;
  /** Prints one line to standard output. */
  readonly out: (line: string) => void;
  /** Prints one line to standard error. */
  readonly err: (line: string) => void;
  /** Fires when the server is to stop. */
  readonly stop: AbortSignal;
  readonly createServer: ServerFactory;
}

/** Resolves once the server listens on the port of this machine alone; rejects when it cannot. */
function listening(server: DashboardServer, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, DASHBOARD_HOST, resolve);
  });
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function closed(server: DashboardServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * `dashboard --port <n>`: serves the page and the status on `127.0.0.1` until asked to stop, and
 * returns the exit code. It prints the URL once. Without a port from 1 to 65535 it prints the
 * usage and makes no server: `DASHBOARD_FAILED`.
 */
export async function runDashboard(options: DashboardOptions): Promise<number> {
  const port = parsePort(options.args);
  if (port === undefined) {
    options.err(DASHBOARD_USAGE);
    return DASHBOARD_FAILED;
  }
  const server = options.createServer(requestListener(options.source));
  await listening(server, port);
  options.out(`Dashboard: http://${DASHBOARD_HOST}:${port}/ (read-only; Ctrl+C stops it)`);
  await aborted(options.stop);
  await closed(server);
  return DASHBOARD_OK;
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { type BackoffOptions, backoffDelay } from "../src/backoff.ts";
import { DEFAULT_LIMITS } from "../src/config.ts";
import { GATE_POLL_BACKOFF } from "../src/gatekeeper.ts";
import { DEFAULT_HTTP_BACKOFF_MS, DEFAULT_HTTP_RETRIES, HTTP_BACKOFF } from "../src/http.ts";
import {
  DEFAULT_TIRION_BACKOFF_MS,
  DEFAULT_TIRION_RETRIES,
  TIRION_BACKOFF,
} from "../src/tirion.ts";

const NO_CAP = Number.POSITIVE_INFINITY;

/** The readings of the gate in its time limit, one every poll interval. */
const GATE_POLLS = (DEFAULT_LIMITS.gateTimeoutMinutes * 60) / DEFAULT_LIMITS.gatePollSeconds;

interface BackoffCase {
  readonly name: string;
  readonly options: BackoffOptions;
  /** The waits of attempt 0, 1, 2 and so on. */
  readonly delays: readonly number[];
}

const CASES: readonly BackoffCase[] = [
  {
    name: "attempt 0 waits the base",
    options: { base: 250, factor: 3, cap: NO_CAP },
    delays: [250],
  },
  {
    name: "each later attempt waits the factor times longer",
    options: { base: 100, factor: 2, cap: 10_000 },
    delays: [100, 200, 400, 800],
  },
  {
    name: "a wait that lands on the cap stays there",
    options: { base: 100, factor: 2, cap: 400 },
    delays: [100, 200, 400, 400, 400],
  },
  {
    name: "a wait that would pass the cap is cut to it",
    options: { base: 100, factor: 3, cap: 500 },
    delays: [100, 300, 500, 500, 500],
  },
  {
    name: "a factor of 1 waits the same every time",
    options: { base: 70, factor: 1, cap: NO_CAP },
    delays: [70, 70, 70, 70],
  },
  {
    name: "no cap lets the wait grow on",
    options: { base: 1, factor: 10, cap: NO_CAP },
    delays: [1, 10, 100, 1000, 10_000, 100_000, 1_000_000],
  },
  {
    name: "the HTTP client doubles its wait over its retries",
    options: { base: DEFAULT_HTTP_BACKOFF_MS, ...HTTP_BACKOFF },
    delays: [1000, 2000].slice(0, DEFAULT_HTTP_RETRIES),
  },
  {
    name: "the Tirion worker doubles its wait over its retries",
    options: { base: DEFAULT_TIRION_BACKOFF_MS, ...TIRION_BACKOFF },
    delays: [30_000, 60_000, 120_000].slice(0, DEFAULT_TIRION_RETRIES),
  },
  {
    name: "the gate is read at the same interval until its time limit",
    options: { base: DEFAULT_LIMITS.gatePollSeconds * 1000, ...GATE_POLL_BACKOFF },
    delays: new Array<number>(GATE_POLLS).fill(30_000),
  },
];

for (const { name, options, delays } of CASES) {
  test(`backoff: ${name}`, () => {
    const waits = () => delays.map((_, attempt) => backoffDelay(options, attempt));

    assert.deepEqual(waits(), delays);
    // No jitter: the same input gives the same waits again.
    assert.deepEqual(waits(), waits());
  });
}

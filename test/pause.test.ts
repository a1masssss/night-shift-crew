import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  type HoldOptions,
  holdWhilePaused,
  PAUSE_FILE,
  PAUSE_POLL_INTERVAL_MS,
  pauseFileCheck,
} from "../src/pause.ts";
import { tempDir } from "./helpers.ts";

/**
 * A hold on fakes. `looks` is what each look at the pause file finds, and its last entry repeats.
 * Everything the hold does is noted in `trace`, in order.
 */
function setup(looks: readonly boolean[], options: Partial<HoldOptions> = {}) {
  const trace: string[] = [];
  let looked = 0;
  const hold = () =>
    holdWhilePaused({
      paused: () => {
        const there = looks[Math.min(looked, looks.length - 1)] ?? false;
        looked += 1;
        return there;
      },
      open: () => true,
      sleep: async (ms) => void trace.push(`sleep ${ms}`),
      log: (event) => void trace.push(event),
      ...options,
    });
  return { hold, trace, looks: () => looked };
}

test("without a pause file the hold returns at once: no event, no sleep", async () => {
  const { hold, trace, looks } = setup([false]);

  assert.equal(await hold(), false);
  assert.deepEqual(trace, []);
  assert.equal(looks(), 1);
});

test("a pause file holds the crew until it is gone, with one event at each end", async () => {
  const { hold, trace, looks } = setup([true, true, true, false], { pollIntervalMs: 20 });

  assert.equal(await hold(), true);
  // One sleep for each look that found the file, however many there are.
  assert.deepEqual(trace, ["run.paused", "sleep 20", "sleep 20", "sleep 20", "run.unpaused"]);
  assert.equal(looks(), 4);
});

test("a held crew looks for the pause file every 5 seconds", async () => {
  const { hold, trace } = setup([true, false]);

  await hold();

  assert.equal(PAUSE_POLL_INTERVAL_MS, 5000);
  assert.deepEqual(trace, ["run.paused", "sleep 5000", "run.unpaused"]);
});

test("a hold ends when work may no longer start, with the pause file still there", async () => {
  let open = true;
  const fixture = setup([true], {
    open: () => open,
    sleep: async () => {
      fixture.trace.push("sleep");
      open = fixture.trace.length < 3;
    },
  });

  assert.equal(await fixture.hold(), true);
  // The file was not removed: nothing says the crew was let go.
  assert.deepEqual(fixture.trace, ["run.paused", "sleep", "sleep"]);
});

test("the pause file is PAUSE in the state directory, and only its existence counts", (t) => {
  const dir = tempDir(t);
  const path = join(dir, PAUSE_FILE);
  const paused = pauseFileCheck(dir);

  assert.equal(PAUSE_FILE, "PAUSE");
  assert.equal(paused(), false);
  // Looking for the file does not create it.
  assert.deepEqual(readdirSync(dir), []);

  writeFileSync(path, "");
  assert.equal(paused(), true);
  writeFileSync(path, "back at nine");
  assert.equal(paused(), true);
  // And it neither deletes nor changes it.
  assert.equal(readFileSync(path, "utf8"), "back at nine");

  rmSync(path);
  assert.equal(paused(), false);
});

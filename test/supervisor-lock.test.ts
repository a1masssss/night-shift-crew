import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireLock,
  LOCK_FILE,
  type LockOptions,
  processCheck,
  releaseLock,
} from "../src/supervisor-lock.ts";
import { tempDir } from "./helpers.ts";

const OWN_PID = 4242;
const OTHER_PID = 1717;
const STARTED_AT = "2026-12-22T20:00:00.000Z";
const EARLIER = "2026-12-22T19:00:00.000Z";

const OWN_LOCK = `{"pid":${OWN_PID},"startedAt":"${STARTED_AT}"}\n`;
const OTHER_LOCK = `{"pid":${OTHER_PID},"startedAt":"${EARLIER}"}\n`;

/**
 * A lock in a state directory that does not exist yet, on a fixed clock and a fake process check
 * that notes every pid it is asked about. `alive` lists the pids that are running.
 */
function setup(t: TestContext, alive: readonly number[] = []) {
  const stateDir = join(tempDir(t), ".nightshift");
  const path = join(stateDir, LOCK_FILE);
  const asked: number[] = [];
  const options: LockOptions = {
    path,
    pid: OWN_PID,
    now: () => new Date(STARTED_AT),
    isAlive: (pid) => {
      asked.push(pid);
      return alive.includes(pid);
    },
  };
  /** Puts a lock file there, as an earlier supervisor or an operator left it. */
  const leave = (text: string) => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path, text);
  };
  return { stateDir, path, options, asked, leave, text: () => readFileSync(path, "utf8") };
}

/** An error of a system call, as `process.kill` throws it. */
function systemError(code: string): Error {
  return Object.assign(new Error(`kill ${code}`), { code });
}

test("the lock is supervisor.lock in the state directory", () => {
  assert.equal(LOCK_FILE, "supervisor.lock");
});

test("without a lock the start takes it: the pid and the start time, in a new directory", (t) => {
  const { stateDir, path, options, asked, text } = setup(t);

  const result = acquireLock(options);

  assert.deepEqual(result, {
    status: "acquired",
    holder: { pid: OWN_PID, startedAt: STARTED_AT },
  });
  assert.equal(text(), OWN_LOCK);
  assert.deepEqual(JSON.parse(text()), { pid: OWN_PID, startedAt: STARTED_AT });
  assert.deepEqual(readdirSync(stateDir), [LOCK_FILE]);
  // Nobody held it: no process was looked for.
  assert.deepEqual(asked, []);
  assert.ok(existsSync(path));
});

test("a lock whose process is alive is held: the message names it, and the file stays as it is", (t) => {
  const { stateDir, path, options, asked, leave, text } = setup(t, [OTHER_PID]);
  leave(OTHER_LOCK);

  const result = acquireLock(options);

  assert.equal(result.status, "held");
  assert.ok(result.status === "held");
  assert.deepEqual(result.holder, { pid: OTHER_PID, startedAt: EARLIER });
  assert.ok(result.message.includes(`pid ${OTHER_PID}`));
  assert.ok(result.message.includes(EARLIER));
  assert.ok(result.message.includes(path));
  assert.equal(text(), OTHER_LOCK);
  assert.deepEqual(readdirSync(stateDir), [LOCK_FILE]);
  assert.deepEqual(asked, [OTHER_PID]);
});

test("of two supervisors that start together only the first gets the lock", (t) => {
  const { options, text } = setup(t, [OWN_PID, OTHER_PID]);

  const first = acquireLock(options);
  const second = acquireLock({ ...options, pid: OTHER_PID });

  assert.equal(first.status, "acquired");
  assert.equal(second.status, "held");
  assert.equal(text(), OWN_LOCK);
});

test("a lock whose process is dead is taken over, and the result names the supervisor it was", (t) => {
  const { stateDir, options, asked, leave, text } = setup(t);
  leave(OTHER_LOCK);

  const result = acquireLock(options);

  assert.deepEqual(result, {
    status: "recovered",
    holder: { pid: OWN_PID, startedAt: STARTED_AT },
    previous: { pid: OTHER_PID, startedAt: EARLIER },
  });
  assert.equal(text(), OWN_LOCK);
  // Replaced in one step, with no temporary file left.
  assert.deepEqual(readdirSync(stateDir), [LOCK_FILE]);
  assert.deepEqual(asked, [OTHER_PID]);
});

test("a lock with the pid of this process is stale, whatever the process check says", (t) => {
  const { options, asked, leave, text } = setup(t, [OWN_PID]);
  leave(`{"pid":${OWN_PID},"startedAt":"${EARLIER}"}\n`);

  const result = acquireLock(options);

  assert.equal(result.status, "recovered");
  assert.ok(result.status === "recovered");
  assert.deepEqual(result.previous, { pid: OWN_PID, startedAt: EARLIER });
  assert.equal(text(), OWN_LOCK);
  // It cannot be another live process: nothing was asked.
  assert.deepEqual(asked, []);
});

test("a file that is not a lock is held, named in the message and not modified", (t) => {
  const notLocks = [
    "",
    "not json",
    "[]",
    "null",
    `{"pid":"${OTHER_PID}","startedAt":"${EARLIER}"}`,
    `{"pid":0,"startedAt":"${EARLIER}"}`,
    `{"pid":-${OTHER_PID},"startedAt":"${EARLIER}"}`,
    `{"pid":1.5,"startedAt":"${EARLIER}"}`,
    `{"pid":${OTHER_PID}}`,
    `{"pid":${OTHER_PID},"startedAt":7}`,
    `{"pid":${OTHER_PID},"startedAt":"yesterday"}`,
  ];
  for (const content of notLocks) {
    const { path, options, asked, leave, text } = setup(t);
    leave(content);

    const result = acquireLock(options);

    assert.equal(result.status, "held", content);
    assert.ok(result.status === "held");
    assert.equal(result.holder, undefined);
    assert.ok(result.message.includes(path));
    assert.match(result.message, /delete the file by hand/);
    assert.equal(text(), content);
    // What cannot be proven dead is not taken over, and no pid was there to ask about.
    assert.deepEqual(asked, []);
    // Nor is it this supervisor's to remove.
    assert.equal(releaseLock(options), false);
    assert.equal(text(), content);
  }
});

test("a lock file that cannot be created for another reason is an error", (t) => {
  const { stateDir, options } = setup(t);
  // No file system takes a name this long.
  const path = join(stateDir, "x".repeat(300));

  assert.throws(() => acquireLock({ ...options, path }), { code: "ENAMETOOLONG" });
});

test("a clean exit removes the lock of this supervisor", (t) => {
  const { stateDir, path, options } = setup(t);
  acquireLock(options);

  assert.equal(releaseLock({ path, pid: OWN_PID }), true);

  assert.deepEqual(readdirSync(stateDir), []);
});

test("a lock of another pid is not removed, and a missing one is no error", (t) => {
  const { path, options, leave, text } = setup(t);

  // Neither the file nor its directory is there.
  assert.equal(releaseLock(options), false);

  leave(OTHER_LOCK);
  assert.equal(releaseLock({ path, pid: OWN_PID }), false);
  assert.equal(text(), OTHER_LOCK);
});

test("a process is alive when signal 0 reaches it, or may not be sent to it", () => {
  const probes: [number, number][] = [];
  const reached = processCheck((pid, signal) => void probes.push([pid, signal]));
  const notAllowed = processCheck(() => {
    throw systemError("EPERM");
  });

  assert.equal(reached(OTHER_PID), true);
  // Signal 0 sends nothing: the process is only looked for.
  assert.deepEqual(probes, [[OTHER_PID, 0]]);
  assert.equal(notAllowed(OTHER_PID), true);
});

test("a process is dead only when there is none with its pid", () => {
  const gone = processCheck(() => {
    throw systemError("ESRCH");
  });
  const unknown = processCheck(() => {
    throw new Error("no code");
  });

  assert.equal(gone(OTHER_PID), false);
  // Not proof that it is gone: the lock is not taken over.
  assert.equal(unknown(OTHER_PID), true);
});

test("the process check of production finds this very process alive", () => {
  assert.equal(processCheck()(process.pid), true);
});

test("the state directory is git-ignored: the lock does not make the checkout dirty", () => {
  const ignored = readFileSync(fileURLToPath(new URL("../.gitignore", import.meta.url)), "utf8");

  assert.ok(ignored.split("\n").includes(".nightshift/"));
});

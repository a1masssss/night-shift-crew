import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CheckpointStore } from "../src/checkpoint.ts";
import {
  type CliContext,
  COMMAND_TABLE,
  COMPLETION_USAGE,
  CONFIG_FLAG,
  DRY_RUN_FLAG,
  JSON_FLAG,
  main,
  USAGE,
} from "../src/cli.ts";
import { completionScript } from "../src/completion.ts";
import { CONFIG_ENV, DEFAULT_CONFIG_PATH } from "../src/config.ts";
import { type Crew, type CrewSetup, statePaths } from "../src/crew.ts";
import { DASHBOARD_USAGE } from "../src/dashboard.ts";
import { NOTHING_TO_TAKE } from "../src/dryrun.ts";
import { EXIT_CODES, type ExitCode } from "../src/exit-codes.ts";
import type { BacklogItem } from "../src/item.ts";
import { Ledger } from "../src/ledger.ts";
import { MEMORY_FLAGS, MEMORY_USAGE } from "../src/memory-command.ts";
import { NO_QUARANTINED, QUARANTINE_USAGE, REASON_FLAG } from "../src/quarantine.ts";
import { RunLog, readRunLog } from "../src/runlog.ts";
import { openRun, type RunState, RunStateStore } from "../src/runstate.ts";
import { TIMELINE_USAGE } from "../src/timeline-command.ts";
import { commandUsage, programUsage } from "../src/usage.ts";
import { VERIFY_LOG_USAGE } from "../src/verify-log.ts";
import type { CommandResult, RunCommand } from "../src/worktree.ts";
import {
  type FakeAnswer,
  fakeClock,
  fakeFetch,
  fakeServer,
  manualTimers,
  memoryWith,
  tempDir,
} from "./helpers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

// Ten in the evening on the local clock, the clock the end time is read on: nine hours to 07:00.
const EVENING = new Date(2026, 11, 22, 22, 0, 0).getTime();
const HOUR = 3_600_000;

const ENV = {
  ANTHROPIC_API_KEY: "model-credential",
  GITHUB_TOKEN: "github-credential",
  SONARQUBE_TOKEN: "sonar-credential",
};

/** The usage of one command, as `<command> --help` prints it. */
function usageOf(command: string): string {
  return String(commandUsage(command, COMMAND_TABLE));
}

/** What a word that is not a command, and is close to none, is answered with on standard error. */
function unknownAnswer(word: string): string {
  return `unknown command: ${word}\n${USAGE}`;
}

const ITEM: BacklogItem = {
  id: "todo-1",
  source: "todo",
  title: "Handle the empty list",
  detail: "",
  priority: 3,
};

interface Scenario {
  readonly env?: Record<string, string>;
  readonly sources?: readonly string[];
  /** The `limits` of the configuration. @default none: every limit has its default */
  readonly limits?: Readonly<Record<string, number>>;
  /** The `sourceLimits` of the configuration. @default none: no source has a limit */
  readonly sourceLimits?: Readonly<Record<string, number>>;
  /** No configuration file is written. */
  readonly noConfig?: boolean;
  /** What a fake workflow run does once it has started. */
  readonly play?: (drain: AbortSignal) => "merged" | "interrupted";
  /** The answer of every git and npm command. */
  readonly command?: CommandResult;
  readonly context?: Partial<CliContext>;
}

/** A crew checkout in a temporary directory, with a fake crew, fake git and a clock only sleeps move. */
function setup(t: TestContext, scenario: Scenario = {}) {
  const dir = tempDir(t);
  if (!scenario.noConfig) {
    const config = {
      target: { repo: "acme/app" },
      sonar: { projectKey: "acme_app" },
      sources: scenario.sources ?? ["todo"],
      ...(scenario.limits ? { limits: scenario.limits } : {}),
      ...(scenario.sourceLimits ? { sourceLimits: scenario.sourceLimits } : {}),
    };
    writeFileSync(join(dir, "nightshift.config.json"), JSON.stringify(config));
  }
  let time = EVENING;
  const now = () => new Date(time);
  const out: string[] = [];
  const err: string[] = [];
  const commands: string[] = [];
  const exits: number[] = [];
  const setups: CrewSetup[] = [];
  const baselines: string[] = [];
  const reported: RunState[] = [];
  const deleted: string[] = [];
  const signals = new EventEmitter();
  let disposed = 0;

  const fakeCrew = (crewSetup: CrewSetup): Crew => {
    setups.push(crewSetup);
    const paths = statePaths(crewSetup.stateDir);
    const ledger = new Ledger({ path: paths.ledger, now });
    return {
      scout: { backlog: async () => ({ items: [ITEM], failures: [] }) },
      ledger,
      checkpoints: new CheckpointStore({ dir: paths.checkpoints, now }),
      runItem: async (item, drain) => {
        crewSetup.log("item.started", { item: item.id, role: "supervisor" });
        crewSetup.log("step.started", { item: item.id, role: "coder", detail: { step: "code" } });
        if ((scenario.play?.(drain) ?? "merged") === "interrupted") {
          return { status: "interrupted", resumed: false };
        }
        const entry = ledger.record({ item: item.id, outcome: "merged" });
        crewSetup.log("item.finished", { item: item.id, role: "supervisor" });
        return { status: "finished", resumed: false, entry };
      },
      reporter: {
        baseline: async (run) => void baselines.push(run.runId),
        write: async (run) => {
          reported.push(run);
          const path = join(crewSetup.reportsDir, "2026-12-23.md");
          crewSetup.log("report.written", { role: "reporter" });
          await crewSetup.publish?.(path, "Add the night shift report of 2026-12-23");
          return path;
        },
      },
      issueComment: async () => {},
      deleteBranch: async (item) => void deleted.push(item.id),
      remember: async () => true,
      dispose: () => {
        disposed += 1;
      },
    };
  };
  const context: CliContext = {
    cwd: dir,
    env: scenario.env ?? ENV,
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    now,
    signals,
    exit: (code) => void exits.push(code),
    createCrew: fakeCrew,
    commandRunner: (root) => async (command, args) => {
      // Without the credential options a command that talks to the remote starts with.
      const plain = args.slice(args.lastIndexOf("-c") + 1).filter((arg) => !arg.includes("="));
      commands.push([root, command, ...plain].join(" "));
      return scenario.command ?? { exitCode: 0, stdout: "main\n", stderr: "" };
    },
    sleep: async (ms) => {
      time += ms;
    },
    timers: manualTimers().timers,
    ...scenario.context,
  };
  const store = new RunStateStore(statePaths(join(dir, ".nightshift")).run);
  const events = (runId: string) =>
    readRunLog(join(dir, "runs", `${runId}.jsonl`)).map((entry) => entry.event);
  return {
    dir,
    context,
    out,
    err,
    commands,
    exits,
    setups,
    baselines,
    reported,
    deleted,
    signals,
    store,
    events,
    now,
    setTime: (value: number) => {
      time = value;
    },
    disposed: () => disposed,
  };
}

test("start works until the end time, closes the run and pushes its report and its log", async (t) => {
  const fixture = setup(t);
  const { context, out, commands, setups, signals, store, events, dir } = fixture;
  const { baselines, reported } = fixture;

  const code = await main(["start"], context);

  assert.equal(code, EXIT_CODES.OK);
  const run = store.load();
  assert.ok(run);
  assert.equal(run.restarts, 0);
  assert.equal(Date.parse(run.endAt), EVENING + 9 * HOUR);
  assert.equal(run.finishedAt, new Date(EVENING + 9 * HOUR).toISOString());
  assert.deepEqual(out, [
    `Run ${run.runId} started; it ends at ${run.endAt}.`,
    `Run ${run.runId} finished; items done in this process: 1.`,
  ]);
  const logged = events(run.runId);
  assert.deepEqual(logged.slice(0, 5), [
    "run.started",
    "backlog.scanned",
    "item.started",
    "step.started",
    "item.finished",
  ]);
  assert.deepEqual(logged.slice(-2), ["report.written", "run.finished"]);
  // The Reporter read the quality as the run started, and was given the run while it was open.
  assert.deepEqual(baselines, [run.runId]);
  const { finishedAt: _finishedAt, ...open } = run;
  assert.deepEqual(reported, [open]);
  // The crew got the configuration with the checkout as an absolute path, and was released.
  assert.equal(setups.length, 1);
  assert.equal(setups[0]?.config.target.path, dir);
  assert.equal(setups[0]?.stateDir, join(dir, ".nightshift"));
  assert.equal(setups[0]?.runsDir, join(dir, "runs"));
  assert.equal(setups[0]?.reportsDir, join(dir, "reports"));
  assert.equal(setups[0]?.settings.reportIssue, false);
  assert.equal(fixture.disposed(), 1);
  // The remote branch of the merged item was handed to the crew to delete.
  assert.deepEqual(fixture.deleted, ["todo-1"]);
  // The crew works on its own repository here: the log goes to it with the token.
  const file = join("runs", `${run.runId}.jsonl`);
  assert.deepEqual(commands.slice(-2), [
    `${dir} git pull --rebase --autostash https://github.com/acme/app.git main`,
    `${dir} git push https://github.com/acme/app.git HEAD:refs/heads/main`,
  ]);
  assert.ok(commands.includes(`${dir} git commit -m Log night shift run ${run.runId} -- ${file}`));
  // The report went out the same way, before the last push of the log.
  const added = commands.indexOf(`${dir} git add -- ${join("reports", "2026-12-23.md")}`);
  assert.ok(added >= 0 && added < commands.lastIndexOf(`${dir} git add -- ${file}`));
  assert.equal(signals.listenerCount("SIGTERM"), 0);

  const statusCode = await main(["status"], context);

  assert.equal(statusCode, EXIT_CODES.OK);
  const lines = String(out.at(-1)).split("\n");
  assert.equal(lines[0], `Run ${run.runId}: finished`);
  assert.equal(lines[2], "Current item: none");
  assert.equal(lines[3], "This run: 1 merged, 0 failed, 0 left for a human");
});

const WEBHOOK = "https://hooks.example/services/T000/B000/secret-token";

/** A webhook that reaches no network and keeps the text of each message posted to it. */
function fakeWebhook(status = 200) {
  const posts: { url: string; text: unknown }[] = [];
  const notifyFetch: NonNullable<CliContext["notifyFetch"]> = async (url, init) => {
    posts.push({ url, text: JSON.parse(String(init.body)).text });
    return { status };
  };
  return { notifyFetch, posts };
}

test("start posts the start and the end of the run to the webhook of NOTIFY_WEBHOOK_URL", async (t) => {
  const { notifyFetch, posts } = fakeWebhook();
  const { context, store, events } = setup(t, {
    env: { ...ENV, NOTIFY_WEBHOOK_URL: WEBHOOK },
    context: { notifyFetch },
  });

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  const run = store.load();
  assert.ok(run);
  const report = join("reports", "2026-12-23.md");
  assert.deepEqual(posts, [
    { url: WEBHOOK, text: `Night shift run ${run.runId} started; it ends at ${run.endAt}.` },
    {
      url: WEBHOOK,
      text: `Night shift run ${run.runId} finished: 1 merged, 0 failed, 0 left for a human. Report: ${report}`,
    },
  ]);
  assert.ok(!events(run.runId).includes("notify.failed"));
});

test("start posts nothing without NOTIFY_WEBHOOK_URL, and a webhook that is down does not fail it", async (t) => {
  const off = fakeWebhook();
  const quiet = setup(t, { context: { notifyFetch: off.notifyFetch } });

  assert.equal(await main(["start"], quiet.context), EXIT_CODES.OK);

  assert.deepEqual(off.posts, []);

  const down = fakeWebhook(500);
  const fixture = setup(t, {
    env: { ...ENV, NOTIFY_WEBHOOK_URL: WEBHOOK },
    context: { notifyFetch: down.notifyFetch },
  });

  assert.equal(await main(["start"], fixture.context), EXIT_CODES.OK);

  const run = fixture.store.load();
  assert.ok(run);
  assert.equal(down.posts.length, 2);
  assert.deepEqual(
    fixture.out,
    quiet.out.map((line) => line.replace(/night-\w+/, run.runId)),
  );
  const log = readFileSync(join(fixture.dir, "runs", `${run.runId}.jsonl`), "utf8");
  assert.equal(log.match(/"notify\.failed"/g)?.length, 2);
  assert.match(log, /"kind":"end","error":"the webhook answered 500"/);
  assert.doesNotMatch(log, /hooks\.example|secret-token/);
  assert.equal(fixture.events(run.runId).at(-1), "run.finished");
});

test("the crew of a shift reads the time of its items from the run log it writes", async (t) => {
  const { context, setups, store, dir } = setup(t);

  await main(["start"], context);

  const run = store.load();
  assert.ok(run);
  const written = readRunLog(join(dir, "runs", `${run.runId}.jsonl`));
  assert.ok(written.length > 0);
  assert.deepEqual(setups[0]?.readLog?.(), written);

  // A report asked for by hand runs no item: its crew has no run log to read.
  await main(["report"], context);

  assert.equal(setups.length, 2);
  assert.equal(setups[1]?.readLog, undefined);
});

test("a second start during the run carries on with it", async (t) => {
  const { context, out, store, events, setTime } = setup(t);
  const first = openRun(store, "07:00", new Date(EVENING)).state;
  setTime(EVENING + 2 * HOUR);

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  assert.equal(out[0], `Run ${first.runId} resumed; it ends at ${first.endAt}.`);
  assert.equal(events(first.runId)[0], "run.resumed");
  assert.equal(store.load()?.restarts, 1);
  assert.equal(store.load()?.runId, first.runId);
});

test("start gives the shift the budget of Tirion runs of the limits, counted in the run log", async (t) => {
  const budget = 2;
  const fixture = setup(t, { limits: { shiftTirionRuns: budget } });
  const { context, out, store, events, dir, now } = fixture;
  // The run an earlier process left, with its Tirion runs in the log.
  const run = openRun(store, "07:00", new Date(EVENING)).state;
  const log = new RunLog({ dir: join(dir, "runs"), runId: run.runId, now });
  for (let attempt = 1; attempt <= budget; attempt += 1) {
    log.append("tirion.started", {
      item: "todo-0",
      role: "coder",
      detail: { label: "round-0", attempt, resumed: false },
    });
  }

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  // No scan and no item: the run closes with its report, hours before its end time.
  assert.deepEqual(events(run.runId).slice(budget), [
    "run.resumed",
    "budget.exhausted",
    "report.written",
    "run.finished",
  ]);
  assert.deepEqual(log.entries().find((entry) => entry.event === "budget.exhausted")?.detail, {
    runs: budget,
    limit: budget,
  });
  assert.equal(store.load()?.finishedAt, new Date(EVENING).toISOString());
  assert.match(String(out.at(-1)), /finished; items done in this process: 0\.$/);
  assert.equal(fixture.setups[0]?.config.limits.shiftTirionRuns, budget);
});

test("start gives the shift the source limits of the configuration: a source at its limit is skipped", async (t) => {
  const sourceLimits = { todo: 0 };
  const fixture = setup(t, { sourceLimits });
  const { context, store, dir } = fixture;

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  // The one item of the backlog is of the limited source: nothing is taken all night.
  const runId = String(store.load()?.runId);
  const logged = readRunLog(join(dir, "runs", `${runId}.jsonl`));
  assert.deepEqual(
    logged.filter((entry) => entry.event === "source.limit_reached").map((entry) => entry.detail),
    [{ source: "todo", limit: 0, taken: 0 }],
  );
  assert.equal(logged.filter((entry) => entry.event === "item.started").length, 0);
  assert.match(String(fixture.out.at(-1)), /finished; items done in this process: 0\.$/);
  assert.deepEqual(fixture.setups[0]?.config.sourceLimits, sourceLimits);
});

test("start gives the shift the last start minutes of the limits: no item starts that close to the end time", async (t) => {
  const lastStartMinutes = 30;
  const fixture = setup(t, { limits: { lastStartMinutes } });
  const { context, out, store, events, dir, setTime } = fixture;
  // The run an earlier process left, taken up again ten minutes before its end time.
  const run = openRun(store, "07:00", new Date(EVENING)).state;
  setTime(Date.parse(run.endAt) - 10 * 60_000);

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  // No scan and no item: the crew idles to the end time and the run closes with its report.
  assert.deepEqual(events(run.runId), [
    "run.resumed",
    "run.winding_down",
    "report.written",
    "run.finished",
  ]);
  const logged = readRunLog(join(dir, "runs", `${run.runId}.jsonl`));
  assert.deepEqual(logged.find((entry) => entry.event === "run.winding_down")?.detail, {
    lastStartMinutes,
  });
  assert.equal(store.load()?.finishedAt, run.endAt);
  assert.match(String(out.at(-1)), /finished; items done in this process: 0\.$/);
  assert.equal(fixture.setups[0]?.config.limits.lastStartMinutes, lastStartMinutes);
});

test("start gives the shift the idle sleep and its maximum of the limits: the sleep doubles up to it", async (t) => {
  const limits = { idleSleepSeconds: 3600, idleSleepMaxSeconds: 7200, lastStartMinutes: 0 };
  const fixture = setup(t, { limits });
  const { context, store, events } = fixture;

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  // Nine hours: the scan that finds the item, then sleeps of one hour and four times two hours,
  // each after an empty scan. A sleep that stayed at one hour would give ten scans.
  const run = store.load();
  assert.ok(run);
  assert.equal(events(run.runId).filter((event) => event === "backlog.scanned").length, 6);
  assert.equal(fixture.setups[0]?.config.limits.idleSleepMaxSeconds, limits.idleSleepMaxSeconds);
});

test("a run found after its end time is closed, and a new one starts", async (t) => {
  const { context, out, store, events, setTime } = setup(t);
  const stale = openRun(store, "07:00", new Date(EVENING)).state;
  setTime(EVENING + 24 * HOUR);

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  // Closed with its report, as the start comment of the command says.
  assert.deepEqual(events(stale.runId), ["run.resumed", "report.written", "run.finished"]);
  const next = store.load();
  assert.notEqual(next?.runId, stale.runId);
  assert.equal(Date.parse(String(next?.endAt)), EVENING + 33 * HOUR);
  assert.equal(events(String(next?.runId))[0], "run.started");
  assert.equal(events(String(next?.runId)).at(-1), "run.finished");
  assert.equal(out.length, 4);
  assert.match(String(out[1]), /finished; items done in this process: 0\.$/);
});

test("SIGTERM finishes the step in flight and leaves the run to the next start", async (t) => {
  const fixture = setup(t, {
    play: (drain) => {
      fixture.signals.emit("SIGTERM");
      return drain.aborted ? "interrupted" : "merged";
    },
  });
  const { context, out, store, events, exits, signals } = fixture;

  const code = await main(["start"], context);

  assert.equal(code, EXIT_CODES.OK);
  const run = store.load();
  assert.equal(run?.finishedAt, undefined);
  assert.match(String(out.at(-1)), /stopped; the next start carries on with it\.$/);
  assert.ok(!events(String(run?.runId)).includes("run.finished"));
  assert.deepEqual(exits, []);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.equal(fixture.disposed(), 1);

  await main(["status"], context);
  assert.equal(String(out.at(-1)).split("\n")[2], "Current item: todo-1, step code");
});

test("start takes no item while .nightshift/PAUSE is there, and carries on once it is removed", async (t) => {
  const polls: boolean[] = [];
  const fixture = setup(t, {
    context: {
      sleep: async (ms) => {
        fixture.setTime(fixture.now().getTime() + ms);
        if (!existsSync(pauseFile)) return;
        // The supervisor left the file alone; the operator removes it at the second poll.
        polls.push(fixture.events(String(fixture.store.load()?.runId)).includes("item.started"));
        if (polls.length === 2) rmSync(pauseFile);
      },
    },
  });
  const pauseFile = join(fixture.dir, ".nightshift", "PAUSE");
  mkdirSync(join(fixture.dir, ".nightshift"));
  writeFileSync(pauseFile, "");

  assert.equal(await main(["start"], fixture.context), EXIT_CODES.OK);

  assert.deepEqual(polls, [false, false]);
  const logged = fixture.events(String(fixture.store.load()?.runId));
  assert.deepEqual(logged.slice(0, 6), [
    "run.started",
    "backlog.scanned",
    "run.paused",
    "run.unpaused",
    "backlog.scanned",
    "item.started",
  ]);
});

const SUPERVISOR_PID = 4242;
const HOLDER_PID = 1717;
const HOLDER_LOCK = `{"pid":${HOLDER_PID},"startedAt":"2026-12-22T19:00:00.000Z"}\n`;

/** The lock file of a checkout, and a lock an earlier supervisor left in it. */
function lockIn(dir: string) {
  const path = join(dir, ".nightshift", "supervisor.lock");
  const leave = (text: string) => {
    mkdirSync(join(dir, ".nightshift"), { recursive: true });
    writeFileSync(path, text);
  };
  return { path, leave };
}

test("start holds .nightshift/supervisor.lock while it works and removes it at the end", async (t) => {
  const seen: string[] = [];
  const fixture = setup(t, {
    play: () => {
      seen.push(readFileSync(lock.path, "utf8"));
      return "merged";
    },
    context: { pid: SUPERVISOR_PID, isAlive: () => true },
  });
  const lock = lockIn(fixture.dir);
  const startedAt = fixture.now().toISOString();

  assert.equal(await main(["start"], fixture.context), EXIT_CODES.OK);

  assert.deepEqual(seen, [`{"pid":${SUPERVISOR_PID},"startedAt":"${startedAt}"}\n`]);
  assert.equal(existsSync(lock.path), false);
  assert.ok(!fixture.events(String(fixture.store.load()?.runId)).includes("lock.recovered"));
  assert.deepEqual(fixture.err, []);
});

test("start with the pid of this process and the process check of production takes the lock", async (t) => {
  const seen: string[] = [];
  const fixture = setup(t, {
    play: () => {
      seen.push(readFileSync(lock.path, "utf8"));
      return "merged";
    },
  });
  const lock = lockIn(fixture.dir);
  // A lock with the pid of this very process is stale: it cannot be another live supervisor.
  lock.leave(`{"pid":${process.pid},"startedAt":"2026-12-22T19:00:00.000Z"}\n`);

  assert.equal(await main(["start"], fixture.context), EXIT_CODES.OK);

  assert.equal(JSON.parse(String(seen[0])).pid, process.pid);
  assert.equal(existsSync(lock.path), false);
});

test("start beside a live supervisor exits 75 and touches neither its lock nor the ledger", async (t) => {
  const asked: number[] = [];
  const fixture = setup(t, {
    context: {
      pid: SUPERVISOR_PID,
      isAlive: (pid) => {
        asked.push(pid);
        return true;
      },
    },
  });
  const { context, out, err, dir } = fixture;
  const lock = lockIn(dir);
  lock.leave(HOLDER_LOCK);

  assert.equal(await main(["start"], context), EXIT_CODES.LOCK_HELD);

  assert.equal(EXIT_CODES.LOCK_HELD, 75);
  assert.deepEqual(asked, [HOLDER_PID]);
  assert.equal(err.length, 1);
  assert.ok(String(err[0]).includes(`pid ${HOLDER_PID}`));
  assert.ok(String(err[0]).includes("2026-12-22T19:00:00.000Z"));
  assert.ok(String(err[0]).includes(lock.path));
  assert.deepEqual(out, []);
  // The lock is the holder's, byte for byte, and nothing else was written: no run, no ledger, no log.
  assert.equal(readFileSync(lock.path, "utf8"), HOLDER_LOCK);
  assert.deepEqual(readdirSync(join(dir, ".nightshift")), ["supervisor.lock"]);
  assert.deepEqual(readdirSync(dir).sort(), [".nightshift", "nightshift.config.json"]);
  assert.deepEqual(fixture.setups, []);
  assert.equal(fixture.signals.listenerCount("SIGTERM"), 0);
  assert.deepEqual(fixture.exits, []);
});

test("start with a lock file that cannot be read exits 75 and leaves the file alone", async (t) => {
  const fixture = setup(t, { context: { pid: SUPERVISOR_PID, isAlive: () => false } });
  const { context, err, dir } = fixture;
  const lock = lockIn(dir);
  lock.leave("not a lock");

  assert.equal(await main(["start"], context), EXIT_CODES.LOCK_HELD);

  assert.equal(err.length, 1);
  assert.ok(String(err[0]).includes(lock.path));
  assert.match(String(err[0]), /delete the file by hand/);
  assert.equal(readFileSync(lock.path, "utf8"), "not a lock");
  assert.deepEqual(readdirSync(join(dir, ".nightshift")), ["supervisor.lock"]);
  assert.deepEqual(fixture.setups, []);
});

test("start takes over the lock of a dead supervisor and logs lock.recovered once", async (t) => {
  const seen: string[] = [];
  const fixture = setup(t, {
    play: () => {
      seen.push(readFileSync(lock.path, "utf8"));
      return "merged";
    },
    context: { pid: SUPERVISOR_PID, isAlive: () => false },
  });
  const { context, store, dir, setTime } = fixture;
  const lock = lockIn(dir);
  // The dead supervisor left a run past its end time: this process closes it and starts another.
  const stale = openRun(store, "07:00", new Date(EVENING)).state;
  setTime(EVENING + 24 * HOUR);
  const startedAt = fixture.now().toISOString();
  lock.leave(HOLDER_LOCK);

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  const logged = readRunLog(join(dir, "runs", `${stale.runId}.jsonl`));
  assert.deepEqual(
    logged.map((entry) => entry.event),
    ["run.resumed", "lock.recovered", "report.written", "run.finished"],
  );
  assert.equal(logged[1]?.role, "supervisor");
  assert.deepEqual(logged[1]?.detail, { pid: HOLDER_PID, startedAt: "2026-12-22T19:00:00.000Z" });
  // Once for the process: the run it started after that one does not log it again.
  const next = fixture.events(String(store.load()?.runId));
  assert.equal(next[0], "run.started");
  assert.ok(!next.includes("lock.recovered"));
  assert.deepEqual(seen, [`{"pid":${SUPERVISOR_PID},"startedAt":"${startedAt}"}\n`]);
  assert.equal(existsSync(lock.path), false);
  assert.deepEqual(fixture.err, []);
});

test("a stop on SIGTERM is a clean exit that removes the lock; a crash leaves it", async (t) => {
  const stopped = setup(t, {
    play: () => {
      stopped.signals.emit("SIGTERM");
      return "interrupted";
    },
    context: { pid: SUPERVISOR_PID, isAlive: () => false },
  });

  assert.equal(await main(["start"], stopped.context), EXIT_CODES.OK);

  assert.equal(existsSync(lockIn(stopped.dir).path), false);

  const crashed = setup(t, {
    context: {
      pid: SUPERVISOR_PID,
      isAlive: () => false,
      createCrew: () => {
        throw new Error("no model provider");
      },
    },
  });

  assert.equal(await main(["start"], crashed.context), EXIT_CODES.FAILURE);

  // The next start finds the pid gone and takes the lock over.
  assert.equal(JSON.parse(readFileSync(lockIn(crashed.dir).path, "utf8")).pid, SUPERVISOR_PID);
});

test("only start takes the lock: a dry run and the reading commands pass a held one by", async (t) => {
  const fixture = setup(t, { context: { pid: SUPERVISOR_PID, isAlive: () => true } });
  const { context, dir } = fixture;
  const lock = lockIn(dir);
  lock.leave(HOLDER_LOCK);

  assert.equal(await main(["start", DRY_RUN_FLAG], context), EXIT_CODES.OK);
  assert.equal(await main(["status"], context), EXIT_CODES.OK);
  assert.equal(await main(["scout"], context), EXIT_CODES.OK);

  assert.equal(readFileSync(lock.path, "utf8"), HOLDER_LOCK);
  assert.deepEqual(readdirSync(join(dir, ".nightshift")), ["supervisor.lock"]);
  assert.deepEqual(fixture.err, []);
});

test("a second signal ends the process at once, as one that was interrupted", async (t) => {
  const fixture = setup(t, {
    play: () => {
      fixture.signals.emit("SIGINT");
      fixture.signals.emit("SIGTERM");
      return "interrupted";
    },
  });

  await main(["start"], fixture.context);

  assert.deepEqual(fixture.exits, [EXIT_CODES.INTERRUPTED]);

  // The dashboard stops on the same signals, and is ended by a second one the same way.
  const server = fakeServer({
    onListen: () => {
      served.signals.emit("SIGTERM");
      served.signals.emit("SIGINT");
    },
  });
  const served = setup(t, { context: { createServer: server.createServer } });

  await main(["dashboard", "--port", "8080"], served.context);

  assert.deepEqual(served.exits, [EXIT_CODES.INTERRUPTED]);
});

test("start without a configuration or a credential is a configuration error", async (t) => {
  const missing = setup(t, { noConfig: true });
  assert.equal(await main(["start"], missing.context), EXIT_CODES.CONFIG);
  assert.match(String(missing.err[0]), /nightshift\.config\.json does not exist/);

  const bare = setup(t, { env: { GITHUB_TOKEN: "github-credential" } });
  assert.equal(await main(["start"], bare.context), EXIT_CODES.CONFIG);
  assert.match(String(bare.err[0]), /ANTHROPIC_API_KEY is not set/);
  assert.match(String(bare.err[0]), /SONARQUBE_TOKEN is not set/);
  assert.doesNotMatch(bare.err.join("\n"), /github-credential/);
  assert.equal(bare.store.load(), undefined);
  assert.equal(EXIT_CODES.CONFIG, 78);
});

test("a command that throws is a failure with its message", async (t) => {
  const { context, err, signals } = setup(t, {
    context: {
      createCrew: () => {
        throw new Error("no model provider");
      },
    },
  });

  assert.equal(await main(["start"], context), EXIT_CODES.FAILURE);
  assert.deepEqual(err, ["nightshift start failed: no model provider"]);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});

/** A git that finds two marker comments and an npm that reports one patch update. */
function backlogCommands() {
  const grep = [
    ["src/b.ts", "9", "// TODO: later"],
    ["src/list.ts", "3", "// FIXME: off by one"],
  ];
  const outdated = { left: { current: "1.2.0", wanted: "1.2.3", latest: "1.2.3" } };
  const ran: string[] = [];
  const commandRunner =
    (root: string): RunCommand =>
    async (command, args) => {
      ran.push([root, command, args[0]].join(" "));
      const rows = grep.map((row) => row.join("\0")).join("\n");
      return {
        exitCode: 0,
        stdout: command === "npm" ? JSON.stringify(outdated) : rows,
        stderr: "",
      };
    };
  return { commandRunner, ran };
}

test("start --dry-run prints the items start would take, in its order, and changes nothing", async (t) => {
  const { commandRunner, ran } = backlogCommands();
  const fixture = setup(t, { sources: ["dependencies", "todo"], context: { commandRunner } });
  const { context, out, err, dir } = fixture;

  assert.equal(await main(["start", DRY_RUN_FLAG], context), EXIT_CODES.OK);

  // The most urgent first, and the items of one priority in the order of their sources: the
  // configuration lists the sources in its own order, whatever the file says.
  assert.equal(out.length, 3);
  assert.match(
    String(out[0]),
    /^1\. todo-[0-9a-f]{12} {2}\[todo, priority 3\] {2}FIXME in src\/list\.ts: off by one$/,
  );
  assert.match(
    String(out[1]),
    /^2\. todo-[0-9a-f]{12} {2}\[todo, priority 4\] {2}TODO in src\/b\.ts: later$/,
  );
  assert.equal(
    out[2],
    "3. dependency-left-1.2.3  [dependencies, priority 4]  Update left from 1.2.0 to 1.2.3",
  );
  assert.deepEqual(err, []);
  // Only the two reads of the scan ran. No crew was hired: no model, no Tirion, no Gatekeeper.
  assert.deepEqual(ran, [`${dir} git grep`, `${dir} npm outdated`]);
  assert.deepEqual(fixture.setups, []);
  assert.deepEqual(fixture.baselines, []);
  assert.deepEqual(fixture.reported, []);
  // No run was opened, and neither a ledger nor a run log was written.
  assert.deepEqual(readdirSync(dir), ["nightshift.config.json"]);
  assert.equal(fixture.store.load(), undefined);
  assert.equal(fixture.signals.listenerCount("SIGTERM"), 0);
  assert.deepEqual(fixture.exits, []);

  // An item in the ledger is finished: start would not take it again.
  new Ledger({ path: join(dir, ".nightshift", "ledger.jsonl") }).record({
    item: "dependency-left-1.2.3",
    outcome: "merged",
  });
  out.length = 0;

  assert.equal(await main(["start", DRY_RUN_FLAG], context), EXIT_CODES.OK);

  assert.equal(out.length, 2);
  assert.match(String(out[0]), /^1\. todo-\S+ {2}\[todo, priority 3\] /);
  assert.match(String(out[1]), /^2\. todo-\S+ {2}\[todo, priority 4\] /);
  assert.deepEqual(readdirSync(join(dir, ".nightshift")), ["ledger.jsonl"]);
  assert.deepEqual(readdirSync(dir).sort(), [".nightshift", "nightshift.config.json"]);
});

test("start --dry-run on an empty backlog says so, and start alone runs the shift", async (t) => {
  const { context, out, err, setups, store, dir } = setup(t);

  assert.equal(await main(["start", DRY_RUN_FLAG], context), EXIT_CODES.OK);

  assert.deepEqual(out, [NOTHING_TO_TAKE]);
  assert.deepEqual(err, []);
  assert.deepEqual(setups, []);
  assert.equal(store.load(), undefined);
  assert.deepEqual(readdirSync(dir), ["nightshift.config.json"]);

  // Without the flag the crew is hired and the run is opened: the dry run is not taken.
  out.length = 0;

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  assert.equal(setups.length, 1);
  const run = store.load();
  assert.ok(run);
  assert.deepEqual(out, [
    `Run ${run.runId} started; it ends at ${run.endAt}.`,
    `Run ${run.runId} finished; items done in this process: 1.`,
  ]);
});

test("start --dry-run needs what start needs, and fails with a source that failed", async (t) => {
  const missing = setup(t, { noConfig: true });
  assert.equal(await main(["start", DRY_RUN_FLAG], missing.context), EXIT_CODES.CONFIG);
  assert.match(String(missing.err[0]), /nightshift\.config\.json does not exist/);

  const bare = setup(t, { env: { GITHUB_TOKEN: "github-credential" } });
  assert.equal(await main(["start", DRY_RUN_FLAG], bare.context), EXIT_CODES.CONFIG);
  assert.match(String(bare.err[0]), /ANTHROPIC_API_KEY is not set/);
  assert.match(String(bare.err[0]), /SONARQUBE_TOKEN is not set/);
  assert.deepEqual(bare.out, []);

  const failing = setup(t, { command: { exitCode: 2, stdout: "", stderr: "fatal: no" } });
  assert.equal(await main(["start", DRY_RUN_FLAG], failing.context), EXIT_CODES.FAILURE);
  assert.deepEqual(failing.out, [NOTHING_TO_TAKE]);
  assert.equal(failing.err.length, 1);
  assert.match(String(failing.err[0]), /^The todo source failed: /);
  assert.deepEqual(failing.setups, []);
  assert.deepEqual(readdirSync(failing.dir), ["nightshift.config.json"]);
});

test("--dry-run belongs to start alone", async (t) => {
  const { context, out, err, setups } = setup(t);

  for (const argv of [
    ["status", DRY_RUN_FLAG],
    ["report", DRY_RUN_FLAG],
    ["scout", DRY_RUN_FLAG],
    ["doctor", DRY_RUN_FLAG],
    ["start", DRY_RUN_FLAG, "extra"],
    ["start", "--dryrun"],
  ]) {
    assert.equal(await main(argv, context), EXIT_CODES.USAGE);
  }
  assert.deepEqual(err.splice(0), [USAGE, USAGE, USAGE, USAGE, USAGE, USAGE]);
  // After a help word it is not a command either.
  assert.equal(await main(["help", DRY_RUN_FLAG], context), EXIT_CODES.USAGE);
  assert.deepEqual(err, [unknownAnswer(DRY_RUN_FLAG)]);
  assert.deepEqual(out, []);
  assert.deepEqual(setups, []);
  assert.match(usageOf("start"), /^Usage: .* start \[--dry-run\]$/m);
});

test("status before the first run says how to start one", async (t) => {
  const { context, out } = setup(t, { noConfig: true, env: {} });

  assert.equal(await main(["status"], context), EXIT_CODES.OK);
  assert.match(String(out[0]), /^No run yet\./);
});

const NO_RUN_JSON =
  '{"runId":null,"endTime":null,"currentItem":null,"currentStep":null,' +
  '"counts":{"merged":0,"failed":0,"needs-human":0},"lastHeartbeat":null}';

test("status --json before the first run prints one object of nulls and exits as the text does", async (t) => {
  const { context, out, err } = setup(t, { noConfig: true, env: {} });

  const code = await main(["status", JSON_FLAG], context);

  assert.equal(code, await main(["status"], context));
  assert.equal(out.length, 2);
  assert.equal(out[0], NO_RUN_JSON);
  assert.deepEqual(err, []);
});

test("status --json prints what the text reports of a run in flight, as one JSON object", async (t) => {
  const fixture = setup(t, {
    play: (drain) => {
      fixture.signals.emit("SIGTERM");
      return drain.aborted ? "interrupted" : "merged";
    },
  });
  const { context, out, err, store } = fixture;
  await main(["start"], context);
  const run = store.load();
  out.length = 0;

  assert.equal(await main(["status", JSON_FLAG], context), EXIT_CODES.OK);
  assert.equal(await main(["status"], context), EXIT_CODES.OK);

  assert.equal(out.length, 2);
  assert.deepEqual(JSON.parse(String(out[0])), {
    runId: run?.runId,
    endTime: run?.endAt,
    currentItem: "todo-1",
    currentStep: "code",
    counts: { merged: 0, failed: 0, "needs-human": 0 },
    lastHeartbeat: null,
  });
  const text = String(out[1]).split("\n");
  assert.equal(text[0], `Run ${run?.runId}: running`);
  assert.match(String(text[1]), new RegExp(`, ends ${run?.endAt}, `));
  assert.equal(text[2], "Current item: todo-1, step code");
  assert.equal(text[3], "This run: 0 merged, 0 failed, 0 left for a human");
  assert.equal(text[5], "Last heartbeat: none yet");
  assert.deepEqual(err, []);
});

test("--json belongs to status alone, and no other argument may follow a command", async (t) => {
  const { context, out, err } = setup(t);

  for (const argv of [
    ["start", JSON_FLAG],
    ["report", JSON_FLAG],
    ["scout", JSON_FLAG],
    ["status", JSON_FLAG, "extra"],
    ["status", "--JSON"],
  ]) {
    assert.equal(await main(argv, context), EXIT_CODES.USAGE);
  }
  assert.deepEqual(err.splice(0), [USAGE, USAGE, USAGE, USAGE, USAGE]);
  assert.equal(await main(["help", JSON_FLAG], context), EXIT_CODES.USAGE);
  assert.deepEqual(err, [unknownAnswer(JSON_FLAG)]);
  assert.deepEqual(out, []);
  assert.match(usageOf("status"), /^Usage: .* status \[--json\]$/m);
});

test("scout prints the backlog with what the ledger holds, and needs no model credential", async (t) => {
  const rows = [
    ["src/list.ts", "3", "// FIXME: off by one"],
    ["src/b.ts", "9", "// TODO: later"],
  ];
  const { context, out, err, commands, dir } = setup(t, {
    env: {},
    command: { exitCode: 0, stdout: rows.map((row) => row.join("\0")).join("\n"), stderr: "" },
  });

  assert.equal(await main(["scout"], context), EXIT_CODES.OK);

  assert.equal(out.length, 3);
  assert.match(String(out[0]), /^3 {2}todo {2}\S+ {2}FIXME in src\/list\.ts: off by one$/);
  assert.equal(out[2], "2 items in the backlog, 2 not in the ledger.");
  assert.deepEqual(err, []);
  assert.match(String(commands[0]), new RegExp(`^${dir} git grep `));

  const id = String(out[0]).split("  ")[2] ?? "";
  new Ledger({ path: join(dir, ".nightshift", "ledger.jsonl") }).record({
    item: id,
    outcome: "merged",
  });
  out.length = 0;

  assert.equal(await main(["scout"], context), EXIT_CODES.OK);

  assert.match(String(out[0]), / off by one \[merged\]$/);
  assert.equal(out[2], "2 items in the backlog, 1 not in the ledger.");
});

test("scout reports a source that failed and asks only for the credentials it needs", async (t) => {
  const failing = setup(t, { env: {}, command: { exitCode: 2, stdout: "", stderr: "fatal: no" } });
  assert.equal(await main(["scout"], failing.context), EXIT_CODES.FAILURE);
  assert.equal(failing.out[0], "0 items in the backlog, 0 not in the ledger.");
  assert.match(String(failing.err[0]), /^The todo source failed: /);

  const sonar = setup(t, { env: { GITHUB_TOKEN: "x" }, sources: ["sonar", "github-issues"] });
  assert.equal(await main(["scout"], sonar.context), EXIT_CODES.CONFIG);
  assert.deepEqual(sonar.err, [
    "Invalid configuration:\n- environment variable SONARQUBE_TOKEN is not set",
  ]);

  // Two sources read with the GitHub credential: it is asked for once.
  const github = setup(t, { env: {}, sources: ["github-issues", "github-ci", "todo"] });
  assert.equal(await main(["scout"], github.context), EXIT_CODES.CONFIG);
  assert.deepEqual(github.err, [
    "Invalid configuration:\n- environment variable GITHUB_TOKEN is not set",
  ]);
});

test("report writes and pushes the report of the run on disk, and logs nothing", async (t) => {
  const fixture = setup(t);
  const { context, out, err, store, commands, events, dir } = fixture;

  assert.equal(await main(["report"], context), EXIT_CODES.FAILURE);
  assert.match(String(err[0]), /^No run yet/);
  assert.equal(fixture.setups.length, 0);

  const run = openRun(store, "07:00", new Date(EVENING)).state;
  assert.equal(await main(["report"], context), EXIT_CODES.OK);

  const file = join("reports", "2026-12-23.md");
  assert.deepEqual(fixture.reported, [run]);
  assert.equal(out.at(-1), `Wrote ${join(dir, file)}`);
  assert.ok(
    commands.includes(`${dir} git commit -m Add the night shift report of 2026-12-23 -- ${file}`),
  );
  assert.equal(
    commands.at(-1),
    `${dir} git push https://github.com/acme/app.git HEAD:refs/heads/main`,
  );
  // The run log is the supervisor's: a report asked for by hand adds no line to it.
  assert.deepEqual(events(run.runId), []);
  assert.deepEqual(fixture.baselines, []);
  assert.equal(fixture.disposed(), 1);
});

test("report needs the credentials, and releases its crew when the Reporter fails", async (t) => {
  const bare = setup(t, { env: { GITHUB_TOKEN: "github-credential" } });
  openRun(bare.store, "07:00", new Date(EVENING));
  assert.equal(await main(["report"], bare.context), EXIT_CODES.CONFIG);
  assert.match(String(bare.err[0]), /SONARQUBE_TOKEN is not set/);

  // A push that is refused: the Reporter throws after the file is written.
  const refused = setup(t, { command: { exitCode: 1, stdout: "", stderr: "fatal: no" } });
  openRun(refused.store, "07:00", new Date(EVENING));
  assert.equal(await main(["report"], refused.context), EXIT_CODES.FAILURE);
  assert.match(
    String(refused.err[0]),
    /^nightshift report failed: git symbolic-ref failed: fatal: no/,
  );
  assert.equal(refused.disposed(), 1);
});

/** What `doctor` reads of a machine that is ready, and a git that answers for a clean work tree. */
function readyMachine() {
  const { fetch, requests } = fakeFetch({
    "GET https://api.github.com/repos/acme/app": { json: {} },
    "GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=acme_app": { json: {} },
  });
  const git: string[] = [];
  const context: Partial<CliContext> = {
    machine: { nodeVersion: "22.18.0", isExecutable: () => true, fetch },
    commandRunner: (root) => async (command, args) => {
      git.push([root, command, ...args].join(" "));
      const inside = args.includes("rev-parse");
      return { exitCode: 0, stdout: inside ? "true\n" : "", stderr: "" };
    },
  };
  return { context, requests, git };
}

test("doctor prints one line per check and exits with 0 when the machine is ready", async (t) => {
  const ready = readyMachine();
  const env = { ...ENV, PATH: "/usr/bin" };
  const { context, out, err, dir, setups } = setup(t, { env, context: ready.context });

  assert.equal(await main(["doctor"], context), EXIT_CODES.OK);

  assert.deepEqual(out, [
    "Node.js version: ok",
    "git on PATH: ok",
    "tirion on PATH: ok",
    "ANTHROPIC_API_KEY: ok",
    "GITHUB_TOKEN: ok",
    "SONARQUBE_TOKEN: ok",
    "GitHub repository read: ok",
    "SonarQube project read: ok",
    "clean checkout: ok",
  ]);
  assert.deepEqual(err, []);
  assert.deepEqual(
    ready.requests.map((request) => request.method),
    ["GET", "GET"],
  );
  // The target checkout, as an absolute path, was only asked about; no crew was hired.
  assert.deepEqual(ready.git, [
    `${dir} git rev-parse --is-inside-work-tree`,
    `${dir} git --no-optional-locks status --porcelain`,
  ]);
  assert.deepEqual(setups, []);
});

test("doctor reports every check without a credential or a configuration, and exits with 1", async (t) => {
  const ready = readyMachine();
  const bare = setup(t, { env: {}, noConfig: true, context: ready.context });

  assert.equal(await main(["doctor"], bare.context), EXIT_CODES.FAILURE);

  assert.deepEqual(bare.out, [
    "Node.js version: ok",
    "git on PATH: not found",
    "tirion on PATH: not found",
    "ANTHROPIC_API_KEY: not set",
    "GITHUB_TOKEN: not set",
    "SONARQUBE_TOKEN: not set",
    "GitHub repository read: token not set",
    "SonarQube project read: token not set",
    "clean checkout: configuration not usable",
  ]);
  assert.equal(bare.err.length, 1);
  assert.match(String(bare.err[0]), /nightshift\.config\.json does not exist/);
  assert.deepEqual(ready.requests, []);
  assert.deepEqual(ready.git, []);

  // A configuration that is there but cannot be read as a file is one more failed check.
  const folder = setup(t, { noConfig: true, context: ready.context });
  mkdirSync(join(folder.dir, "nightshift.config.json"));
  assert.equal(await main(["doctor"], folder.context), EXIT_CODES.FAILURE);
  assert.deepEqual(folder.err, ["nightshift.config.json cannot be read"]);
  assert.equal(folder.out.length, 9);
  assert.equal(folder.out[6], "GitHub repository read: configuration not usable");

  // No flag follows the command.
  assert.equal(await main(["doctor", JSON_FLAG], folder.context), EXIT_CODES.USAGE);
});

test("config prints the settings in effect and which credentials are set, changing nothing", async (t) => {
  const env = { ...ENV, SONARQUBE_TOKEN: " " };
  const { context, out, err, dir, setups } = setup(t, { env, limits: { reviseRounds: 3 } });

  assert.equal(await main(["config"], context), EXIT_CODES.OK);

  assert.equal(out[0], "endTime = 07:00 (default)");
  // Set in the file to its default, and left out of the file.
  assert.ok(out.includes("limits.reviseRounds = 3 (file)"));
  assert.ok(out.includes("limits.itemMinutes = 90 (default)"));
  assert.ok(out.includes('sources = ["todo"] (file)'));
  assert.ok(out.includes("target.repo = acme/app (file)"));
  // The path as the file or its default states it, not the checkout it resolves to.
  assert.ok(out.includes("target.path = . (default)"));
  assert.deepEqual(out.slice(-4), [
    "ANTHROPIC_API_KEY: present",
    "GITHUB_TOKEN: present",
    "SONARQUBE_TOKEN: missing",
    "NOTIFY_WEBHOOK_URL: missing",
  ]);
  assert.equal(out.length, 25);
  assert.deepEqual(err, []);
  for (const value of [ENV.ANTHROPIC_API_KEY, ENV.GITHUB_TOKEN]) {
    assert.equal(out.join("\n").includes(value), false);
  }
  // No crew, no git, no state directory, no run log.
  assert.deepEqual(setups, []);
  assert.deepEqual(readdirSync(dir), ["nightshift.config.json"]);
  assert.match(usageOf("config"), /^Usage: .* config \[--json\]$/m);
});

test("config --json prints one JSON object in place of the lines", async (t) => {
  const { context, out, err, dir } = setup(t);

  assert.equal(await main(["config", JSON_FLAG], context), EXIT_CODES.OK);

  assert.equal(out.length, 1);
  assert.deepEqual(err, []);
  const report = JSON.parse(String(out[0]));
  assert.deepEqual(Object.keys(report), ["valid", "problems", "values", "credentials"]);
  assert.equal(report.valid, true);
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.values["sonar.projectKey"], { value: "acme_app", source: "file" });
  assert.deepEqual(report.values["sonar.region"], { value: "eu", source: "default" });
  assert.deepEqual(report.credentials, {
    ANTHROPIC_API_KEY: "present",
    GITHUB_TOKEN: "present",
    SONARQUBE_TOKEN: "present",
    NOTIFY_WEBHOOK_URL: "missing",
  });
  assert.deepEqual(readdirSync(dir), ["nightshift.config.json"]);

  // No other flag follows the command, and nothing else does.
  assert.equal(await main(["config", DRY_RUN_FLAG], context), EXIT_CODES.USAGE);
  assert.equal(await main(["config", JSON_FLAG, "extra"], context), EXIT_CODES.USAGE);
  assert.deepEqual(err, [USAGE, USAGE]);
});

test("config lists every problem of an invalid configuration and exits with 78", async (t) => {
  const invalid = setup(t, { env: {}, noConfig: true });
  const file = join(invalid.dir, "nightshift.config.json");
  writeFileSync(file, JSON.stringify({ target: { repo: "acme" }, endtime: "07:00" }));
  const problems = [
    'config.endtime is not a known setting. Did you mean "endTime"?',
    'target.repo must look like "owner/name"',
    "sonar.projectKey must be a non-empty string",
  ];

  assert.equal(await main(["config"], invalid.context), EXIT_CODES.CONFIG);

  assert.deepEqual(invalid.err, problems);
  assert.deepEqual(invalid.out, [
    "ANTHROPIC_API_KEY: missing",
    "GITHUB_TOKEN: missing",
    "SONARQUBE_TOKEN: missing",
    "NOTIFY_WEBHOOK_URL: missing",
  ]);

  assert.equal(await main(["config", JSON_FLAG], invalid.context), EXIT_CODES.CONFIG);

  assert.equal(invalid.err.length, problems.length);
  assert.equal(invalid.out.length, 5);
  const report = JSON.parse(String(invalid.out[4]));
  assert.equal(report.valid, false);
  assert.deepEqual(report.problems, problems);
  assert.deepEqual(report.values, {});
});

test("config without a configuration file, or with one that is not JSON, exits with 78", async (t) => {
  const bare = setup(t, { noConfig: true });

  assert.equal(await main(["config"], bare.context), EXIT_CODES.CONFIG);

  assert.equal(bare.err.length, 1);
  assert.match(String(bare.err[0]), /nightshift\.config\.json does not exist$/);
  assert.equal(bare.out.length, 4);
  assert.deepEqual(readdirSync(bare.dir), []);

  writeFileSync(join(bare.dir, "nightshift.config.json"), "{ nope");
  assert.equal(await main(["config", JSON_FLAG], bare.context), EXIT_CODES.CONFIG);
  const report = JSON.parse(String(bare.out[4]));
  assert.equal(report.problems.length, 1);
  assert.match(report.problems[0], /nightshift\.config\.json is not valid JSON/);

  // A configuration that is there but cannot be read as a file is a failure, as for `start`.
  const folder = setup(t, { noConfig: true });
  mkdirSync(join(folder.dir, "nightshift.config.json"));
  assert.equal(await main(["config"], folder.context), EXIT_CODES.FAILURE);
  assert.match(String(folder.err[0]), /^nightshift config failed: /);
  assert.deepEqual(folder.out, []);
});

/** A second configuration file, outside the checkout, for another repository and a relative path. */
function otherConfig(t: TestContext): { readonly file: string; readonly checkout: string } {
  const root = tempDir(t);
  const configDir = join(root, "settings", "night");
  mkdirSync(configDir, { recursive: true });
  const file = join(configDir, "night.json");
  const config = {
    target: { repo: "other/app", path: "../repo" },
    sonar: { projectKey: "other_app" },
    sources: ["todo"],
  };
  writeFileSync(file, JSON.stringify(config));
  return { file, checkout: join(root, "settings", "repo") };
}

test("a command run with --config reads that file, and its target.path is beside it", async (t) => {
  const other = otherConfig(t);
  const { context, out, err, dir, setups } = setup(t);

  assert.equal(await main(["config", CONFIG_FLAG, other.file], context), EXIT_CODES.OK);

  assert.ok(out.includes("target.repo = other/app (file)"));
  assert.ok(out.includes("target.path = ../repo (file)"));
  assert.deepEqual(err, []);

  // The flag may stand before the command, and beside the flags of the command.
  assert.equal(await main([CONFIG_FLAG, other.file, "config", JSON_FLAG], context), EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(String(out.at(-1))).values["sonar.projectKey"], {
    value: "other_app",
    source: "file",
  });

  assert.equal(await main(["start", CONFIG_FLAG, other.file], context), EXIT_CODES.OK);

  // The crew got the settings of that file; its state stays in the working directory.
  assert.equal(setups.length, 1);
  assert.equal(setups[0]?.config.target.repo, "other/app");
  assert.equal(setups[0]?.config.target.path, other.checkout);
  assert.equal(setups[0]?.stateDir, join(dir, ".nightshift"));
  assert.equal(setups[0]?.runsDir, join(dir, "runs"));
  assert.match(USAGE, /^ {2}--config <path> /m);
});

test("a command run without --config reads the file NIGHTSHIFT_CONFIG names, and the flag wins", async (t) => {
  const other = otherConfig(t);
  const env = { ...ENV, NIGHTSHIFT_CONFIG: other.file };
  const { context, out, err, dir, setups } = setup(t, { env });

  assert.equal(await main(["config"], context), EXIT_CODES.OK);

  assert.ok(out.includes("target.repo = other/app (file)"));
  assert.deepEqual(err, []);

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  assert.equal(setups[0]?.config.target.repo, "other/app");
  assert.equal(setups[0]?.config.target.path, other.checkout);

  // With both, the flag: a relative one is in the working directory, where the default file is.
  out.length = 0;
  assert.equal(
    await main(["config", CONFIG_FLAG, "nightshift.config.json"], context),
    EXIT_CODES.OK,
  );
  assert.ok(out.includes("target.repo = acme/app (file)"));

  // A blank variable names no file: the default one in the working directory is read.
  const blank = setup(t, { env: { ...ENV, NIGHTSHIFT_CONFIG: "  " } });
  assert.equal(await main(["start"], blank.context), EXIT_CODES.OK);
  assert.equal(blank.setups[0]?.config.target.repo, "acme/app");
  assert.equal(blank.setups[0]?.config.target.path, blank.dir);
  assert.notEqual(blank.dir, dir);
});

test("a configuration file that is named and missing is an error naming it, never the default", async (t) => {
  const ready = readyMachine();
  const { context, out, err, dir, setups } = setup(t, { context: ready.context });
  const missing = join(dir, "configs", "missing.json");

  assert.equal(
    await main(["start", CONFIG_FLAG, "configs/missing.json"], context),
    EXIT_CODES.CONFIG,
  );
  assert.equal(await main(["config", CONFIG_FLAG, missing], context), EXIT_CODES.CONFIG);

  assert.deepEqual(err, [
    `Invalid configuration:\n- ${missing} does not exist`,
    `${missing} does not exist`,
  ]);
  assert.deepEqual(setups, []);

  // The same for the variable.
  const named = setup(t, { env: { ...ENV, NIGHTSHIFT_CONFIG: missing } });
  assert.equal(await main(["scout"], named.context), EXIT_CODES.CONFIG);
  assert.deepEqual(named.err, [`Invalid configuration:\n- ${missing} does not exist`]);

  // For `doctor` it is a failed check, as an unusable configuration is, and it is named too.
  out.length = 0;
  err.length = 0;
  assert.equal(await main(["doctor", CONFIG_FLAG, missing], context), EXIT_CODES.FAILURE);
  assert.deepEqual(err, [`Invalid configuration:\n- ${missing} does not exist`]);
  assert.equal(out.at(-1), "clean checkout: configuration not usable");
  mkdirSync(missing, { recursive: true });
  assert.equal(await main(["doctor", CONFIG_FLAG, missing], context), EXIT_CODES.FAILURE);
  assert.equal(err.at(-1), `${join("configs", "missing.json")} cannot be read`);
});

test("--config without a path is a usage error, for every command", async (t) => {
  const { context, out, err, setups } = setup(t);

  for (const command of ["start", "status", "doctor", "config", "memory"]) {
    assert.equal(await main([command, CONFIG_FLAG], context), EXIT_CODES.USAGE, command);
  }
  assert.equal(await main([CONFIG_FLAG], context), EXIT_CODES.USAGE);
  assert.equal(await main(["start", CONFIG_FLAG, DRY_RUN_FLAG], context), EXIT_CODES.USAGE);
  assert.equal(
    await main(["status", CONFIG_FLAG, "a", CONFIG_FLAG, "b"], context),
    EXIT_CODES.USAGE,
  );

  assert.deepEqual(
    err,
    Array.from({ length: 8 }, () => USAGE),
  );
  assert.deepEqual(out, []);
  assert.deepEqual(setups, []);

  // A command that reads no configuration takes the flag all the same, and help is still help.
  assert.equal(
    await main(["status", CONFIG_FLAG, "night.json", JSON_FLAG], context),
    EXIT_CODES.OK,
  );
  assert.equal(JSON.parse(String(out[0])).runId, null);
  assert.equal(await main(["--help", CONFIG_FLAG, "night.json"], context), EXIT_CODES.OK);
  assert.equal(out[1], USAGE);
});

test("history lists the runs that have a log under runs/, as lines or with --json as an array", async (t) => {
  const { context, out, err, dir, setups } = setup(t, { env: {}, noConfig: true });

  // Without a run, a configuration or a credential.
  assert.equal(await main(["history"], context), EXIT_CODES.OK);
  assert.deepEqual(out.splice(0), ["No runs found."]);

  const log = new RunLog({ dir: join(dir, "runs"), runId: "night-1", now: fakeClock() });
  log.append("run.started");
  log.append("item.finished", { item: "todo-1", detail: { outcome: "merged" } });
  const run = {
    runId: "night-1",
    startedAt: "2026-12-22T20:00:00.000Z",
    endedAt: "2026-12-22T20:00:01.000Z",
    hoursAlive: 0,
    restarts: 0,
    merged: 1,
    failed: 0,
    needsHuman: 0,
  };

  assert.equal(await main(["history"], context), EXIT_CODES.OK);
  assert.deepEqual(out.splice(0), [
    "night-1  started 2026-12-22T20:00:00.000Z  ended 2026-12-22T20:00:01.000Z" +
      "  alive 0.00 h  restarts 0  merged 1  failed 0  left for a human 0",
  ]);
  assert.equal(await main(["history", JSON_FLAG], context), EXIT_CODES.OK);
  assert.deepEqual(
    out.splice(0).map((line) => JSON.parse(line)),
    [[run]],
  );
  assert.deepEqual(err, []);
  assert.deepEqual(setups, []);

  // A log with a line that is not JSON, and not its last, fails the command.
  writeFileSync(join(dir, "runs", "night-0.jsonl"), "not json\n{}\n");
  assert.equal(await main(["history"], context), EXIT_CODES.FAILURE);
  assert.deepEqual(err.splice(0), ["Run log night-0.jsonl is corrupt: line 1 is not JSON."]);
  assert.deepEqual(out, []);

  // No other flag follows the command.
  assert.equal(await main(["history", DRY_RUN_FLAG], context), EXIT_CODES.USAGE);
  assert.match(usageOf("history"), /^Usage: .* history \[--json\]$/m);
});

test("verify-log checks a run log against the schema and names its bad lines", async (t) => {
  const { context, out, err, dir, setups } = setup(t, { env: {}, noConfig: true });
  const usage = "Usage: npm run nightshift -- verify-log <file>";
  const log = new RunLog({ dir: join(dir, "runs"), runId: "night-1", now: fakeClock() });
  log.append("run.started", { role: "supervisor", detail: { endAt: "2026-12-23T07:00:00.000Z" } });
  log.append("heartbeat", { role: "supervisor", detail: { beat: 1 } });

  // Without a run, a configuration or a credential; a relative path is one in the checkout.
  assert.equal(await main(["verify-log", "runs/night-1.jsonl"], context), EXIT_CODES.OK);
  assert.deepEqual(out.splice(0), [`${log.path}: 2 lines checked, all valid.`]);

  log.append("heartbeat");
  assert.equal(await main(["verify-log", log.path], context), EXIT_CODES.FAILURE);
  assert.deepEqual(out.splice(0), [
    "line 3: role is missing",
    `${log.path}: 1 bad line among 3 lines checked.`,
  ]);
  assert.deepEqual(err, []);

  // Exactly one file follows the command, and it is one that can be read.
  assert.equal(await main(["verify-log"], context), EXIT_CODES.USAGE);
  assert.equal(await main(["verify-log", log.path, log.path], context), EXIT_CODES.USAGE);
  assert.deepEqual(err.splice(0), [usage, usage]);
  assert.equal(await main(["verify-log", "runs/night-0.jsonl"], context), EXIT_CODES.FAILURE);
  assert.equal(err.length, 1);
  assert.match(String(err[0]), /^Cannot read the run log .*night-0\.jsonl: ENOENT/);
  assert.deepEqual(out, []);
  assert.deepEqual(setups, []);
  assert.match(usageOf("verify-log"), /^Usage: .* verify-log <file>$/m);
});

test("timeline writes a run log as one HTML page, without a run, a configuration or a credential", async (t) => {
  const { context, out, err, dir, setups } = setup(t, { env: {}, noConfig: true });
  const usage = "Usage: npm run nightshift -- timeline <run-log> --out <file.html>";
  const log = new RunLog({ dir: join(dir, "runs"), runId: "night-1", now: fakeClock() });
  log.append("item.started", { item: ITEM.id, role: "supervisor", detail: { title: ITEM.title } });
  log.append("step.started", { item: ITEM.id, role: "planner", detail: { step: "plan" } });
  log.append("step.finished", { item: ITEM.id, role: "planner", detail: { step: "plan" } });
  const page = join(dir, "timeline.html");

  // Relative paths are ones in the checkout.
  const argv = ["timeline", "runs/night-1.jsonl", "--out", "timeline.html"];
  assert.equal(await main(argv, context), EXIT_CODES.OK);
  assert.deepEqual(out.splice(0), [`Wrote ${page}`]);
  const html = readFileSync(page, "utf8");
  assert.ok(html.includes(`<span class="item-id">${ITEM.id}</span>`));
  assert.equal(html.split('<rect class="seg phase-plan"').length - 1, 1);
  assert.deepEqual(err, []);

  // Without a log or without --out nothing is written, and the exit code is the one of usage.
  rmSync(page);
  assert.equal(await main(["timeline", log.path], context), EXIT_CODES.USAGE);
  assert.equal(await main(["timeline", "--out", page], context), EXIT_CODES.USAGE);
  assert.deepEqual(err.splice(0), [usage, usage]);
  assert.equal(
    await main(["timeline", "runs/night-0.jsonl", "--out", page], context),
    EXIT_CODES.FAILURE,
  );
  assert.equal(err.length, 1);
  assert.match(String(err[0]), /^Cannot read the run log .*night-0\.jsonl: ENOENT/);
  assert.equal(existsSync(page), false);
  assert.deepEqual(out, []);
  assert.deepEqual(setups, []);
  assert.match(usageOf("timeline"), /^Usage: .* timeline <run-log> --out <file\.html>$/m);
});

test("memory lists and prunes the lessons of the checkout, without a configuration or a credential", async (t) => {
  const { context, out, err, dir, setups } = setup(t, { env: {}, noConfig: true });
  const kept = await memoryWith(t, statePaths(join(dir, ".nightshift")).memory, [
    {
      at: new Date(EVENING - 40 * 24 * HOUR).toISOString(),
      content: "Run the formatter after a bump.\nnpm run format",
    },
    {
      at: new Date(EVENING - HOUR).toISOString(),
      content: "Name a test file after its module.",
      tags: ["convention"],
    },
  ]);
  const [old, recent] = await kept.lessons();

  assert.equal(await main(["memory", "list", "--tag", "convention"], context), EXIT_CODES.OK);
  assert.equal(out.length, 1);
  assert.match(
    String(out.splice(0)[0]),
    new RegExp(`^${recent?.id} {2}[\\d-]{10} {2}lesson,convention {2}Name a test file after`),
  );
  assert.equal(await main(["memory", "list", JSON_FLAG], context), EXIT_CODES.OK);
  assert.deepEqual(
    JSON.parse(String(out.splice(0)[0])).map((row: { id: string }) => row.id),
    [old?.id, recent?.id],
  );

  // The age of a lesson is measured from the clock of the command.
  const prune = ["memory", "prune", "--older-than", "30"];
  assert.equal(await main([...prune, DRY_RUN_FLAG], context), EXIT_CODES.OK);
  assert.match(out.splice(0).join("\n"), /^Would remove {2}.*\nDry run: would remove 1 lesson /);
  assert.equal((await kept.lessons()).length, 2);
  assert.equal(await main(prune, context), EXIT_CODES.OK);
  assert.match(out.splice(0).join("\n"), /^Removed {2}.*\nRemoved 1 lesson older than 30 days\.$/);
  assert.deepEqual(await kept.lessons(), [recent]);
  assert.deepEqual(err, []);

  // Without a subcommand or with a bad one nothing is printed but the usage, with its exit code.
  assert.equal(await main(["memory"], context), EXIT_CODES.USAGE);
  assert.equal(await main(["memory", "prune"], context), EXIT_CODES.USAGE);
  assert.deepEqual(err, [MEMORY_USAGE, MEMORY_USAGE]);
  assert.deepEqual(out, []);
  assert.deepEqual(setups, []);
  assert.match(usageOf("memory"), /^Usage: .* memory list \[--tag <t>\] \[--json\]$/m);
  assert.match(usageOf("memory"), /^ {7}.* memory prune --older-than <days> \[--dry-run\]$/m);
});

test("quarantine adds, lists and removes the items of .nightshift/quarantine.json, without a configuration or a credential", async (t) => {
  const { context, out, err, dir, setups } = setup(t, { env: {}, noConfig: true });
  const file = join(dir, ".nightshift", "quarantine.json");
  const add = (id: string, reason: string) =>
    main(["quarantine", "add", id, REASON_FLAG, reason], context);

  assert.equal(await main(["quarantine", "list"], context), EXIT_CODES.OK);
  assert.deepEqual(out.splice(0), [NO_QUARANTINED]);
  assert.deepEqual(readdirSync(dir), []);

  assert.equal(await add("todo-1", "The owner is on it"), EXIT_CODES.OK);
  assert.equal(await add("github-issue-73", "Waits for a decision"), EXIT_CODES.OK);
  assert.deepEqual(out.splice(0), ["Quarantined todo-1.", "Quarantined github-issue-73."]);
  // A JSON array of the two fields, sorted by id, and nothing beside it: no temporary file stayed.
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), [
    { id: "github-issue-73", reason: "Waits for a decision" },
    { id: "todo-1", reason: "The owner is on it" },
  ]);
  assert.deepEqual(readdirSync(join(dir, ".nightshift")), ["quarantine.json"]);

  assert.equal(await main(["quarantine", "list"], context), EXIT_CODES.OK);
  assert.deepEqual(out.splice(0), [
    "github-issue-73\tWaits for a decision",
    "todo-1\tThe owner is on it",
  ]);
  assert.equal(await main(["quarantine", "remove", "todo-1"], context), EXIT_CODES.OK);
  assert.deepEqual(out.splice(0), ["Removed todo-1 from the quarantine list."]);
  assert.deepEqual(err, []);

  // Each failure is exit 1 and leaves the file as it is.
  const before = readFileSync(file, "utf8");
  assert.equal(await add("github-issue-73", "Another reason"), EXIT_CODES.FAILURE);
  assert.equal(await main(["quarantine", "remove", "todo-1"], context), EXIT_CODES.FAILURE);
  assert.equal(await main(["quarantine"], context), EXIT_CODES.FAILURE);
  assert.equal(await main(["quarantine", "add", "todo-2"], context), EXIT_CODES.FAILURE);
  assert.deepEqual(err.splice(0), [
    "github-issue-73 is already quarantined; nothing was changed.",
    "todo-1 is not quarantined; nothing was changed.",
    QUARANTINE_USAGE,
    QUARANTINE_USAGE,
  ]);
  assert.equal(readFileSync(file, "utf8"), before);
  writeFileSync(file, "{ not json");
  assert.equal(await main(["quarantine", "list"], context), EXIT_CODES.FAILURE);
  assert.deepEqual(err, [`The quarantine list ${file} cannot be read: it is not valid JSON`]);
  assert.equal(readFileSync(file, "utf8"), "{ not json");
  assert.deepEqual(out, []);
  assert.deepEqual(setups, []);
});

test("quarantine and its --reason are in the usage and in both completion scripts, from the command table", () => {
  const command = COMMAND_TABLE.commands.get("quarantine");

  assert.deepEqual(command?.flags, [REASON_FLAG]);
  assert.ok(
    USAGE.split("\n").some(
      (line) => line.startsWith("  quarantine ") && line.endsWith(String(command?.summary)),
    ),
  );
  assert.ok(usageOf("quarantine").startsWith(`${QUARANTINE_USAGE}\n\n`));
  assert.ok(usageOf("quarantine").includes("  --reason <text>  "));
  for (const shell of ["bash", "zsh"] as const) {
    const script = completionScript(shell, COMMAND_TABLE);
    assert.ok(script.includes("      quarantine) flags='--reason --config' ;;"), shell);
    assert.match(script, /candidates='[^']*\bquarantine\b[^']*'/, shell);
  }
});

test("start takes no quarantined item and names it as skipped in the run log", async (t) => {
  const { context, store, dir, deleted } = setup(t);
  const reason = "Waits for a decision";
  assert.equal(
    await main(["quarantine", "add", ITEM.id, REASON_FLAG, reason], context),
    EXIT_CODES.OK,
  );

  assert.equal(await main(["start"], context), EXIT_CODES.OK);

  const run = store.load();
  assert.ok(run);
  const logged = readRunLog(join(dir, "runs", `${run.runId}.jsonl`));
  assert.ok(!logged.some((entry) => entry.event === "item.started"));
  assert.deepEqual(logged.find((entry) => entry.event === "backlog.scanned")?.detail, {
    items: 1,
    pending: 0,
    skipped: [{ id: ITEM.id, reason }],
  });
  assert.equal(logged.at(-1)?.event, "run.finished");
  assert.deepEqual(logged.at(-1)?.detail, { items: 0 });
  assert.deepEqual(deleted, []);
  assert.equal(
    new Ledger({ path: statePaths(join(dir, ".nightshift")).ledger }).has(ITEM.id),
    false,
  );
});

test("start --dry-run leaves the quarantined items out of what it would take", async (t) => {
  const { commandRunner } = backlogCommands();
  const { context, out, err } = setup(t, {
    sources: ["dependencies", "todo"],
    context: { commandRunner },
  });
  const quarantined = "dependency-left-1.2.3";

  assert.equal(await main(["start", DRY_RUN_FLAG], context), EXIT_CODES.OK);
  assert.equal(out.splice(0).filter((line) => line.includes(quarantined)).length, 1);
  assert.equal(
    await main(["quarantine", "add", quarantined, REASON_FLAG, "Pinned"], context),
    EXIT_CODES.OK,
  );
  out.length = 0;

  assert.equal(await main(["start", DRY_RUN_FLAG], context), EXIT_CODES.OK);

  assert.equal(out.length, 2);
  assert.deepEqual(
    out.filter((line) => line.includes(quarantined)),
    [],
  );
  assert.deepEqual(err, []);
});

test("start fails closed on a quarantine list that cannot be read: no lock, no run, no item", async (t) => {
  for (const argv of [["start"], ["start", DRY_RUN_FLAG]]) {
    const { context, out, err, dir, store, setups, commands } = setup(t);
    const file = join(dir, ".nightshift", "quarantine.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{"id":"todo-1"}');

    assert.equal(await main(argv, context), EXIT_CODES.FAILURE, argv.join(" "));

    assert.deepEqual(err, [
      `nightshift start failed: The quarantine list ${file} cannot be read: it is not a JSON array`,
    ]);
    assert.deepEqual(out, []);
    // Nothing was touched: the list is all the state directory holds, and it is as it was.
    assert.deepEqual(readdirSync(join(dir, ".nightshift")), ["quarantine.json"]);
    assert.equal(readFileSync(file, "utf8"), '{"id":"todo-1"}');
    assert.deepEqual(readdirSync(dir).sort(), [".nightshift", "nightshift.config.json"]);
    assert.equal(store.load(), undefined);
    assert.deepEqual(setups, []);
    assert.deepEqual(commands, []);
  }
});

/** Every file under a directory with its text, to show that a command wrote nothing. */
function filesOf(dir: string): Record<string, string> {
  const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return Object.fromEntries(paths.map((path) => [path, readFileSync(path, "utf8")]));
}

/** A fake HTTP server that is asked for the status and the page, then stopped by SIGTERM. */
function visitedServer(signals: () => EventEmitter) {
  const answers: FakeAnswer[] = [];
  const server = fakeServer({
    onListen: () => {
      answers.push(server.request("GET", "/api/status"), server.request("GET", "/"));
      signals().emit("SIGTERM");
    },
  });
  return { server, answers };
}

test("dashboard serves the run, its log and the ledger on 127.0.0.1 and writes nothing", async (t) => {
  const { server, answers } = visitedServer(() => fixture.signals);
  const fixture = setup(t, {
    noConfig: true,
    env: {},
    context: { createServer: server.createServer },
  });
  const { context, out, err, dir, store, signals, setups, now } = fixture;
  const run = openRun(store, "07:00", now()).state;
  const log = new RunLog({ dir: join(dir, "runs"), runId: run.runId, now });
  log.append("run.started", { role: "supervisor" });
  log.append("item.started", { item: "todo-2", role: "supervisor" });
  log.append("step.started", { item: "todo-2", role: "coder", detail: { step: "code" } });
  const ledger = new Ledger({ path: statePaths(join(dir, ".nightshift")).ledger, now });
  const merged = ledger.record({ item: "todo-1", outcome: "merged", title: ITEM.title });
  const before = filesOf(dir);

  // Without a configuration or a credential, and with no supervisor running.
  assert.equal(await main(["dashboard", "--port", "8080"], context), EXIT_CODES.OK);

  assert.deepEqual(server.calls, ["create", "listen 127.0.0.1:8080", "close"]);
  assert.deepEqual(out, ["Dashboard: http://127.0.0.1:8080/ (read-only; Ctrl+C stops it)"]);
  assert.deepEqual(err, []);
  assert.deepEqual(
    answers.map((answer) => answer.status),
    [200, 200],
  );
  assert.deepEqual(JSON.parse(String(answers[0]?.body)), {
    run,
    item: "todo-2",
    step: "code",
    counts: { merged: 1, failed: 0, "needs-human": 0 },
    events: log.entries(),
    ledger: [merged],
  });
  assert.match(String(answers[1]?.body), /^<!doctype html>/);
  assert.deepEqual(filesOf(dir), before);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.deepEqual(setups, []);
});

test("dashboard before the first run serves nulls and empty collections, and creates no file", async (t) => {
  const { server, answers } = visitedServer(() => fixture.signals);
  const fixture = setup(t, {
    noConfig: true,
    env: {},
    context: { createServer: server.createServer },
  });

  assert.equal(await main(["dashboard", "--port", "1"], fixture.context), EXIT_CODES.OK);

  assert.equal(answers[0]?.status, 200);
  assert.deepEqual(JSON.parse(String(answers[0]?.body)), {
    run: null,
    item: null,
    step: null,
    counts: { merged: 0, failed: 0, "needs-human": 0 },
    events: [],
    ledger: [],
  });
  assert.deepEqual(readdirSync(fixture.dir), []);
});

test("dashboard without a usable port prints its usage, exits as a usage error and makes no server", async (t) => {
  const server = fakeServer();
  const { context, out, err, signals } = setup(t, {
    noConfig: true,
    env: {},
    context: { createServer: server.createServer },
  });
  const refused = [
    [],
    ["--port"],
    ["--port", "0"],
    ["--port", "65536"],
    ["--port", "abc"],
    ["--port", "80.5"],
    ["--port", "8080", "extra"],
    ["8080"],
    [JSON_FLAG],
  ];

  for (const args of refused) {
    assert.equal(
      await main(["dashboard", ...args], context),
      EXIT_CODES.USAGE,
      JSON.stringify(args),
    );
  }

  assert.deepEqual(
    err,
    refused.map(() => DASHBOARD_USAGE),
  );
  assert.deepEqual(out, []);
  assert.deepEqual(server.calls, []);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.match(usageOf("dashboard"), /^Usage: .* dashboard --port <1-65535>$/m);

  // The same with the server of node:http, which is never made either.
  const real = setup(t, { noConfig: true, env: {} });
  assert.equal(await main(["dashboard"], real.context), EXIT_CODES.USAGE);
  assert.deepEqual(real.err, [DASHBOARD_USAGE]);
});

test("dashboard on a port that cannot be listened on fails with the reason", async (t) => {
  const reason = "listen EADDRINUSE: address already in use 127.0.0.1:8080";
  const server = fakeServer({ fail: new Error(reason) });
  const { context, out, err, signals } = setup(t, {
    noConfig: true,
    env: {},
    context: { createServer: server.createServer },
  });

  assert.equal(await main(["dashboard", "--port", "8080"], context), EXIT_CODES.FAILURE);

  assert.deepEqual(err, [`nightshift dashboard failed: ${reason}`]);
  assert.deepEqual(out, []);
  assert.deepEqual(server.calls, ["create", "listen 127.0.0.1:8080"]);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});

/** The target repository of `cleanup-branches`: three branches of the crew, and what a delete answers. */
function remoteBranches(deletes: Record<string, { status: number; text?: string }> = {}) {
  const api = "https://api.github.com/repos/acme/app";
  const pull = (number: number, branch: string, state: string) => ({
    number,
    html_url: "",
    state,
    head: { ref: branch, sha: "sha" },
  });
  const { fetch, requests } = fakeFetch({
    [`GET ${api}/branches?`]: {
      json: [{ name: "night/open" }, { name: "main" }, { name: "night/done" }, { name: "night/b" }],
    },
    "night%2Fopen&": { json: [pull(4, "night/open", "open")] },
    "night%2Fdone&": { json: [pull(5, "night/done", "closed")] },
    "night%2Fb&": { json: [pull(6, "night/b", "closed")] },
    [`DELETE ${api}/git/refs/heads/night/done`]: deletes.done ?? { status: 204 },
    [`DELETE ${api}/git/refs/heads/night/b`]: deletes.b ?? { status: 204 },
  });
  const sent = (method: string) =>
    requests
      .filter((request) => request.method === method)
      .map((request) => request.url.slice(api.length));
  return { fetch, requests, sent };
}

test("cleanup-branches deletes the night/ branches whose pull requests are all closed, with the GitHub token alone", async (t) => {
  const remote = remoteBranches({ b: { status: 422, text: "Reference does not exist" } });
  const { context, out, err, setups, dir } = setup(t, {
    env: { GITHUB_TOKEN: "github-credential" },
    context: { fetch: remote.fetch },
  });

  assert.equal(await main(["cleanup-branches"], context), EXIT_CODES.OK);

  // One line per branch, in the order of the names.
  assert.deepEqual(out, [
    "night/b: already gone",
    "night/done: deleted",
    "night/open: kept (open pull request #4)",
  ]);
  assert.deepEqual(err, []);
  assert.deepEqual(remote.sent("DELETE"), [
    "/git/refs/heads/night/b",
    "/git/refs/heads/night/done",
  ]);
  assert.ok(
    remote.requests.every(
      (request) => request.headers.Authorization === "Bearer github-credential",
    ),
  );
  // No crew is hired, and nothing is written to the checkout.
  assert.deepEqual(setups, []);
  assert.deepEqual(readdirSync(dir), ["nightshift.config.json"]);
});

test("cleanup-branches --dry-run only reads, and prints what it would delete", async (t) => {
  const remote = remoteBranches();
  const { context, out, err } = setup(t, { context: { fetch: remote.fetch } });

  assert.equal(await main(["cleanup-branches", DRY_RUN_FLAG], context), EXIT_CODES.OK);

  assert.deepEqual(out, [
    "night/b: would delete",
    "night/done: would delete",
    "night/open: kept (open pull request #4)",
  ]);
  assert.deepEqual(err, []);
  assert.equal(remote.requests.length, 4);
  assert.deepEqual(remote.sent("DELETE"), []);
  assert.ok(remote.requests.every((request) => request.method === "GET"));
  assert.match(usageOf("cleanup-branches"), /^Usage: .* cleanup-branches \[--dry-run\]$/m);
});

test("cleanup-branches exits with 1 when a delete failed, and when the branches cannot be read", async (t) => {
  const remote = remoteBranches({ done: { status: 403, text: "Resource not accessible" } });
  const failing = setup(t, { context: { fetch: remote.fetch } });

  assert.equal(await main(["cleanup-branches"], failing.context), EXIT_CODES.FAILURE);

  // The delete after the one that failed is still sent, and every branch has its line.
  assert.deepEqual(failing.out, [
    "night/b: deleted",
    "night/done: failed (GitHub DELETE /repos/acme/app/git/refs/heads/night/done failed: 403 Resource not accessible)",
    "night/open: kept (open pull request #4)",
  ]);
  assert.deepEqual(failing.err, []);
  assert.equal(remote.sent("DELETE").length, 2);

  const refused = fakeFetch({
    "/branches?": { status: 401, json: { message: "Bad credentials" } },
  });
  const unread = setup(t, { context: { fetch: refused.fetch } });

  assert.equal(await main(["cleanup-branches"], unread.context), EXIT_CODES.FAILURE);

  assert.deepEqual(unread.out, []);
  assert.deepEqual(unread.err, [
    "nightshift cleanup-branches failed: GitHub GET /repos/acme/app/branches failed: 401 Bad credentials",
  ]);
  assert.equal(refused.requests.length, 1);
});

test("cleanup-branches and its --dry-run are in the usage and in both completion scripts, from the command table", () => {
  const command = COMMAND_TABLE.commands.get("cleanup-branches");

  assert.deepEqual(command?.flags, [DRY_RUN_FLAG]);
  assert.ok(
    USAGE.split("\n").some(
      (line) => line.startsWith("  cleanup-branches ") && line.endsWith(String(command?.summary)),
    ),
  );
  assert.ok(usageOf("cleanup-branches").includes("  --dry-run  "));
  for (const shell of ["bash", "zsh"] as const) {
    const script = completionScript(shell, COMMAND_TABLE);
    assert.ok(script.includes("      cleanup-branches) flags='--dry-run --config' ;;"), shell);
    assert.match(script, /candidates='[^']*\bcleanup-branches\b[^']*'/, shell);
  }
});

test("completion prints the script of a shell and nothing else, without a configuration or a credential", async (t) => {
  const { context, out, err, dir, setups } = setup(t, { env: {}, noConfig: true });

  for (const shell of ["bash", "zsh"] as const) {
    assert.equal(await main(["completion", shell], context), EXIT_CODES.OK);
    // One line of `out`: the script, whose last newline is the one `out` ends a line with.
    assert.deepEqual(out.splice(0), [completionScript(shell, COMMAND_TABLE).trimEnd()]);
  }
  // --config is taken as for every command, and the file it names is not opened.
  const missing = join(dir, "missing.json");
  assert.equal(await main(["completion", "bash", CONFIG_FLAG, missing], context), EXIT_CODES.OK);
  assert.equal(out.splice(0).length, 1);
  assert.deepEqual(err, []);

  // Exactly one shell follows the command, and it is bash or zsh.
  for (const argv of [["completion"], ["completion", "fish"], ["completion", "bash", "zsh"]]) {
    assert.equal(await main(argv, context), EXIT_CODES.USAGE, argv.join(" "));
  }
  assert.deepEqual(err, [COMPLETION_USAGE, COMPLETION_USAGE, COMPLETION_USAGE]);
  assert.equal(COMPLETION_USAGE, "Usage: npm run nightshift -- completion bash|zsh");
  assert.deepEqual(out, []);
  assert.deepEqual(setups, []);
  assert.deepEqual(readdirSync(dir), []);
  assert.match(usageOf("completion"), /^Usage: .* completion bash\|zsh$/m);
});

/** One command line, the checkout it runs in and the exit code of the failure it shows. */
interface FailureCase {
  readonly name: string;
  readonly argv: readonly string[];
  readonly code: ExitCode;
  /** @default a checkout with a configuration and every credential */
  readonly scenario?: Scenario;
  /** The files the checkout holds before the command runs, by their path in it. */
  readonly files?: Readonly<Record<string, string>>;
}

/** Runs one command line in a fresh checkout that holds the files, and returns its exit code. */
function runCli(t: TestContext, failure: Omit<FailureCase, "code">): Promise<ExitCode> {
  const { dir, context } = setup(t, failure.scenario);
  for (const [path, text] of Object.entries(failure.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return main(failure.argv, context);
}

/** The main failure of every command: what goes wrong first when it is run by hand. */
function mainFailures(): FailureCase[] {
  const { USAGE: usage, CONFIG: config, FAILURE: failure, LOCK_HELD: lockHeld } = EXIT_CODES;
  const bare: Scenario = { env: {}, noConfig: true };
  const log = "runs/night-0.jsonl";
  return [
    { name: "an unknown command", argv: ["deploy"], code: usage },
    { name: "no command", argv: [], code: usage },
    { name: "start without a credential", argv: ["start"], scenario: { env: {} }, code: config },
    {
      name: "start without a configuration",
      argv: ["start"],
      scenario: { noConfig: true },
      code: config,
    },
    {
      name: "start beside a live supervisor",
      argv: ["start"],
      scenario: { context: { pid: SUPERVISOR_PID, isAlive: () => true } },
      files: { ".nightshift/supervisor.lock": HOLDER_LOCK },
      code: lockHeld,
    },
    {
      name: "start --dry-run without a credential",
      argv: ["start", DRY_RUN_FLAG],
      scenario: { env: {} },
      code: config,
    },
    { name: "status with an argument", argv: ["status", "extra"], code: usage },
    { name: "report without a run", argv: ["report"], code: failure },
    {
      name: "scout without the credential of its source",
      argv: ["scout"],
      scenario: { env: {}, sources: ["sonar"] },
      code: config,
    },
    {
      name: "doctor with a failed check",
      argv: ["doctor"],
      scenario: { env: {}, context: readyMachine().context },
      code: failure,
    },
    { name: "config without a configuration", argv: ["config"], scenario: bare, code: config },
    {
      name: "history of a corrupt log",
      argv: ["history"],
      scenario: bare,
      files: { [log]: "not json\n{}\n" },
      code: failure,
    },
    { name: "verify-log without a file", argv: ["verify-log"], scenario: bare, code: usage },
    {
      name: "verify-log of a bad line",
      argv: ["verify-log", log],
      scenario: bare,
      files: { [log]: "not json\n" },
      code: failure,
    },
    { name: "dashboard without a port", argv: ["dashboard"], scenario: bare, code: usage },
    { name: "timeline without --out", argv: ["timeline", log], scenario: bare, code: usage },
    {
      name: "timeline of a log that is not there",
      argv: ["timeline", log, "--out", "timeline.html"],
      scenario: bare,
      code: failure,
    },
    { name: "memory without a subcommand", argv: ["memory"], scenario: bare, code: usage },
    {
      name: "memory prune without --older-than",
      argv: ["memory", "prune"],
      scenario: bare,
      code: usage,
    },
    {
      name: "quarantine without a subcommand",
      argv: ["quarantine"],
      scenario: bare,
      code: failure,
    },
    {
      name: "quarantine remove of an item that is not listed",
      argv: ["quarantine", "remove", "todo-1"],
      scenario: bare,
      code: failure,
    },
    {
      name: "start with a quarantine list that cannot be read",
      argv: ["start"],
      files: { ".nightshift/quarantine.json": "not json" },
      code: failure,
    },
    {
      name: "cleanup-branches without the GitHub token",
      argv: ["cleanup-branches"],
      scenario: { env: {} },
      code: config,
    },
    {
      name: "cleanup-branches with an argument",
      argv: ["cleanup-branches", "night/todo-1"],
      code: usage,
    },
    { name: "completion without a shell", argv: ["completion"], scenario: bare, code: usage },
  ];
}

test("every command has the exit code of its main failure", async (t) => {
  for (const failure of mainFailures()) {
    assert.equal(await runCli(t, failure), failure.code, failure.name);
  }
});

test("a line without a command, or with arguments its command does not take, prints the usage", async (t) => {
  const { context, out, err } = setup(t);

  for (const argv of [[], [""], ["status", "extra"], ["report", "help"]]) {
    assert.equal(await main(argv, context), EXIT_CODES.USAGE);
  }
  assert.deepEqual(err, [USAGE, USAGE, USAGE, USAGE]);
  assert.deepEqual(out, []);
});

test("help prints the usage of the program: every command with its summary, and --config with its default", async (t) => {
  const { context, out, err, dir, setups } = setup(t, { env: {}, noConfig: true });

  // A help word alone, or before another: the usage that was asked for is not an error.
  const asked = [["help"], ["--help"], ["-h"], ["help", "help"], ["--help", "-h"], ["", "--help"]];
  for (const argv of asked) {
    assert.equal(await main(argv, context), EXIT_CODES.OK, argv.join(" "));
  }
  assert.deepEqual(
    out,
    asked.map(() => USAGE),
  );
  assert.deepEqual(err, []);
  assert.deepEqual(setups, []);
  assert.deepEqual(readdirSync(dir), []);

  assert.equal(USAGE, programUsage(COMMAND_TABLE));
  assert.match(USAGE, /^Usage: npm run nightshift -- <command> \[--config <path>\]\n/);
  const lines = USAGE.split("\n");
  for (const [name, command] of COMMAND_TABLE.commands) {
    const line = lines.find((text) => text.startsWith(`  ${name} `));
    assert.ok(line?.endsWith(`  ${command.summary}`), name);
  }
  assert.ok(
    lines.includes(
      `  --config <path>  the configuration file, for every command (default: ${CONFIG_ENV}, then ./${DEFAULT_CONFIG_PATH})`,
    ),
  );
  assert.ok(
    lines.includes(
      'Run "npm run nightshift -- help <command>" for the flags and an example of a command.',
    ),
  );
});

test("<command> --help and help <command> print the usage of every command, and run nothing of it", async (t) => {
  // Without a configuration or a credential a command that ran would fail, and say so.
  const { context, out, err, dir, setups } = setup(t, { env: {}, noConfig: true });
  const config = COMMAND_TABLE.globalOptions.map((option) => option.name);
  assert.deepEqual(config, [CONFIG_FLAG]);

  for (const [name, command] of COMMAND_TABLE.commands) {
    for (const argv of [
      [name, "--help"],
      ["help", name],
      [name, "-h"],
      ["--help", name],
    ]) {
      assert.equal(await main(argv, context), EXIT_CODES.OK, argv.join(" "));
    }
    const [text = "", ...same] = out.splice(0);
    assert.deepEqual(same, [text, text, text], name);
    assert.equal(text, usageOf(name));

    const lines = text.split("\n");
    for (const form of command.synopsis) {
      assert.ok(
        lines.some((line) => line.endsWith(` npm run nightshift -- ${form}`)),
        form,
      );
    }
    assert.equal(lines[command.synopsis.length + 1], command.summary);
    for (const option of command.options) {
      const line = lines.find((flag) => flag.startsWith(`  ${option.name} `));
      assert.ok(line?.endsWith(`  ${option.description}`), `${name} ${option.name}`);
    }
    assert.ok(lines.some((line) => line.startsWith(`  ${CONFIG_FLAG} <path>  `)));
    assert.ok(
      lines.some((line) =>
        line.endsWith(`(default: ${CONFIG_ENV}, then ./${DEFAULT_CONFIG_PATH})`),
      ),
    );
    assert.equal(lines.filter((line) => line === "Example:").length, 1);
    assert.deepEqual(lines.slice(-2), ["Example:", `  npm run nightshift -- ${command.example}`]);
  }
  assert.deepEqual(err, []);
  assert.deepEqual(setups, []);
  assert.deepEqual(readdirSync(dir), []);
});

test("a help flag anywhere after the name of a command prints its usage, whatever else the line holds", async (t) => {
  const { context, out, err, dir, setups } = setup(t, { env: {}, noConfig: true });

  for (const argv of [
    ["start", DRY_RUN_FLAG, "--help"],
    ["start", "--help", "extra"],
    ["verify-log", "--help", "missing.jsonl"],
    ["memory", "prune", "--older-than", "-h"],
    ["status", CONFIG_FLAG, "night.json", "--help"],
    [CONFIG_FLAG, "night.json", "help", "doctor", "extra"],
  ]) {
    const command = argv.find((word) => COMMAND_TABLE.commands.has(word)) ?? "";
    assert.equal(await main(argv, context), EXIT_CODES.OK, argv.join(" "));
    assert.deepEqual(out.splice(0), [usageOf(command)], argv.join(" "));
  }
  assert.deepEqual(err, []);

  // Only a flag asks: after a command the word `help` is an argument like any other.
  assert.equal(await main(["verify-log", "help"], context), EXIT_CODES.FAILURE);
  assert.match(String(err.splice(0)[0]), /^Cannot read the run log /);
  assert.deepEqual(out, []);
  assert.deepEqual(setups, []);
  assert.deepEqual(readdirSync(dir), []);
});

test("a word that is not a command is answered on standard error, with the command it is close to", async (t) => {
  const { context, out, err, setups } = setup(t);
  const near = `unknown command: docter\nDid you mean "doctor"?\n${USAGE}`;

  for (const argv of [["docter"], ["help", "docter"], ["docter", "--help"], ["docter", "x"]]) {
    assert.equal(await main(argv, context), EXIT_CODES.USAGE, argv.join(" "));
  }
  assert.deepEqual(err.splice(0), [near, near, near, near]);
  assert.deepEqual(near.split("\n").slice(0, 3), [
    "unknown command: docter",
    'Did you mean "doctor"?',
    "Usage: npm run nightshift -- <command> [--config <path>]",
  ]);

  // One letter away or two is close, and the nearest command is the one named.
  assert.equal(await main(["stat"], context), EXIT_CODES.USAGE);
  assert.equal(await main(["statsu"], context), EXIT_CODES.USAGE);
  assert.deepEqual(
    err.splice(0).map((text) => text.split("\n")[1]),
    ['Did you mean "start"?', 'Did you mean "status"?'],
  );

  // Far from every command, a word gets no suggestion: the usage follows it at once.
  for (const word of ["xyzzy", "deploy", "constructor", "--verbose"]) {
    assert.equal(await main([word], context), EXIT_CODES.USAGE, word);
    assert.deepEqual(err.splice(0), [unknownAnswer(word)], word);
  }
  assert.equal(await main(["help", "me"], context), EXIT_CODES.USAGE);
  assert.deepEqual(err, [unknownAnswer("me")]);
  assert.deepEqual(out, []);
  assert.deepEqual(setups, []);
});

test("every command of the table states its usage once: a summary, a synopsis, its flags and one example", () => {
  const { commands, globalFlags, globalOptions } = COMMAND_TABLE;

  for (const [name, command] of commands) {
    assert.notEqual(command.summary.trim(), "", name);
    assert.ok(command.synopsis.length > 0, name);
    // Every form and the example are lines of this command.
    for (const line of [...command.synopsis, command.example]) {
      assert.ok(line === name || line.startsWith(`${name} `), `${name}: ${line}`);
    }
    // The flags are stated once: the ones the completion offers are the ones the usage explains.
    assert.deepEqual(
      command.options.map((option) => option.name),
      command.flags,
      name,
    );
    for (const option of command.options) {
      const label = option.value === undefined ? option.name : `${option.name} ${option.value}`;
      assert.ok(
        command.synopsis.some((form) => form.includes(label)),
        `${name} ${label}`,
      );
      assert.notEqual(option.description.trim(), "", `${name} ${option.name}`);
    }
  }
  assert.deepEqual([...(commands.get("memory")?.flags ?? [])].sort(), [...MEMORY_FLAGS].sort());
  assert.deepEqual(
    globalOptions.map((option) => option.name),
    globalFlags,
  );
  assert.equal(globalOptions[0]?.default, `${CONFIG_ENV}, then ./${DEFAULT_CONFIG_PATH}`);

  // The synopsis of a command is the usage it prints itself for a line that is wrong.
  for (const [name, own] of [
    ["verify-log", VERIFY_LOG_USAGE],
    ["dashboard", DASHBOARD_USAGE],
    ["timeline", TIMELINE_USAGE],
    ["memory", MEMORY_USAGE],
    ["quarantine", QUARANTINE_USAGE],
    ["completion", COMPLETION_USAGE],
  ] as const) {
    assert.ok(usageOf(name).startsWith(`${own}\n\n`), name);
  }
});

test("the nightshift script runs a command as a process of its own", (t) => {
  const dir = tempDir(t);
  const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;

  const status = spawnSync(process.execPath, [CLI, "status"], { cwd: dir, env, encoding: "utf8" });
  const unknown = spawnSync(process.execPath, [CLI], { cwd: dir, env, encoding: "utf8" });
  const typo = spawnSync(process.execPath, [CLI, "docter"], { cwd: dir, env, encoding: "utf8" });
  const help = spawnSync(process.execPath, [CLI, "doctor", "--help"], {
    cwd: dir,
    env,
    encoding: "utf8",
  });
  const json = spawnSync(process.execPath, [CLI, "status", JSON_FLAG], {
    cwd: dir,
    env,
    encoding: "utf8",
  });
  const script = spawnSync(process.execPath, [CLI, "completion", "zsh"], {
    cwd: dir,
    env,
    encoding: "utf8",
  });

  // Standard output is the script alone, with the one newline that ends it.
  assert.equal(script.status, EXIT_CODES.OK, script.stderr);
  assert.equal(script.stdout, completionScript("zsh", COMMAND_TABLE));
  assert.equal(script.stderr, "");
  assert.equal(status.status, EXIT_CODES.OK, status.stderr);
  assert.match(status.stdout, /^No run yet\./);
  assert.equal(json.status, EXIT_CODES.OK, json.stderr);
  assert.equal(json.stdout, `${NO_RUN_JSON}\n`);
  assert.equal(unknown.status, EXIT_CODES.USAGE);
  assert.match(unknown.stderr, /^Usage: npm run nightshift -- <command>/);
  // A word that is not a command: the answer is on standard error alone, with the usage code.
  assert.equal(typo.status, EXIT_CODES.USAGE);
  assert.equal(typo.stdout, "");
  assert.equal(typo.stderr, `unknown command: docter\nDid you mean "doctor"?\n${USAGE}\n`);
  // The usage of a command that was asked for: on standard output alone, and no check is run.
  assert.equal(help.status, EXIT_CODES.OK, help.stderr);
  assert.equal(help.stdout, `${usageOf("doctor")}\n`);
  assert.equal(help.stderr, "");
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CheckpointStore } from "../src/checkpoint.ts";
import {
  type CliContext,
  EXIT_CONFIG,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  main,
  USAGE,
} from "../src/cli.ts";
import { type Crew, type CrewSetup, statePaths } from "../src/crew.ts";
import type { BacklogItem } from "../src/item.ts";
import { Ledger } from "../src/ledger.ts";
import { readRunLog } from "../src/runlog.ts";
import { openRun, type RunState, RunStateStore } from "../src/runstate.ts";
import type { CommandResult } from "../src/worktree.ts";
import { manualTimers, tempDir } from "./helpers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

// Ten in the evening on the local clock, the clock the end time is read on: nine hours to 07:00.
const EVENING = new Date(2026, 11, 22, 22, 0, 0).getTime();
const HOUR = 3_600_000;

const ENV = {
  ANTHROPIC_API_KEY: "model-credential",
  GITHUB_TOKEN: "github-credential",
  SONARQUBE_TOKEN: "sonar-credential",
};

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

test("start works until the end time, closes the run and pushes its log", async (t) => {
  const reported: RunState[] = [];
  const fixture = setup(t, {
    context: {
      report: async (run) => {
        reported.push(run);
        return "reports/2026-12-23.md";
      },
    },
  });
  const { context, out, commands, setups, signals, store, events, dir } = fixture;

  const code = await main(["start"], context);

  assert.equal(code, EXIT_OK);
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
  assert.equal(logged.at(-1), "run.finished");
  // The Reporter was given the run while it was still open.
  const { finishedAt: _finishedAt, ...open } = run;
  assert.deepEqual(reported, [open]);
  // The crew got the configuration with the checkout as an absolute path, and was released.
  assert.equal(setups.length, 1);
  assert.equal(setups[0]?.config.target.path, dir);
  assert.equal(setups[0]?.stateDir, join(dir, ".nightshift"));
  assert.equal(setups[0]?.settings.reportIssue, false);
  assert.equal(fixture.disposed(), 1);
  // The crew works on its own repository here: the log goes to it with the token.
  const file = join("runs", `${run.runId}.jsonl`);
  assert.deepEqual(commands.slice(-2), [
    `${dir} git pull --rebase --autostash https://github.com/acme/app.git main`,
    `${dir} git push https://github.com/acme/app.git HEAD:refs/heads/main`,
  ]);
  assert.ok(commands.includes(`${dir} git commit -m Log night shift run ${run.runId} -- ${file}`));
  assert.equal(signals.listenerCount("SIGTERM"), 0);

  const statusCode = await main(["status"], context);

  assert.equal(statusCode, EXIT_OK);
  const lines = String(out.at(-1)).split("\n");
  assert.equal(lines[0], `Run ${run.runId}: finished`);
  assert.equal(lines[2], "Current item: none");
  assert.equal(lines[3], "This run: 1 merged, 0 failed, 0 left for a human");
});

test("a second start during the run carries on with it", async (t) => {
  const { context, out, store, events, setTime } = setup(t);
  const first = openRun(store, "07:00", new Date(EVENING)).state;
  setTime(EVENING + 2 * HOUR);

  assert.equal(await main(["start"], context), EXIT_OK);

  assert.equal(out[0], `Run ${first.runId} resumed; it ends at ${first.endAt}.`);
  assert.equal(events(first.runId)[0], "run.resumed");
  assert.equal(store.load()?.restarts, 1);
  assert.equal(store.load()?.runId, first.runId);
});

test("a run found after its end time is closed, and a new one starts", async (t) => {
  const { context, out, store, events, setTime } = setup(t);
  const stale = openRun(store, "07:00", new Date(EVENING)).state;
  setTime(EVENING + 24 * HOUR);

  assert.equal(await main(["start"], context), EXIT_OK);

  assert.deepEqual(events(stale.runId), ["run.resumed", "run.finished"]);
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

  assert.equal(code, EXIT_OK);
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

test("a second signal ends the process at once", async (t) => {
  const fixture = setup(t, {
    play: () => {
      fixture.signals.emit("SIGINT");
      fixture.signals.emit("SIGTERM");
      return "interrupted";
    },
  });

  await main(["start"], fixture.context);

  assert.deepEqual(fixture.exits, [EXIT_FAILED]);
});

test("start without a configuration or a credential is a configuration error", async (t) => {
  const missing = setup(t, { noConfig: true });
  assert.equal(await main(["start"], missing.context), EXIT_CONFIG);
  assert.match(String(missing.err[0]), /nightshift\.config\.json does not exist/);

  const bare = setup(t, { env: { GITHUB_TOKEN: "github-credential" } });
  assert.equal(await main(["start"], bare.context), EXIT_CONFIG);
  assert.match(String(bare.err[0]), /ANTHROPIC_API_KEY is not set/);
  assert.match(String(bare.err[0]), /SONARQUBE_TOKEN is not set/);
  assert.doesNotMatch(bare.err.join("\n"), /github-credential/);
  assert.equal(bare.store.load(), undefined);
  assert.equal(EXIT_CONFIG, 78);
});

test("a command that throws is a failure with its message", async (t) => {
  const { context, err, signals } = setup(t, {
    context: {
      createCrew: () => {
        throw new Error("no model provider");
      },
    },
  });

  assert.equal(await main(["start"], context), EXIT_FAILED);
  assert.deepEqual(err, ["nightshift start failed: no model provider"]);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
});

test("status before the first run says how to start one", async (t) => {
  const { context, out } = setup(t, { noConfig: true, env: {} });

  assert.equal(await main(["status"], context), EXIT_OK);
  assert.match(String(out[0]), /^No run yet\./);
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

  assert.equal(await main(["scout"], context), EXIT_OK);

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

  assert.equal(await main(["scout"], context), EXIT_OK);

  assert.match(String(out[0]), / off by one \[merged\]$/);
  assert.equal(out[2], "2 items in the backlog, 1 not in the ledger.");
});

test("scout reports a source that failed and asks only for the credentials it needs", async (t) => {
  const failing = setup(t, { env: {}, command: { exitCode: 2, stdout: "", stderr: "fatal: no" } });
  assert.equal(await main(["scout"], failing.context), EXIT_FAILED);
  assert.equal(failing.out[0], "0 items in the backlog, 0 not in the ledger.");
  assert.match(String(failing.err[0]), /^The todo source failed: /);

  const sonar = setup(t, { env: { GITHUB_TOKEN: "x" }, sources: ["sonar", "github-issues"] });
  assert.equal(await main(["scout"], sonar.context), EXIT_CONFIG);
  assert.deepEqual(sonar.err, [
    "Invalid configuration:\n- environment variable SONARQUBE_TOKEN is not set",
  ]);
});

test("report needs a run and the Reporter", async (t) => {
  const { context, out, err, store } = setup(t);

  assert.equal(await main(["report"], context), EXIT_FAILED);
  assert.match(String(err[0]), /^No run yet/);

  const run = openRun(store, "07:00", new Date(EVENING)).state;
  assert.equal(await main(["report"], context), EXIT_FAILED);
  assert.match(String(err[1]), /^The Reporter is not built yet/);

  const written: string[] = [];
  const withReporter = {
    ...context,
    report: async (reported: RunState) => {
      written.push(reported.runId);
      return "reports/2026-12-23.md";
    },
  };
  assert.equal(await main(["report"], withReporter), EXIT_OK);
  assert.deepEqual(written, [run.runId]);
  assert.equal(out.at(-1), "Wrote reports/2026-12-23.md");
});

test("anything but one known command prints the usage", async (t) => {
  const { context, out, err } = setup(t);

  for (const argv of [[], ["deploy"], ["constructor"], ["status", "extra"], ["help", "me"]]) {
    assert.equal(await main(argv, context), EXIT_USAGE);
  }
  assert.deepEqual(err, [USAGE, USAGE, USAGE, USAGE, USAGE]);
  assert.deepEqual(out, []);
  for (const flag of ["help", "--help", "-h"]) {
    assert.equal(await main([flag], context), EXIT_OK);
  }
  assert.deepEqual(out, [USAGE, USAGE, USAGE]);
  for (const command of ["start", "status", "report", "scout"]) {
    assert.match(USAGE, new RegExp(`^ {2}${command} `, "m"));
  }
});

test("the nightshift script runs a command as a process of its own", (t) => {
  const dir = tempDir(t);
  const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;

  const status = spawnSync(process.execPath, [CLI, "status"], { cwd: dir, env, encoding: "utf8" });
  const unknown = spawnSync(process.execPath, [CLI], { cwd: dir, env, encoding: "utf8" });

  assert.equal(status.status, EXIT_OK, status.stderr);
  assert.match(status.stdout, /^No run yet\./);
  assert.equal(unknown.status, EXIT_USAGE);
  assert.match(unknown.stderr, /^Usage: npm run nightshift -- <command>/);
});

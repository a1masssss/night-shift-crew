import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  InMemorySubagentSessionStore,
  type JsonObject,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand,
  type SubagentSessionRecord,
  SubagentSupervisor,
} from "@future-agi/omega-core";
import {
  createTirionSandbox,
  createTirionSupervisor,
  parseTirionResult,
  type TirionRunRequest,
  TirionWorker,
  type TirionWorkerOptions,
  tirionArgs,
  tirionSessionAlias,
} from "../src/tirion.ts";
import { tempDir } from "./helpers.ts";

/** What the fake Tirion does on one run. */
interface FakeRun {
  readonly exitCode?: number;
  /** Written to `--result-file`; nothing is written when absent. */
  readonly result?: JsonObject;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly timedOut?: boolean;
}

function argAfter(command: SandboxRunCommand, flag: string): string {
  const args = command.args ?? [];
  return args[args.indexOf(flag) + 1] ?? "";
}

/** A sandbox that runs no process: each `run` is answered by the next scripted fake run. */
function fakeSandbox(runs: readonly FakeRun[]) {
  const commands: SandboxRunCommand[] = [];
  const unused = (): never => {
    throw new Error("not used");
  };
  const sandbox: Sandbox = {
    mode: "local",
    run: async (command): Promise<SandboxCommandResult> => {
      const fake = runs[commands.length] ?? {};
      commands.push(command);
      if (fake.result)
        writeFileSync(argAfter(command, "--result-file"), JSON.stringify(fake.result));
      return {
        exitCode: fake.exitCode ?? 0,
        stdout: fake.stdout ?? "",
        stderr: fake.stderr ?? "",
        timedOut: fake.timedOut ?? false,
      };
    },
    readFile: unused,
    writeFile: unused,
    listFiles: unused,
  };
  return { sandbox, commands };
}

const REQUEST: TirionRunRequest = {
  item: "todo-1",
  label: "round-0",
  prompt: "Implement the brief.",
  worktree: "/repo/.nightshift/worktrees/todo-1",
};

const SUCCESS: FakeRun = {
  result: { session_id: "sess_abc1", exit_code: 0, final_text: "Done." },
};
const CONNECTION_LOST: FakeRun = {
  exitCode: 75,
  result: { session_id: "sess_abc1", exit_code: 75, final_text: "" },
};

function worker(dir: string, runs: readonly FakeRun[], options: Partial<TirionWorkerOptions> = {}) {
  const { sandbox, commands } = fakeSandbox(runs);
  const sleeps: number[] = [];
  const events: unknown[] = [];
  const tirion = new TirionWorker({
    supervisor: new SubagentSupervisor({ store: new InMemorySubagentSessionStore() }),
    sandbox,
    evidenceDir: join(dir, "tirion"),
    timeoutMs: 30 * 60_000,
    sleep: async (ms) => void sleeps.push(ms),
    onEvent: (event, item, detail) => void events.push([event, item, detail]),
    ...options,
  });
  return { tirion, commands, sleeps, events };
}

test("the command line has the shape the spec gives", () => {
  const shared = { worktree: "/w", resultFile: "/e/r.json", timeoutSeconds: 1800 };
  const head = [
    ...["--prompt", "-", "--cd", "/w", "--format", "result-json", "--result-file", "/e/r.json"],
    ...["--prompt-permission-mode", "fail-on-ask", "--timeout", "1800"],
  ];

  assert.deepEqual(tirionArgs({ ...shared, sessionAlias: "night-todo-1" }), [
    ...head,
    ...["--session-id", "night-todo-1", "--resume-existing"],
  ]);
  assert.deepEqual(
    tirionArgs({ ...shared, sessionAlias: "night-todo-1", resume: "sess_abc1", extraArgs: ["-q"] }),
    [...head, "--resume", "sess_abc1", "-q"],
  );
});

test("an item's session id is one Tirion accepts", () => {
  assert.equal(tirionSessionAlias("todo-1"), "night-todo-1");
  assert.match(tirionSessionAlias("sonar:AX/y z#1"), /^night-sonar-ax-y-z-1-[0-9a-f]{8}$/);
});

test("reads the fields of a result-json document", () => {
  const text = JSON.stringify({
    schema_version: 1,
    session_id: "sess_abc1",
    exit_code: 0,
    exit_classification: "success",
    final_text: "Done.",
  });

  assert.deepEqual(parseTirionResult(text), {
    sessionId: "sess_abc1",
    exitCode: 0,
    classification: "success",
    finalText: "Done.",
  });
  assert.deepEqual(parseTirionResult("{}"), { finalText: "" });
  assert.equal(parseTirionResult("not json"), undefined);
  assert.equal(parseTirionResult("[1]"), undefined);
  assert.equal(parseTirionResult(""), undefined);
});

test("runs Tirion as a subagent with the prompt on stdin and an explicit time limit", async (t) => {
  const dir = tempDir(t);
  const { tirion, commands, sleeps, events } = worker(dir, [SUCCESS]);

  const result = await tirion.run(REQUEST);

  const resultFile = join(dir, "tirion", "todo-1", "round-0-1.result.json");
  assert.deepEqual(result, {
    ok: true,
    status: "succeeded",
    exitCode: 0,
    finalText: "Done.",
    attempts: 1,
    resultFile,
    sessionId: "sess_abc1",
  });
  assert.equal(commands.length, 1);
  const [command] = commands;
  assert.equal(command?.command, "tirion");
  assert.equal(command?.stdin, "Implement the brief.");
  // Tirion's own limit of 30 minutes, and a minute more before Omega stops the process.
  assert.equal(argAfter(command as SandboxRunCommand, "--timeout"), "1800");
  assert.equal(command?.timeoutMs, 31 * 60_000);
  assert.equal(argAfter(command as SandboxRunCommand, "--cd"), REQUEST.worktree);
  assert.equal(argAfter(command as SandboxRunCommand, "--result-file"), resultFile);
  assert.equal(argAfter(command as SandboxRunCommand, "--session-id"), "night-todo-1");
  assert.equal(
    command?.env?.TIRION_SESSION_EXPORT_FILE,
    join(dir, "tirion", "todo-1", "round-0-1.session.json"),
  );
  assert.deepEqual(sleeps, []);
  assert.deepEqual(events, [
    ["tirion.started", "todo-1", { label: "round-0", attempt: 1, resumed: false }],
    [
      "tirion.finished",
      "todo-1",
      { label: "round-0", attempt: 1, status: "succeeded", exitCode: 0, session: "sess_abc1" },
    ],
  ]);
});

test("continues a known session with --resume", async (t) => {
  const { tirion, commands } = worker(tempDir(t), [SUCCESS]);

  const result = await tirion.run({ ...REQUEST, label: "round-1", resume: "sess_abc1" });

  assert.equal(result.ok, true);
  assert.equal(argAfter(commands[0] as SandboxRunCommand, "--resume"), "sess_abc1");
  assert.equal(commands[0]?.args?.includes("--session-id"), false);
});

test("exit code 75 is retried with a growing wait, in the session the lost run opened", async (t) => {
  const { tirion, commands, sleeps } = worker(tempDir(t), [
    CONNECTION_LOST,
    CONNECTION_LOST,
    SUCCESS,
  ]);

  const result = await tirion.run(REQUEST);

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.match(result.resultFile, /round-0-3\.result\.json$/);
  assert.deepEqual(sleeps, [30_000, 60_000]);
  assert.equal(commands[0]?.args?.includes("--resume"), false);
  assert.equal(argAfter(commands[1] as SandboxRunCommand, "--resume"), "sess_abc1");
  assert.equal(argAfter(commands[2] as SandboxRunCommand, "--resume"), "sess_abc1");
});

test("gives up after 3 retries of exit code 75", async (t) => {
  const lost = Array.from({ length: 6 }, () => CONNECTION_LOST);
  const { tirion, commands, sleeps } = worker(tempDir(t), lost, { backoffMs: 10 });

  const result = await tirion.run(REQUEST);

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 75);
  assert.equal(result.attempts, 4);
  assert.equal(commands.length, 4);
  assert.deepEqual(sleeps, [10, 20, 40]);
  assert.match(String(result.error), /exited with code 75/);
});

test("waits on a timer of its own when given none", async (t) => {
  const { sandbox, commands } = fakeSandbox([CONNECTION_LOST, SUCCESS]);
  const tirion = new TirionWorker({
    supervisor: new SubagentSupervisor({ store: new InMemorySubagentSessionStore() }),
    sandbox,
    evidenceDir: tempDir(t),
    timeoutMs: 1000,
    backoffMs: 0,
  });

  const result = await tirion.run(REQUEST);

  assert.equal(result.ok, true);
  assert.equal(commands.length, 2);
});

test("any other failure is one failed attempt, not retried", async (t) => {
  const failed: FakeRun = { exitCode: 2, stderr: "error: the worktree is not a git checkout\n" };
  const { tirion, commands, sleeps, events } = worker(tempDir(t), [failed, SUCCESS]);

  const result = await tirion.run(REQUEST);

  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 2);
  assert.equal(result.attempts, 1);
  assert.equal(result.sessionId, undefined);
  assert.equal(result.finalText, "");
  assert.match(
    String(result.error),
    /exited with code 2.*\nerror: the worktree is not a git checkout$/,
  );
  assert.equal(commands.length, 1);
  assert.deepEqual(sleeps, []);
  assert.deepEqual(events.at(-1), [
    "tirion.finished",
    "todo-1",
    { label: "round-0", attempt: 1, status: "failed", exitCode: 2 },
  ]);
});

test("a run stopped at the time limit is a failed attempt that keeps its session", async (t) => {
  const { tirion } = worker(tempDir(t), [{ exitCode: 1, timedOut: true }]);

  const result = await tirion.run({ ...REQUEST, resume: "sess_abc1" });

  assert.equal(result.ok, false);
  assert.equal(result.status, "timed_out");
  assert.equal(result.sessionId, "sess_abc1");
  assert.match(String(result.error), /timed out/);
});

test("never reads the result file of the run it repeats", async (t) => {
  const dir = tempDir(t);
  const { tirion } = worker(dir, [
    { stdout: JSON.stringify({ session_id: "sess_new1", final_text: "From stdout." }) },
  ]);
  const stale = join(tirion.evidencePath("todo-1"), "round-0-1.result.json");
  mkdirSync(tirion.evidencePath("todo-1"), { recursive: true });
  writeFileSync(stale, JSON.stringify({ session_id: "sess_old1", final_text: "Stale." }));

  const result = await tirion.run(REQUEST);

  // Without a result file the aggregate on standard output is read instead.
  assert.equal(result.sessionId, "sess_new1");
  assert.equal(result.finalText, "From stdout.");
  assert.equal(existsSync(stale), false);
});

test("an item id cannot name an evidence directory outside the root", (t) => {
  const dir = tempDir(t);
  const { tirion } = worker(dir, []);

  assert.equal(tirion.evidencePath("../x/y"), join(dir, "tirion", "..%2Fx%2Fy"));
});

test("a run Omega refuses to start is a failed result", async (t) => {
  const { sandbox, commands } = fakeSandbox([]);
  // What `SubagentSupervisor.start` returns for a spawn past one of its caps: no run, no result.
  const refused: SubagentSessionRecord = {
    id: "subagent_session_1",
    task: "",
    profileId: "tirion",
    profileName: "Tirion",
    runtime: "code-agent",
    status: "failed",
    createdAt: "2026-12-22T20:00:00.000Z",
    updatedAt: "2026-12-22T20:00:00.000Z",
    budget: { maxDurationMs: 1000 },
    error: "subagent_depth_limit",
    message: "The spawn is at depth 4, past the limit of 3.",
  };
  const tirion = new TirionWorker({
    supervisor: { start: async () => refused, wait: async () => refused },
    sandbox,
    evidenceDir: tempDir(t),
    timeoutMs: 1000,
  });

  const result = await tirion.run(REQUEST);

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.attempts, 1);
  assert.equal(result.error, "The spawn is at depth 4, past the limit of 3.");
  assert.equal(commands.length, 0);
});

/**
 * The contract with Omega 1.9.0 itself: a real `SubagentSupervisor` with a file session store
 * starts a real process in a real local sandbox. The process is a stand-in script, not Tirion.
 */
test("the child gets a stripped environment plus the model credential", async (t) => {
  const dir = tempDir(t);
  const script = fileURLToPath(new URL("./fixtures/fake-tirion.mjs", import.meta.url));
  const command = join(dir, "fake-tirion");
  writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(command, 0o755);
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
  });
  // Omega encrypts the session store with a key it keeps in its home directory.
  process.env.OMEGA_HOME = join(dir, "omega-home");
  process.env.ANTHROPIC_API_KEY = "test-model-credential";
  process.env.GITHUB_TOKEN = "must-not-reach-the-child";
  const supervisor = createTirionSupervisor({
    sessionsPath: join(dir, "tirion", "sessions.json"),
    timeoutMs: 20_000,
  });
  t.after(() => supervisor.dispose());
  const tirion = new TirionWorker({
    supervisor,
    sandbox: createTirionSandbox({ root: dir, timeoutMs: 20_000 }),
    evidenceDir: join(dir, "tirion"),
    timeoutMs: 20_000,
    command,
  });

  const result = await tirion.run({ ...REQUEST, worktree: dir });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.sessionId, "sess_fake0001");
  const seen = JSON.parse(result.finalText);
  assert.equal(seen.prompt, "Implement the brief.");
  assert.equal(seen.credential, "test-model-credential");
  assert.equal(seen.env.includes("GITHUB_TOKEN"), false);
  assert.equal(seen.env.includes("OMEGA_HOME"), false);
  assert.deepEqual(seen.args.slice(0, 4), ["--prompt", "-", "--cd", dir]);
  const evidence = tirion.evidencePath("todo-1");
  assert.equal(JSON.parse(readFileSync(result.resultFile, "utf8")).session_id, "sess_fake0001");
  assert.deepEqual(JSON.parse(readFileSync(join(evidence, "round-0-1.session.json"), "utf8")), {
    session: "sess_fake0001",
  });
  assert.equal(existsSync(join(dir, "tirion", "sessions.json")), true);
});

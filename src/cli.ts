import { join, relative, resolve } from "node:path";
import { cleanupBranches, cleanupFailed, cleanupLines } from "./branches.ts";
import { CheckpointStore } from "./checkpoint.ts";
import { CONFIG_FLAG, DRY_RUN_FLAG, JSON_FLAG, splitConfigFlag } from "./cli-flags.ts";
import {
  type CompletedCommand,
  type CompletionTable,
  completionScript,
  isShell,
  SHELL_NAMES,
} from "./completion.ts";
import {
  CONFIG_ENV,
  ConfigError,
  DEFAULT_CONFIG_PATH,
  loadConfig,
  type NightshiftConfig,
  readConfigFile,
  resolveConfigPath,
  type SecretName,
  type Secrets,
  type SourceName,
} from "./config.ts";
import { runConfigCommand } from "./config-command.ts";
import {
  type Crew,
  type CrewSetup,
  createCrew,
  localCommandRunner,
  RUNS_DIR,
  STATE_DIR,
  statePaths,
} from "./crew.ts";
import {
  DASHBOARD_HOST,
  type DashboardSource,
  MAX_PORT,
  nodeServer,
  PORT_FLAG,
  runDashboard,
  type ServerFactory,
} from "./dashboard.ts";
import { localMachine, type Machine, runDoctor } from "./doctor.ts";
import { dryRun } from "./dryrun.ts";
import { type Env, type EnvSource, loadEnv, pickEnv, processEnv } from "./env.ts";
import { EXIT_CODES, type ExitCode, exitCodeFor } from "./exit-codes.ts";
import { githubRemote } from "./gatekeeper.ts";
import { GitHubClient } from "./github.ts";
import { runHistory } from "./history.ts";
import type { Fetch } from "./http.ts";
import { Ledger } from "./ledger.ts";
import { CrewMemory } from "./memory.ts";
import { OLDER_THAN_FLAG, runMemoryCommand, TAG_FLAG } from "./memory-command.ts";
import { createNotifier, type NotifyFetch, type RunNotifier } from "./notify.ts";
import { pauseFileCheck } from "./pause.ts";
import { createFilePublisher, DEFAULT_PUBLISH_REMOTE, type PublishFile } from "./publish.ts";
import {
  QUARANTINE_FILE,
  type QuarantineEntry,
  quarantineReasons,
  REASON_FLAG,
  readQuarantine,
  runQuarantineCommand,
} from "./quarantine.ts";
import { REPORTS_DIR } from "./reporter.ts";
import { PLANNER_AGENT_ID } from "./roles/planner.ts";
import { type IntervalTimers, type RunLog, readRunLog } from "./runlog.ts";
import { finishRun, type OpenedRun, openRun, RunStateStore } from "./runstate.ts";
import { createScout, type SourceFailure } from "./scout/scout.ts";
import { countOutcomes, formatStatus, formatStatusJson, readStatus } from "./status.ts";
import type { StepLog } from "./steps.ts";
import {
  ActivityRunLog,
  pendingItems,
  type SignalSource,
  type StopOnSignals,
  type StoppableSleep,
  Supervisor,
  type SupervisorResult,
  stopOnSignals,
} from "./supervisor.ts";
import {
  acquireLock,
  LOCK_FILE,
  type LockHolder,
  type LockOptions,
  type ProcessCheck,
  processCheck,
  releaseLock,
} from "./supervisor-lock.ts";
import { OUT_FLAG, runTimeline } from "./timeline-command.ts";
import {
  commandUsage,
  programUsage,
  type UsageCommand,
  type UsageFlag,
  type UsageTable,
  unknownCommand,
} from "./usage.ts";
import { runVerifyLog } from "./verify-log.ts";
import type { RunCommand } from "./worktree.ts";

export { CONFIG_FLAG, DRY_RUN_FLAG, JSON_FLAG };

export const COMPLETION_USAGE = `Usage: npm run nightshift -- completion ${SHELL_NAMES.join("|")}`;

/** What a command acts through: the process in production, fakes in tests. */
export interface CliContext {
  /**
   * The crew's checkout: `.nightshift/` and `runs/` are in it, and so is `nightshift.config.json`
   * unless `--config` or `NIGHTSHIFT_CONFIG` names another file.
   */
  readonly cwd: string;
  /** The environment as the process holds it; a command reads it through `src/env.ts`. */
  readonly env: EnvSource;
  /** Prints one line to standard output. */
  readonly out: (line: string) => void;
  /** Prints one line to standard error. */
  readonly err: (line: string) => void;
  readonly now: () => Date;
  /** Where SIGTERM and SIGINT arrive. */
  readonly signals: SignalSource;
  /** Ends the process at once: what a second stop signal does. */
  readonly exit: (code: ExitCode) => void;
  /** @default the crew on the real services */
  readonly createCrew?: (setup: CrewSetup) => Crew;
  /** Makes the runner of git and npm in a directory. @default an Omega sandbox rooted there */
  readonly commandRunner?: (root: string) => RunCommand;
  /** What `doctor` reads of the machine. @default this machine */
  readonly machine?: Partial<Machine>;
  /** Makes the HTTP server of `dashboard`. @default a `node:http` server */
  readonly createServer?: ServerFactory;
  /** The pid `start` takes the supervisor lock with. @default the pid of this process */
  readonly pid?: number;
  /** Says whether the holder of the supervisor lock is alive. @default signal 0 to its pid */
  readonly isAlive?: ProcessCheck;
  /** Posts the notifications of a run to the webhook. @default the global `fetch` */
  readonly notifyFetch?: NotifyFetch;
  /** Sends the requests of `cleanup-branches`. @default the global `fetch` with a time limit */
  readonly fetch?: Fetch;
  readonly sleep?: StoppableSleep;
  readonly timers?: IntervalTimers;
}

/** What a command runs with: the context of `main`, and the configuration file of its line. */
interface CommandContext extends CliContext {
  /**
   * The configuration file as an absolute path: the one `--config` names, else the one of
   * `NIGHTSHIFT_CONFIG`, else `nightshift.config.json` in the checkout.
   */
  readonly configPath: string;
}

function stateDirOf(ctx: CliContext): string {
  return join(ctx.cwd, STATE_DIR);
}

/** The quarantine list of the checkout: `.nightshift/quarantine.json`. */
function quarantinePathOf(ctx: CliContext): string {
  return join(stateDirOf(ctx), QUARANTINE_FILE);
}

function runnerFor(ctx: CliContext, root: string): RunCommand {
  return (ctx.commandRunner ?? localCommandRunner)(root);
}

/** What the crew of a command works with: the configuration and the validated environment. */
interface Staff {
  readonly config: NightshiftConfig;
  /** The credentials and the options, read once when the command starts. */
  readonly env: Env;
}

/** The configuration first: without one, that is the error, whatever the environment holds. */
function staffOf(ctx: CommandContext): Staff {
  return { config: loadConfig(ctx.configPath), env: loadEnv(ctx.env) };
}

interface Shift extends Staff {
  readonly opened: OpenedRun;
  readonly stop: AbortSignal;
  /** The supervisor whose stale lock this process took over, when the shift is the one to log it. */
  readonly recovered: LockHolder | undefined;
}

/** The supervisor lock of the checkout, as this process takes and releases it. */
function lockOf(ctx: CliContext): LockOptions {
  return {
    path: join(stateDirOf(ctx), LOCK_FILE),
    pid: ctx.pid ?? process.pid,
    now: ctx.now,
    isAlive: ctx.isAlive ?? processCheck(),
  };
}

/**
 * The request to stop of SIGTERM and SIGINT. A second signal ends the process at once, with
 * `INTERRUPTED`; the first lets the command end as it should, with the code it returns.
 */
function stopOf(ctx: CliContext): StopOnSignals {
  return stopOnSignals(ctx.signals, () => ctx.exit(EXIT_CODES.INTERRUPTED));
}

/** Logs the takeover of a stale lock, with the pid and the start time of the supervisor it named. */
function logRecovered(log: RunLog, previous: LockHolder | undefined): void {
  if (previous === undefined) return;
  log.append("lock.recovered", {
    role: "supervisor",
    detail: { pid: previous.pid, startedAt: previous.startedAt },
  });
}

/** One publication at a time: two git commands in one checkout trip over its index lock. */
function oneAtATime(publish: PublishFile): PublishFile {
  let last: Promise<unknown> = Promise.resolve();
  return (path, message) => {
    const next = last.then(() => publish(path, message));
    last = next.catch(() => {});
    return next;
  };
}

/**
 * Commits and pushes a file, the run log or the morning report, from the crew's checkout. When
 * that checkout is the target repository itself, the push goes to its HTTPS URL with the token,
 * like the pushes of the Gatekeeper; otherwise to the checkout's own `origin`.
 */
function filePublisher(ctx: CliContext, staff: Staff): PublishFile {
  const { config, env } = staff;
  const ownRepo = resolve(ctx.cwd) === config.target.path;
  return oneAtATime(
    createFilePublisher({
      repoPath: ctx.cwd,
      run: runnerFor(ctx, ctx.cwd),
      remote: ownRepo ? githubRemote(config.target.repo) : DEFAULT_PUBLISH_REMOTE,
      token: env.githubToken,
    }),
  );
}

/** How a crew writes its run log events and, for the time its items took, reads them back. */
type CrewLog = Pick<CrewSetup, "log" | "readLog">;

/** The crew of the checkout, on the run log of `log`. */
function hireCrew(ctx: CliContext, staff: Staff, publish: PublishFile, log: CrewLog): Crew {
  const { anthropicApiKey, githubToken, sonarqubeToken, model, reportIssue } = staff.env;
  return (ctx.createCrew ?? createCrew)({
    config: staff.config,
    secrets: { anthropicApiKey, githubToken, sonarqubeToken },
    settings: { model, reportIssue },
    env: ctx.env,
    stateDir: stateDirOf(ctx),
    runsDir: join(ctx.cwd, RUNS_DIR),
    reportsDir: join(ctx.cwd, REPORTS_DIR),
    publish,
    ...log,
    now: ctx.now,
  });
}

/**
 * The notifier of a run, on the webhook of `NOTIFY_WEBHOOK_URL`; without that variable it posts
 * nothing. The numbers of its last message are the ones `status` and the report count: the items
 * that reached the ledger since the run started, by outcome.
 */
function shiftNotifier(ctx: CliContext, shift: Shift, ledger: Ledger, write: StepLog): RunNotifier {
  const run = shift.opened.state;
  return createNotifier({
    url: shift.env.notifyWebhookUrl,
    runId: run.runId,
    // ISO 8601 UTC timestamps sort as text.
    counts: () => countOutcomes(ledger.entries().filter((entry) => entry.ts >= run.startedAt)),
    log: write,
    ...(ctx.notifyFetch ? { fetch: ctx.notifyFetch } : {}),
  });
}

/** One process's work on a run: the crew, the run log and the supervisor loop. */
async function runShift(ctx: CliContext, shift: Shift): Promise<SupervisorResult> {
  const { config, opened } = shift;
  const { runId, endAt } = opened.state;
  const log = new ActivityRunLog({ dir: join(ctx.cwd, RUNS_DIR), runId, now: ctx.now });
  const publish = filePublisher(ctx, shift);
  const write: StepLog = (event, fields) => void log.append(event, fields);
  const crew = hireCrew(ctx, shift, publish, { log: write, readLog: () => log.entries() });
  try {
    ctx.out(`Run ${runId} ${opened.resumed ? "resumed" : "started"}; it ends at ${endAt}.`);
    return await new Supervisor({
      log,
      ledger: crew.ledger,
      checkpoints: crew.checkpoints,
      scout: crew.scout,
      runItem: crew.runItem,
      endAt: new Date(endAt),
      resumed: opened.resumed,
      idleSleepMs: config.limits.idleSleepSeconds * 1000,
      idleSleepMaxMs: config.limits.idleSleepMaxSeconds * 1000,
      shiftTirionRuns: config.limits.shiftTirionRuns,
      lastStartMinutes: config.limits.lastStartMinutes,
      ...(config.sourceLimits === undefined ? {} : { sourceLimits: config.sourceLimits }),
      stop: shift.stop,
      paused: pauseFileCheck(stateDirOf(ctx)),
      quarantine: () => readQuarantine(quarantinePathOf(ctx)),
      heartbeatDetail: () => log.activity.detail(),
      started: async () => {
        logRecovered(log, shift.recovered);
        await crew.reporter.baseline(opened.state);
      },
      publish: () => publish(log.path, `Log night shift run ${runId}`),
      // The report is named from the checkout, as it is committed: `reports/<date>.md`.
      report: async () => relative(ctx.cwd, await crew.reporter.write(opened.state)),
      notifier: shiftNotifier(ctx, shift, crew.ledger, write),
      issueComment: crew.issueComment,
      deleteBranch: crew.deleteBranch,
      remember: crew.remember,
      now: ctx.now,
      ...(ctx.sleep ? { sleep: ctx.sleep } : {}),
      ...(ctx.timers ? { timers: ctx.timers } : {}),
    }).run();
  } finally {
    crew.dispose();
  }
}

/** Prints each source that could not be scanned. The exit code says whether the scan was whole. */
function reportFailures(ctx: CliContext, failures: readonly SourceFailure[]): ExitCode {
  for (const failure of failures) {
    ctx.err(`The ${failure.source} source failed: ${failure.error}`);
  }
  return failures.length === 0 ? EXIT_CODES.OK : EXIT_CODES.FAILURE;
}

/**
 * `start --dry-run`: scans the backlog once and prints the items `start` would take, in its
 * order, without the quarantined ones. No crew is hired and no run is opened: it calls no model
 * and no Tirion, and writes neither the ledger nor a run log.
 */
async function startDryRun(
  ctx: CliContext,
  staff: Staff,
  quarantined: readonly QuarantineEntry[],
): Promise<ExitCode> {
  const { config, env } = staff;
  const scout = createScout({ config, secrets: env, run: runnerFor(ctx, config.target.path) });
  const ledger = new Ledger({ path: statePaths(stateDirOf(ctx)).ledger });
  const found = await dryRun(scout, ledger, quarantineReasons(quarantined));
  for (const line of found.lines) ctx.out(line);
  return reportFailures(ctx, found.failures);
}

/**
 * The shifts of one process, under the supervisor lock. A run an earlier process left unfinished
 * is carried on. When its end time has already passed it is only closed (report, `run.finished`,
 * log pushed) and a new run starts in the same process. A stale lock this process took over is
 * logged once, by the first of its shifts.
 */
async function runShifts(
  ctx: CliContext,
  staff: Staff,
  takenOver: LockHolder | undefined,
): Promise<ExitCode> {
  const store = new RunStateStore(statePaths(stateDirOf(ctx)).run);
  const stop = stopOf(ctx);
  let recovered = takenOver;
  try {
    for (;;) {
      const opened = openRun(store, staff.config.endTime, ctx.now());
      const overdue = Date.parse(opened.state.endAt) <= ctx.now().getTime();
      const result = await runShift(ctx, { ...staff, opened, stop: stop.signal, recovered });
      recovered = undefined;
      if (result.status === "stopped") {
        ctx.out(`Run ${opened.state.runId} stopped; the next start carries on with it.`);
        return EXIT_CODES.OK;
      }
      finishRun(store, opened.state, ctx.now());
      ctx.out(`Run ${opened.state.runId} finished; items done in this process: ${result.items}.`);
      if (!overdue) return EXIT_CODES.OK;
    }
  } finally {
    stop.dispose();
  }
}

/**
 * `start`: runs the supervisor until the end time. With `--dry-run` it only prints what it would
 * take. Otherwise it takes the supervisor lock before anything touches the run or the ledger: with
 * a live supervisor on the checkout, or a lock that cannot be read, it says so and exits with
 * `LOCK_HELD`. The lock is removed when the shifts end as they should, at the end time or on a
 * request to stop; a process that crashes or is killed leaves it, and the next start takes it over.
 * The quarantine list is read before all of that: one that cannot be read is the error of the
 * command, with no lock taken, no run opened and no item looked at.
 */
async function start(ctx: CommandContext, flags: readonly string[]): Promise<ExitCode> {
  const staff = staffOf(ctx);
  const quarantined = readQuarantine(quarantinePathOf(ctx));
  if (flags.includes(DRY_RUN_FLAG)) return startDryRun(ctx, staff, quarantined);
  const lock = lockOf(ctx);
  const taken = acquireLock(lock);
  if (taken.status === "held") {
    ctx.err(taken.message);
    return EXIT_CODES.LOCK_HELD;
  }
  const code = await runShifts(
    ctx,
    staff,
    taken.status === "recovered" ? taken.previous : undefined,
  );
  releaseLock(lock);
  return code;
}

/**
 * `status`: reads what is on disk; it needs no credential and no running supervisor. With
 * `--json` it prints one JSON object in place of the text.
 */
function status(ctx: CliContext, flags: readonly string[]): ExitCode {
  const paths = statePaths(stateDirOf(ctx));
  const run = new RunStateStore(paths.run).load();
  const now = ctx.now();
  const current = readStatus({
    run,
    entries: run ? readRunLog(join(ctx.cwd, RUNS_DIR, `${run.runId}.jsonl`)) : [],
    ledger: new Ledger({ path: paths.ledger }).entries(),
    inFlight: new CheckpointStore({ dir: paths.checkpoints }).items(),
    now,
  });
  ctx.out(flags.includes(JSON_FLAG) ? formatStatusJson(current) : formatStatus(current, now));
  return EXIT_CODES.OK;
}

/**
 * `report`: writes the morning report of the run on disk now, finished or not, and commits and
 * pushes it. The run log belongs to the supervisor: a report asked for by hand logs nothing.
 */
async function report(ctx: CommandContext): Promise<ExitCode> {
  const run = new RunStateStore(statePaths(stateDirOf(ctx)).run).load();
  if (!run) {
    ctx.err("No run yet: there is nothing to report.");
    return EXIT_CODES.FAILURE;
  }
  const staff = staffOf(ctx);
  const crew = hireCrew(ctx, staff, filePublisher(ctx, staff), { log: () => {} });
  try {
    ctx.out(`Wrote ${await crew.reporter.write(run)}`);
    return EXIT_CODES.OK;
  } finally {
    crew.dispose();
  }
}

/** The credential a source reads with; the other sources need none. */
const SOURCE_SECRETS: Partial<Record<SourceName, SecretName>> = {
  sonar: "sonarqubeToken",
  "github-issues": "githubToken",
  "github-ci": "githubToken",
};

/** `scout`: prints the backlog, the most urgent item first, and says which items are done. */
async function scout(ctx: CommandContext): Promise<ExitCode> {
  const config = loadConfig(ctx.configPath);
  const needed = [...new Set(config.sources.flatMap((source) => SOURCE_SECRETS[source] ?? []))];
  // Only the credentials of the enabled sources are asked for, each of them once.
  const found: Partial<Secrets> = pickEnv(ctx.env, needed);
  const secrets = {
    githubToken: found.githubToken ?? "",
    sonarqubeToken: found.sonarqubeToken ?? "",
  };
  const run = runnerFor(ctx, config.target.path);
  const backlog = await createScout({ config, secrets, run }).backlog();
  const ledger = new Ledger({ path: statePaths(stateDirOf(ctx)).ledger });
  for (const item of backlog.items) {
    const done = ledger.get(item.id);
    const mark = done ? ` [${done.outcome}]` : "";
    ctx.out(`${item.priority}  ${item.source}  ${item.id}  ${item.title}${mark}`);
  }
  const pending = pendingItems(backlog, ledger).length;
  ctx.out(`${backlog.items.length} items in the backlog, ${pending} not in the ledger.`);
  return reportFailures(ctx, backlog.failures);
}

/** The configuration, or undefined with the reason on standard error when it cannot be used. */
function usableConfig(ctx: CommandContext): NightshiftConfig | undefined {
  try {
    return loadConfig(ctx.configPath);
  } catch (error) {
    // Named from the checkout: `nightshift.config.json` for the default file.
    const unreadable = `${relative(ctx.cwd, ctx.configPath)} cannot be read`;
    ctx.err(error instanceof ConfigError ? error.message : unreadable);
    return undefined;
  }
}

/**
 * `doctor`: checks the machine before a shift and prints one line per check. It only reads, and
 * a missing credential or an unusable configuration is a failed check, not a reason to stop.
 */
async function doctor(ctx: CommandContext): Promise<ExitCode> {
  const report = await runDoctor({
    ...localMachine(),
    ...ctx.machine,
    env: ctx.env,
    config: usableConfig(ctx),
    runner: (root) => runnerFor(ctx, root),
  });
  for (const line of report.lines) ctx.out(line);
  return report.exitCode;
}

/**
 * `config`: prints every setting with its default filled in, marked by where it came from, and
 * which credentials are set, never their values. An invalid configuration is every problem and
 * `CONFIG`. It only reads, and needs no credential.
 */
function showConfig(ctx: CommandContext, flags: readonly string[]): ExitCode {
  return runConfigCommand({
    read: () => readConfigFile(ctx.configPath),
    env: ctx.env,
    json: flags.includes(JSON_FLAG),
    out: ctx.out,
    err: ctx.err,
  });
}

/** `history`: lists the past runs from the logs under `runs/`. It only reads, and needs no credential. */
function history(ctx: CliContext, flags: readonly string[]): ExitCode {
  return runHistory({
    runsDir: join(ctx.cwd, RUNS_DIR),
    json: flags.includes(JSON_FLAG),
    out: ctx.out,
    err: ctx.err,
  });
}

/**
 * `verify-log <file>`: checks every line of a run log against the schema and names the first bad
 * ones by their line numbers. It only reads the file, and needs no credential.
 */
function verifyLog(ctx: CliContext, args: readonly string[]): ExitCode {
  const [file] = args;
  return runVerifyLog({
    file: file === undefined || args.length > 1 ? undefined : resolve(ctx.cwd, file),
    out: ctx.out,
    err: ctx.err,
  });
}

/** What `dashboard` reads, afresh at every request: the run, its log and the ledger on disk. */
function dashboardSource(ctx: CliContext): DashboardSource {
  const paths = statePaths(stateDirOf(ctx));
  return {
    run: () => new RunStateStore(paths.run).load(),
    events: (runId) => readRunLog(join(ctx.cwd, RUNS_DIR, `${runId}.jsonl`)),
    ledger: () => new Ledger({ path: paths.ledger }).entries(),
  };
}

/**
 * `dashboard --port <n>`: serves the status of the run as a page on `127.0.0.1`, until SIGTERM or
 * SIGINT. It only reads what is on disk, and needs no credential and no running supervisor.
 */
async function dashboard(ctx: CliContext, args: readonly string[]): Promise<ExitCode> {
  const stop = stopOf(ctx);
  try {
    return await runDashboard({
      args,
      source: dashboardSource(ctx),
      out: ctx.out,
      err: ctx.err,
      stop: stop.signal,
      createServer: ctx.createServer ?? nodeServer,
    });
  } finally {
    stop.dispose();
  }
}

/**
 * `timeline <run-log> --out <file.html>`: writes the items of a run log, their phases and the
 * restarts as one self-contained HTML page. It reads the log alone, and needs no credential.
 */
function timeline(ctx: CliContext, args: readonly string[]): ExitCode {
  return runTimeline({ args, cwd: ctx.cwd, out: ctx.out, err: ctx.err });
}

/**
 * `memory list` and `memory prune`: lists the lessons the Planner recalls, or removes the old
 * ones, in the memory of the checkout. It needs no credential and no configuration.
 */
function memory(ctx: CliContext, args: readonly string[]): Promise<ExitCode> {
  const dir = statePaths(stateDirOf(ctx)).memory;
  return runMemoryCommand({
    args,
    memory: new CrewMemory({ dir, agentId: PLANNER_AGENT_ID }),
    now: ctx.now,
    out: ctx.out,
    err: ctx.err,
  });
}

/**
 * `quarantine add`, `quarantine remove` and `quarantine list`: changes or prints the list of the
 * items the crew must not take, `.nightshift/quarantine.json` in the checkout. It needs no
 * credential, no configuration and no lock; a running supervisor reads the list at its next run.
 */
function quarantine(ctx: CliContext, args: readonly string[]): ExitCode {
  return runQuarantineCommand({ args, path: quarantinePathOf(ctx), out: ctx.out, err: ctx.err });
}

/**
 * `cleanup-branches`: deletes the remote `night/` branches of the target repository that have a
 * pull request and none that is open, and prints one line per branch with what became of it.
 * With `--dry-run` it only reads, and prints what it would delete. It needs `GITHUB_TOKEN` alone
 * and no running supervisor, and fails when a delete failed.
 */
async function cleanupRemoteBranches(
  ctx: CommandContext,
  flags: readonly string[],
): Promise<ExitCode> {
  const config = loadConfig(ctx.configPath);
  const { githubToken } = pickEnv(ctx.env, ["githubToken"]);
  const github = new GitHubClient({
    repo: config.target.repo,
    token: githubToken,
    ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
  });
  const cleaned = await cleanupBranches(github, { dryRun: flags.includes(DRY_RUN_FLAG) });
  for (const line of cleanupLines(cleaned)) ctx.out(line);
  return cleanupFailed(cleaned) ? EXIT_CODES.FAILURE : EXIT_CODES.OK;
}

/**
 * `completion bash|zsh`: prints the completion script of a shell, written from the command table
 * `main` parses with. It reads nothing: no configuration, no credential, no file. Anything but
 * one known shell is the usage on standard error and `USAGE`.
 */
function completion(ctx: CliContext, args: readonly string[]): ExitCode {
  const [shell, ...extra] = args;
  if (!isShell(shell) || extra.length > 0) {
    ctx.err(COMPLETION_USAGE);
    return EXIT_CODES.USAGE;
  }
  // The script ends with a newline, and so does a line `out` prints: only one of them is kept.
  ctx.out(completionScript(shell, COMMAND_TABLE).trimEnd());
  return EXIT_CODES.OK;
}

/** A command of the table: what it runs, what may follow its name and what the usage says of it. */
interface Command extends UsageCommand {
  readonly run: (ctx: CommandContext, args: readonly string[]) => ExitCode | Promise<ExitCode>;
  /**
   * The names of its options: the flags that may follow, the ones a command with operands parses
   * itself included. A completion script offers them.
   */
  readonly flags: readonly string[];
  /** True for a command that takes arguments of its own, such as a file, and checks them itself. */
  readonly operands?: boolean;
}

/** A command as the table states it: its flags are stated once, as its options. */
interface CommandSpec extends Omit<Command, "flags" | "options"> {
  /** The flags of the command, each with what the usage says of it. @default none */
  readonly options?: readonly UsageFlag[];
}

function command(spec: CommandSpec): Command {
  const options = spec.options ?? [];
  return { ...spec, options, flags: options.map((option) => option.name) };
}

function accepts(command: Command, args: readonly string[]): boolean {
  return command.operands === true || args.every((arg) => command.flags.includes(arg));
}

const PROGRAM = "nightshift";

/** A run log as an example names one: the log of a run, under `runs/`. */
const EXAMPLE_LOG = `${RUNS_DIR}/night-20261222T214349Z.jsonl`;

/** What stands for the port of `dashboard`: the range it may be in, as its own usage states it. */
const PORT_VALUE = `<1-${MAX_PORT}>`;

const COMMANDS = new Map<string, Command>([
  [
    "start",
    command({
      run: start,
      summary: "run the supervisor until the end time",
      synopsis: [`start [${DRY_RUN_FLAG}]`],
      options: [
        {
          name: DRY_RUN_FLAG,
          description: "print the items it would take, in order, and take none",
        },
      ],
      example: `start ${DRY_RUN_FLAG}`,
    }),
  ],
  [
    "status",
    command({
      run: status,
      summary: "print the current item, step, counts and last heartbeat",
      synopsis: [`status [${JSON_FLAG}]`],
      options: [{ name: JSON_FLAG, description: "print one JSON object in place of the text" }],
      example: `status ${JSON_FLAG}`,
    }),
  ],
  [
    "report",
    command({
      run: report,
      summary: "write the morning report now",
      synopsis: ["report"],
      example: "report",
    }),
  ],
  [
    "scout",
    command({
      run: scout,
      summary: "print the backlog and exit",
      synopsis: ["scout"],
      example: "scout",
    }),
  ],
  [
    "doctor",
    command({
      run: doctor,
      summary: "check the machine before a shift, changing nothing",
      synopsis: ["doctor"],
      example: "doctor",
    }),
  ],
  [
    "config",
    command({
      run: showConfig,
      summary: "print the settings in effect and the credentials that are set",
      synopsis: [`config [${JSON_FLAG}]`],
      options: [{ name: JSON_FLAG, description: "print one JSON object in place of the lines" }],
      example: `config ${JSON_FLAG}`,
    }),
  ],
  [
    "history",
    command({
      run: history,
      summary: "list the past runs, one line each",
      synopsis: [`history [${JSON_FLAG}]`],
      options: [{ name: JSON_FLAG, description: "print one JSON array in place of the lines" }],
      example: `history ${JSON_FLAG}`,
    }),
  ],
  [
    "verify-log",
    command({
      run: verifyLog,
      operands: true,
      summary: "check every line of a run log against the schema",
      synopsis: ["verify-log <file>"],
      example: `verify-log ${EXAMPLE_LOG}`,
    }),
  ],
  [
    "dashboard",
    command({
      run: dashboard,
      operands: true,
      summary: `serve the run status on ${DASHBOARD_HOST}, changing nothing`,
      synopsis: [`dashboard ${PORT_FLAG} ${PORT_VALUE}`],
      options: [
        {
          name: PORT_FLAG,
          value: PORT_VALUE,
          description: "the port to listen on; it is required",
        },
      ],
      example: `dashboard ${PORT_FLAG} 8080`,
    }),
  ],
  [
    "timeline",
    command({
      run: timeline,
      operands: true,
      summary: "write a run log as one HTML timeline page",
      synopsis: [`timeline <run-log> ${OUT_FLAG} <file.html>`],
      options: [
        {
          name: OUT_FLAG,
          value: "<file.html>",
          description: "the page to write, over the file that is there; it is required",
        },
      ],
      example: `timeline ${EXAMPLE_LOG} ${OUT_FLAG} timeline.html`,
    }),
  ],
  [
    "memory",
    command({
      run: memory,
      operands: true,
      summary: "list the lessons the crew keeps, or remove the old ones",
      synopsis: [
        `memory list [${TAG_FLAG} <t>] [${JSON_FLAG}]`,
        `memory prune ${OLDER_THAN_FLAG} <days> [${DRY_RUN_FLAG}]`,
      ],
      options: [
        { name: TAG_FLAG, value: "<t>", description: "list only the lessons that carry that tag" },
        { name: JSON_FLAG, description: "list as one JSON array in place of the lines" },
        {
          name: OLDER_THAN_FLAG,
          value: "<days>",
          description: "prune the lessons written more than that many days ago; it is required",
        },
        {
          name: DRY_RUN_FLAG,
          description: "print the lessons prune would remove, and remove none",
        },
      ],
      example: `memory prune ${OLDER_THAN_FLAG} 90 ${DRY_RUN_FLAG}`,
    }),
  ],
  [
    "quarantine",
    command({
      run: quarantine,
      operands: true,
      summary: "keep items away from the crew: add one, remove one or list them",
      synopsis: [
        `quarantine add <item-id> ${REASON_FLAG} <text>`,
        "quarantine remove <item-id>",
        "quarantine list",
      ],
      options: [
        {
          name: REASON_FLAG,
          value: "<text>",
          description: "why the crew must not take the item; add requires it",
        },
      ],
      example: `quarantine add github-issue-73 ${REASON_FLAG} "waits for a decision"`,
    }),
  ],
  [
    "cleanup-branches",
    command({
      run: cleanupRemoteBranches,
      summary: "delete the remote night/ branches whose pull requests are all closed",
      synopsis: [`cleanup-branches [${DRY_RUN_FLAG}]`],
      options: [
        {
          name: DRY_RUN_FLAG,
          description: "print the branches it would delete, and delete none",
        },
      ],
      example: `cleanup-branches ${DRY_RUN_FLAG}`,
    }),
  ],
  [
    "completion",
    command({
      run: completion,
      operands: true,
      summary: "print the completion script of a shell, for every command and flag",
      synopsis: [`completion ${SHELL_NAMES.join("|")}`],
      example: "completion bash",
    }),
  ],
]);

/** The flags every command takes, each with what the usage says of it. */
const GLOBAL_OPTIONS: readonly UsageFlag[] = [
  {
    name: CONFIG_FLAG,
    value: "<path>",
    description: "the configuration file, for every command",
    default: `${CONFIG_ENV}, then ./${DEFAULT_CONFIG_PATH}`,
  },
];

const HELP = ["help", "--help", "-h"];

/** The command table as its readers take it: `main`, the completion scripts and the usage. */
export interface CommandTable extends CompletionTable, UsageTable {
  readonly commands: ReadonlyMap<string, CompletedCommand & UsageCommand>;
}

/**
 * The command table: every command and flag of `nightshift`, and the one list of them. `main`
 * chooses a command from it, and the completion scripts and every usage are written from it.
 */
export const COMMAND_TABLE: CommandTable = {
  program: PROGRAM,
  invocation: `npm run ${PROGRAM} --`,
  commands: COMMANDS,
  globalFlags: GLOBAL_OPTIONS.map((option) => option.name),
  globalOptions: GLOBAL_OPTIONS,
  help: HELP,
};

/** The usage of the program, written from the command table: what `help` prints. */
export const USAGE = programUsage(COMMAND_TABLE);

/** Prints the usage: what was asked for on standard output, or the answer to a line that is wrong. */
function usage(ctx: CliContext, asked: boolean): ExitCode {
  (asked ? ctx.out : ctx.err)(USAGE);
  return asked ? EXIT_CODES.OK : EXIT_CODES.USAGE;
}

/** Answers a word that is not a command on standard error: the word, a command close to it, the usage. */
function unknown(ctx: CliContext, name: string): ExitCode {
  ctx.err(unknownCommand(name, COMMAND_TABLE));
  return EXIT_CODES.USAGE;
}

/** Prints the usage of one command on standard output, and runs nothing of it. */
function help(ctx: CliContext, topic: string): ExitCode {
  const text = commandUsage(topic, COMMAND_TABLE);
  if (text === undefined) return unknown(ctx, topic);
  ctx.out(text);
  return EXIT_CODES.OK;
}

/**
 * What a line asks the usage of: the command after a help word, or the command a help flag
 * follows. The empty word is the program, for a help word alone or before another. Undefined for a
 * line that asks for no usage.
 */
function helpTopic(command: string, rest: readonly string[]): string | undefined {
  const [topic = ""] = rest;
  if (HELP.includes(command)) return HELP.includes(topic) ? "" : topic;
  return rest.some((arg) => arg.startsWith("-") && HELP.includes(arg)) ? command : undefined;
}

/**
 * Prints why a command threw and returns the exit code of its error. A configuration or an
 * environment that cannot be used states its own problems; any other error is named a failure of
 * the command.
 */
function failed(ctx: CliContext, command: string, error: unknown): ExitCode {
  const code = exitCodeFor(error);
  const text = error instanceof Error ? error.message : String(error);
  ctx.err(code === EXIT_CODES.CONFIG ? text : `nightshift ${command} failed: ${text}`);
  return code;
}

/**
 * Runs one `nightshift` command and returns the exit code of the process. `--config <path>` is
 * taken out of the line here, once, so every command has it and none parses it. A line that asks
 * for a usage prints it and runs no command; a word that is not a command is answered as one.
 */
export async function main(argv: readonly string[], ctx: CliContext): Promise<ExitCode> {
  const line = splitConfigFlag(argv);
  if (!line) return usage(ctx, false);
  const [command = "", ...rest] = line.args;
  const topic = helpTopic(command, rest);
  if (topic !== undefined) return topic === "" ? usage(ctx, true) : help(ctx, topic);
  const chosen = COMMANDS.get(command);
  if (!chosen) return command === "" ? usage(ctx, false) : unknown(ctx, command);
  if (!accepts(chosen, rest)) return usage(ctx, false);
  try {
    const configPath = resolveConfigPath(line.path, ctx.env, ctx.cwd);
    return await chosen.run({ ...ctx, configPath }, rest);
  } catch (error) {
    return failed(ctx, command, error);
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    cwd: process.cwd(),
    env: processEnv(),
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
    now: () => new Date(),
    signals: process,
    exit: (status) => process.exit(status),
  });
  // Not left to the event loop: nothing a library keeps open may hold a finished shift up.
  process.exit(code);
}

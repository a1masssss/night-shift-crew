import { dirname, join, resolve } from "node:path";
import { createProviderFromModel, createSandbox, type ModelProvider } from "@future-agi/omega-core";
import { type BranchRemover, deleteItemBranch } from "./branches.ts";
import { checkChangedCoverage } from "./changed-coverage.ts";
import { CheckpointStore } from "./checkpoint.ts";
import { type EnvSettings, type NightshiftConfig, type Secrets, STATE_DIR } from "./config.ts";
import { recordConventions } from "./conventions.ts";
import type { EnvSource } from "./env.ts";
import {
  createGatekeeper,
  DEFAULT_BASE_BRANCH,
  gitCredentialArgs,
  gitCredentialEnv,
  githubRemote,
} from "./gatekeeper.ts";
import { GitHubClient } from "./github.ts";
import type { Fetch, Sleep } from "./http.ts";
import { commentOnGivenUpIssue, type GivenUpCommenter } from "./issue-comment.ts";
import { Ledger } from "./ledger.ts";
import { CrewMemory, type Lesson } from "./memory.ts";
import type { PublishFile } from "./publish.ts";
import { rebaseOntoMain } from "./rebase.ts";
import { Reporter } from "./reporter.ts";
import { askAgent } from "./roles/ask.ts";
import { CONVENTIONS_INSTRUCTIONS, createReviewer, gatekeeperAgent } from "./roles/gatekeeper.ts";
import { PLANNER_AGENT_ID, plannerAgent } from "./roles/planner.ts";
import { createNarrator, reporterAgent } from "./roles/reporter.ts";
import type { RunLogEntry } from "./runlog.ts";
import { createScout } from "./scout/scout.ts";
import { SonarClient } from "./sonar.ts";
import type { StepLog, TaskDeps } from "./steps.ts";
import type { BacklogSource, RunItem } from "./supervisor.ts";
import { type Coder, createTirionSandbox, createTirionSupervisor, TirionWorker } from "./tirion.ts";
import { runTask } from "./workflow.ts";
import {
  DEFAULT_BASE_REF,
  GitWorkspace,
  type RunCommand,
  sandboxCommandRunner,
  worktreesDirOf,
} from "./worktree.ts";

export { STATE_DIR };

/** The directory of the run logs, committed to the crew's repository. */
export const RUNS_DIR = "runs";

/** Where each piece of state lives under a state directory. */
export interface StatePaths {
  /** The run the supervisor is on. */
  readonly run: string;
  readonly ledger: string;
  readonly checkpoints: string;
  /** Tirion's evidence and the subagent session store. */
  readonly tirion: string;
  /** The lessons the crew keeps across nights. */
  readonly memory: string;
}

export function statePaths(stateDir: string): StatePaths {
  return {
    run: join(stateDir, "run.json"),
    ledger: join(stateDir, "ledger.jsonl"),
    checkpoints: join(stateDir, "checkpoints"),
    tirion: join(stateDir, "tirion"),
    memory: join(stateDir, "memory"),
  };
}

/** A `RunCommand` that runs programs on this machine, in an Omega sandbox rooted at `root`. */
export function localCommandRunner(root: string): RunCommand {
  const path = resolve(root);
  return sandboxCommandRunner(createSandbox({ mode: "local", root: path }), path);
}

const FETCH_TIMEOUT_MS = 5 * 60_000;

/** How long the Gatekeeper agent may take over one review note. */
export const REVIEW_TIMEOUT_MS = 5 * 60_000;

/** How long the Reporter agent may take over its part of the morning report. */
export const REPORT_TIMEOUT_MS = 5 * 60_000;

/**
 * The `git fetch` that brings the checkout's `origin/main` up to date. New branches start
 * there, so each item builds on the pull requests merged earlier in the night.
 */
export function fetchBaseArgs(remote: string): string[] {
  return [
    ...gitCredentialArgs(),
    ...["fetch", remote, `+refs/heads/${DEFAULT_BASE_BRANCH}:refs/remotes/${DEFAULT_BASE_REF}`],
  ];
}

export interface CrewSetup {
  readonly config: NightshiftConfig;
  readonly secrets: Secrets;
  readonly settings: EnvSettings;
  /** The environment the model provider reads its key from. */
  readonly env: EnvSource;
  /** The crew's state directory, `.nightshift` in production. */
  readonly stateDir: string;
  /** The directory of the run logs, `runs` in the crew's checkout. */
  readonly runsDir: string;
  /** The directory of the morning reports, `reports` in the crew's checkout. */
  readonly reportsDir: string;
  /** Commits and pushes the morning report. Without it the report stays local. */
  readonly publish?: PublishFile;
  /** Writes the crew's run log events. */
  readonly log: StepLog;
  /**
   * Reads the run log written so far: an item's time budget (`limits.itemMinutes`) is measured on
   * it. Without it no time is counted.
   */
  readonly readLog?: () => readonly RunLogEntry[];
  /** Runs git and npm in the target checkout. @default an Omega sandbox rooted there */
  readonly run?: RunCommand;
  /** The model providers of the agents. @default the provider of the configured model */
  readonly providers?: readonly ModelProvider[];
  /** The Coder. @default Tirion, as an Omega CLI subagent */
  readonly coder?: Coder;
  readonly fetch?: Fetch;
  readonly sleep?: Sleep;
  readonly now?: () => Date;
}

/** The crew of one target repository, as the supervisor uses it. */
export interface Crew {
  readonly scout: BacklogSource;
  readonly ledger: Ledger;
  readonly checkpoints: CheckpointStore;
  readonly runItem: RunItem;
  /** Reads the quality as a shift starts and writes its morning report. */
  readonly reporter: Pick<Reporter, "baseline" | "write">;
  /** Comments on the GitHub issue of an item that was left for a human, once and no more. */
  readonly issueComment: GivenUpCommenter;
  /** Deletes the remote branch of an item that was merged or left for a human. */
  readonly deleteBranch: BranchRemover;
  /** Keeps a lesson in the crew's memory, such as the one of a flaky check; once for each key. */
  readonly remember: (lesson: Lesson) => Promise<boolean>;
  /** Releases what the crew holds, such as the subagent supervisor. */
  dispose(): void;
}

interface Tirion {
  readonly coder: Coder;
  dispose(): void;
}

/** Tirion behind Omega's subagent supervisor, with the time limit and retries of the configuration. */
function tirionCoder(setup: CrewSetup, repo: string, evidenceDir: string): Tirion {
  const { limits } = setup.config;
  const timeoutMs = limits.tirionTimeoutMinutes * 60_000;
  const supervisor = createTirionSupervisor({
    sessionsPath: join(evidenceDir, "sessions.json"),
    timeoutMs,
  });
  const coder = new TirionWorker({
    supervisor,
    sandbox: createTirionSandbox({ root: repo, timeoutMs }),
    evidenceDir,
    timeoutMs,
    retries: limits.tirionRetries,
    onEvent: (event, item, detail) => setup.log(event, { item, role: "coder", detail }),
  });
  return { coder, dispose: () => supervisor.dispose() };
}

function clock(setup: CrewSetup) {
  return setup.now ? { now: setup.now } : {};
}

function http(setup: CrewSetup) {
  return {
    ...(setup.fetch ? { fetch: setup.fetch } : {}),
    ...(setup.sleep ? { sleep: setup.sleep } : {}),
  };
}

/** The GitHub REST API of the target repository, with the crew's token. */
function githubClient(setup: CrewSetup): GitHubClient {
  const { config, secrets } = setup;
  return new GitHubClient({
    repo: config.target.repo,
    token: secrets.githubToken,
    ...http(setup),
  });
}

interface ReporterParts {
  /** Root of Tirion's evidence. */
  readonly tirionDir: string;
  readonly github: GitHubClient;
  readonly ledger: Ledger;
  readonly scout: BacklogSource;
  readonly providers: readonly ModelProvider[];
}

/**
 * The Reporter on the crew's ledger and Scout, SonarQube and the Reporter agent. It posts the
 * report as a GitHub issue only when `REPORT_ISSUE=1`.
 */
function crewReporter(setup: CrewSetup, parts: ReporterParts): Reporter {
  const { config, secrets, settings } = setup;
  const { github } = parts;
  return new Reporter({
    dir: setup.reportsDir,
    runsDir: setup.runsDir,
    tirionDir: parts.tirionDir,
    ledger: parts.ledger,
    scout: parts.scout,
    sonar: new SonarClient({ sonar: config.sonar, token: secrets.sonarqubeToken, ...http(setup) }),
    narrator: createNarrator({
      agent: reporterAgent(settings.model),
      providers: parts.providers,
      signal: () => AbortSignal.timeout(REPORT_TIMEOUT_MS),
    }),
    ...(setup.publish ? { publish: setup.publish } : {}),
    ...(settings.reportIssue ? { github } : {}),
    log: setup.log,
    ...clock(setup),
  });
}

/**
 * The rebase of an item's branch onto the latest `origin/main`, before `open_pr` and before
 * `merge`. `main` is fetched the way the base is as an item starts: from the repository's HTTPS
 * URL, with the token in the environment of that command alone.
 */
function mainRebase(setup: CrewSetup, run: RunCommand): NonNullable<TaskDeps["rebase"]> {
  const fetch = {
    remote: githubRemote(setup.config.target.repo),
    args: gitCredentialArgs(),
    env: gitCredentialEnv(setup.secrets.githubToken),
  };
  return (worktree) => rebaseOntoMain(worktree, { run, fetch });
}

/**
 * Builds the crew on the real services: the Scout, the Planner and Gatekeeper agents on the
 * configured model, Tirion as the Coder, git worktrees inside the target checkout, GitHub,
 * SonarQube, the memory of lessons the Planner recalls and the Reporter. Tests replace the outside world through the optional fields of the setup.
 */
export function createCrew(setup: CrewSetup): Crew {
  const { config, secrets, settings } = setup;
  const paths = statePaths(setup.stateDir);
  const repo = resolve(config.target.path);
  const run = setup.run ?? localCommandRunner(repo);
  const providers = setup.providers ?? [
    createProviderFromModel(settings.model, { env: { ...setup.env } }),
  ];
  const tirion = setup.coder
    ? { coder: setup.coder, dispose: () => {} }
    : tirionCoder(setup, repo, paths.tirion);
  const ledger = new Ledger({ path: paths.ledger, ...clock(setup) });
  const checkpoints = new CheckpointStore({ dir: paths.checkpoints, ...clock(setup) });
  const memory = new CrewMemory({ dir: paths.memory, agentId: PLANNER_AGENT_ID });
  const gatekeeperRun = { providers, signal: () => AbortSignal.timeout(REVIEW_TIMEOUT_MS) };
  const reviewer = createReviewer({ agent: gatekeeperAgent(settings.model), ...gatekeeperRun });
  // The same agent on the same model, asked for the conventions of a merged item instead.
  const scribe = {
    agent: gatekeeperAgent(settings.model, CONVENTIONS_INSTRUCTIONS),
    ...gatekeeperRun,
  };
  const deps: TaskDeps = {
    coder: tirion.coder,
    // Inside the target checkout: its sandbox reaches them, and they find its node_modules.
    workspace: new GitWorkspace({
      repoPath: repo,
      worktreesDir: worktreesDirOf(join(repo, STATE_DIR)),
      run,
      warn: (error) =>
        setup.log("worktree.cleanup.failed", { role: "supervisor", detail: { error } }),
    }),
    gatekeeper: createGatekeeper({
      config,
      secrets,
      run,
      reviewer,
      log: setup.log,
      ...http(setup),
      ...clock(setup),
    }),
    ledger,
    reviseRounds: config.limits.reviseRounds,
    rebase: mainRebase(setup, run),
    changedCoverage: (worktree) =>
      checkChangedCoverage({ worktree, run, limit: config.limits.changedLinesCoverage }),
    budget: { itemMinutes: config.limits.itemMinutes, readLog: setup.readLog ?? (() => []) },
    findings: {
      maxChars: config.limits.findingsMaxChars,
      evidenceDir: paths.tirion,
      // The state directory is `.nightshift` in the checkout: the prompt names the file from there.
      root: dirname(setup.stateDir),
    },
    evidenceDir: paths.tirion,
    remember: (learned) => memory.learn(learned),
    conventions: (merged) =>
      recordConventions({ ask: (prompt) => askAgent(scribe, prompt), memory }, merged),
    log: setup.log,
  };
  const planner = plannerAgent(settings.model);
  const fetchBase = fetchBaseArgs(githubRemote(config.target.repo));
  const runItem: RunItem = async (item, drain) => {
    // A fetch that fails leaves an older base: the item can still be worked on.
    await run("git", fetchBase, {
      cwd: repo,
      timeoutMs: FETCH_TIMEOUT_MS,
      env: gitCredentialEnv(secrets.githubToken),
    });
    return runTask({
      item,
      deps,
      planner,
      providers,
      memory: memory.store,
      checkpoints,
      maxSupersteps: config.limits.maxSupersteps,
      drain,
    });
  };
  const scout = createScout({ config, secrets, run, ...http(setup) });
  const github = githubClient(setup);
  return {
    scout,
    ledger,
    checkpoints,
    runItem,
    reporter: crewReporter(setup, { tirionDir: paths.tirion, github, ledger, scout, providers }),
    issueComment: (item, end) => commentOnGivenUpIssue({ github, item, end, log: setup.log }),
    deleteBranch: (item) => deleteItemBranch({ github, item, log: setup.log }),
    remember: (lesson) => memory.remember(lesson),
    dispose: tirion.dispose,
  };
}

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  CommandSubagentRunner,
  createSandbox,
  createShellSubagentProfile,
  FileSubagentSessionStore,
  type JsonObject,
  type Sandbox,
  type SubagentProfile,
  type SubagentSessionRecord,
  SubagentSupervisor,
} from "@future-agi/omega-core";
import { type BackoffOptions, backoffDelay } from "./backoff.ts";
import { SECRET_ENV } from "./config.ts";
import { itemSlug } from "./item.ts";
import { isMissingFile, isRecord } from "./jsonl.ts";

/** Tirion's exit code for a lost provider connection: the only failure worth running again. */
export const TIRION_CONNECTION_LOST_EXIT = 75;

/** How much longer Omega waits than Tirion's own `--timeout`, so Tirion ends the run itself. */
export const TIRION_TIMEOUT_GRACE_MS = 60_000;

export const DEFAULT_TIRION_RETRIES = 3;
export const DEFAULT_TIRION_BACKOFF_MS = 30_000;
/** The wait before a retry doubles for each later one, with no upper limit. */
export const TIRION_BACKOFF: Omit<BackoffOptions, "base"> = {
  factor: 2,
  cap: Number.POSITIVE_INFINITY,
};

/** One piece of work for Tirion. */
export interface TirionRunRequest {
  /** The backlog item's id: names the evidence directory and the session. */
  readonly item: string;
  /** Names the evidence files of this run, such as `round-0`. A re-run of the same step reuses it. */
  readonly label: string;
  /** Sent on standard input. */
  readonly prompt: string;
  /** Absolute path of the git worktree Tirion works in. */
  readonly worktree: string;
  /** Session id of an earlier run of this item, continued with `--resume`. */
  readonly resume?: string;
}

export type TirionRunStatus = SubagentSessionRecord["status"];

export interface TirionRunResult {
  /** True when Tirion exited 0. */
  readonly ok: boolean;
  readonly status: TirionRunStatus;
  readonly exitCode: number;
  /** The session the run used, to continue it later. */
  readonly sessionId?: string;
  /** Tirion's final answer. */
  readonly finalText: string;
  /** Runs made, counting the retries after a lost connection. */
  readonly attempts: number;
  /** The result file of the last attempt. */
  readonly resultFile: string;
  /** Why the run failed. */
  readonly error?: string;
}

/** What the workflow needs from the Coder; tests pass a fake. */
export interface Coder {
  run(request: TirionRunRequest): Promise<TirionRunResult>;
}

/** The fields of Tirion's `result-json` aggregate the crew reads. */
export interface TirionResultFile {
  readonly sessionId?: string;
  readonly exitCode?: number;
  /** `exit_classification`, such as `success`. */
  readonly classification?: string;
  readonly finalText: string;
}

/** Parses a `--format result-json` document. Undefined when the text is not one. */
export function parseTirionResult(text: string): TirionResultFile | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  return {
    ...(typeof value.session_id === "string" ? { sessionId: value.session_id } : {}),
    ...(typeof value.exit_code === "number" ? { exitCode: value.exit_code } : {}),
    ...(typeof value.exit_classification === "string"
      ? { classification: value.exit_classification }
      : {}),
    finalText: typeof value.final_text === "string" ? value.final_text : "",
  };
}

/** The caller-assigned session id of an item's Tirion session. */
export function tirionSessionAlias(item: string): string {
  return `night-${itemSlug(item)}`;
}

export interface TirionArgsOptions {
  readonly worktree: string;
  readonly resultFile: string;
  readonly timeoutSeconds: number;
  /** Continue this session. */
  readonly resume?: string;
  /** Without `resume`: the id a new session is started under, or reopened when it exists. */
  readonly sessionAlias: string;
  readonly extraArgs?: readonly string[];
}

/**
 * The arguments of one headless Tirion run. With a known session id the run continues it
 * (`--resume`). Without one it runs under an id derived from the item with `--resume-existing`:
 * a first run starts that session, and the run that repeats a killed one reopens it instead of
 * starting over.
 */
export function tirionArgs(options: TirionArgsOptions): string[] {
  const session = options.resume
    ? ["--resume", options.resume]
    : ["--session-id", options.sessionAlias, "--resume-existing"];
  return [
    "--prompt",
    "-",
    "--cd",
    options.worktree,
    "--format",
    "result-json",
    "--result-file",
    options.resultFile,
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(options.timeoutSeconds),
    ...session,
    ...(options.extraArgs ?? []),
  ];
}

/** The part of `SubagentSupervisor` the worker uses. */
export type SubagentLauncher = Pick<SubagentSupervisor, "start" | "wait">;

export type TirionEvent = "tirion.started" | "tirion.finished";

export interface TirionWorkerOptions {
  readonly supervisor: SubagentLauncher;
  /** Runs the command; its policy must pass the model credential on (`createTirionSandbox`). */
  readonly sandbox: Sandbox;
  /** Root of the evidence, `.nightshift/tirion` in production. */
  readonly evidenceDir: string;
  /** Time limit of one Tirion run, passed to Tirion as `--timeout`. */
  readonly timeoutMs: number;
  /** @default "tirion" */
  readonly command?: string;
  /** Arguments added to every run, such as `--access workspace`. */
  readonly extraArgs?: readonly string[];
  /** Retries after exit code 75. @default 3 */
  readonly retries?: number;
  /** Wait before the first retry; it doubles for each later one. @default 30000 */
  readonly backoffMs?: number;
  /** Waits between retries; tests pass a fake. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Told when each run starts and ends, for the run log. */
  readonly onEvent?: (event: TirionEvent, item: string, detail: JsonObject) => void;
}

interface Attempt {
  readonly request: TirionRunRequest;
  readonly number: number;
  readonly resume: string | undefined;
  readonly resultFile: string;
  readonly sessionFile: string;
}

function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}

const ERROR_TAIL_CHARS = 2000;

/** Why a run that did not succeed failed, from what Omega and Tirion reported. */
function failureOf(record: SubagentSessionRecord): string {
  const result = record.result;
  const head = record.message ?? record.error ?? result?.summary ?? `Tirion run ${record.status}`;
  const stderr = result?.stderr.trim().slice(-ERROR_TAIL_CHARS) ?? "";
  return stderr === "" ? head : `${head}\n${stderr}`;
}

/**
 * Runs Tirion as an Omega CLI subagent: a shell subagent profile, started and awaited through a
 * `SubagentSupervisor`. Each run's result file and session export stay under
 * `<evidenceDir>/<item-id>/`.
 */
export class TirionWorker implements Coder {
  readonly #options: TirionWorkerOptions;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: TirionWorkerOptions) {
    this.#options = options;
    this.#sleep =
      options.sleep ?? ((ms) => new Promise<void>((resolve) => void setTimeout(resolve, ms)));
  }

  /** The evidence directory of an item. The id is percent-encoded, so it cannot leave the root. */
  evidencePath(item: string): string {
    return join(this.#options.evidenceDir, encodeURIComponent(item));
  }

  /** The subagent profile of one attempt. */
  profile(attempt: Omit<Attempt, "number">): SubagentProfile {
    const { request } = attempt;
    return createShellSubagentProfile({
      id: "tirion",
      name: "Tirion",
      runtime: "code-agent",
      command: this.#options.command ?? "tirion",
      args: tirionArgs({
        worktree: request.worktree,
        resultFile: attempt.resultFile,
        timeoutSeconds: Math.max(1, Math.floor(this.#options.timeoutMs / 1000)),
        sessionAlias: tirionSessionAlias(request.item),
        ...(attempt.resume ? { resume: attempt.resume } : {}),
        ...(this.#options.extraArgs ? { extraArgs: this.#options.extraArgs } : {}),
      }),
      env: { TIRION_SESSION_EXPORT_FILE: attempt.sessionFile },
      timeoutMs: this.#options.timeoutMs + TIRION_TIMEOUT_GRACE_MS,
      description: "Implements a task brief in a git worktree.",
    });
  }

  /**
   * Runs the request, again after each exit code 75 with a growing wait, at most `retries` more
   * times. A failed run is a result with `ok: false`, never a throw.
   */
  async run(request: TirionRunRequest): Promise<TirionRunResult> {
    const dir = this.evidencePath(request.item);
    mkdirSync(dir, { recursive: true });
    const retries = this.#options.retries ?? DEFAULT_TIRION_RETRIES;
    const base = this.#options.backoffMs ?? DEFAULT_TIRION_BACKOFF_MS;
    let resume = request.resume;
    for (let number = 1; ; number += 1) {
      const stem = join(dir, `${request.label}-${number}`);
      const result = await this.#attempt({
        request,
        number,
        resume,
        resultFile: `${stem}.result.json`,
        sessionFile: `${stem}.session.json`,
      });
      if (result.exitCode !== TIRION_CONNECTION_LOST_EXIT || number > retries) return result;
      resume = result.sessionId ?? resume;
      // The runs are counted from 1, the retries of the backoff from 0.
      await this.#sleep(backoffDelay({ base, ...TIRION_BACKOFF }, number - 1));
    }
  }

  async #attempt(attempt: Attempt): Promise<TirionRunResult> {
    const { request, number, resultFile } = attempt;
    // A file left by the run this one repeats must not be read as this run's result.
    rmSync(resultFile, { force: true });
    const about = { label: request.label, attempt: number };
    this.#options.onEvent?.("tirion.started", request.item, {
      ...about,
      resumed: attempt.resume !== undefined,
    });
    const profile = this.profile(attempt);
    const started = await this.#options.supervisor.start({
      task: `Tirion run ${request.label} for item ${request.item}`,
      stdin: request.prompt,
      profile,
      sandbox: this.#options.sandbox,
      ...(profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs }),
      metadata: { item: request.item, ...about },
    });
    const record = await this.#options.supervisor.wait(started.id);
    const result = this.#result(attempt, record);
    this.#options.onEvent?.("tirion.finished", request.item, {
      ...about,
      status: result.status,
      exitCode: result.exitCode,
      ...(result.sessionId === undefined ? {} : { session: result.sessionId }),
    });
    return result;
  }

  #result(attempt: Attempt, record: SubagentSessionRecord): TirionRunResult {
    const output = record.result;
    const parsed = parseTirionResult(readIfPresent(attempt.resultFile) ?? output?.stdout ?? "");
    const ok = record.status === "succeeded";
    const sessionId = parsed?.sessionId ?? attempt.resume;
    return {
      ok,
      status: record.status,
      // A run Omega refused or could not start has no result: any failure code but 75 will do.
      exitCode: output?.exitCode ?? 1,
      finalText: parsed?.finalText ?? "",
      attempts: attempt.number,
      resultFile: attempt.resultFile,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(ok ? {} : { error: failureOf(record) }),
    };
  }
}

export interface TirionSandboxOptions {
  /** The directory commands start in; the target repository's checkout. */
  readonly root: string;
  /** Time limit of one Tirion run. */
  readonly timeoutMs: number;
  /** Host variables passed to Tirion. @default the model credential */
  readonly secretEnv?: readonly string[];
}

/**
 * The sandbox Tirion runs in. Omega starts a command from `PATH`, `HOME` and the temp variables
 * only, so the model credential is named in `secretEnv` to reach the child.
 */
export function createTirionSandbox(options: TirionSandboxOptions): Sandbox {
  return createSandbox({
    mode: "local",
    root: options.root,
    timeoutMs: options.timeoutMs + TIRION_TIMEOUT_GRACE_MS,
    secretEnv: [...(options.secretEnv ?? [SECRET_ENV.anthropicApiKey])],
  });
}

export interface TirionSupervisorOptions {
  /** File of the subagent session store, `.nightshift/tirion/sessions.json` in production. */
  readonly sessionsPath: string;
  /** Time limit of one Tirion run; Omega's own default of 2 minutes is too short. */
  readonly timeoutMs: number;
}

/** A `SubagentSupervisor` with a file session store and an explicit default time limit. */
export function createTirionSupervisor(options: TirionSupervisorOptions): SubagentSupervisor {
  return new SubagentSupervisor({
    supervisorId: "nightshift",
    store: new FileSubagentSessionStore(options.sessionsPath),
    runner: new CommandSubagentRunner({
      defaultTimeoutMs: options.timeoutMs + TIRION_TIMEOUT_GRACE_MS,
    }),
  });
}

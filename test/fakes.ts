import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { CheckpointStore } from "../src/checkpoint.ts";
import { type BacklogItem, itemBranch, itemSlug } from "../src/item.ts";
import { isMissingFile, JsonlFile } from "../src/jsonl.ts";
import { Ledger } from "../src/ledger.ts";
import type { CrewMemory } from "../src/memory.ts";
import type { RebaseResult } from "../src/rebase.ts";
import { CONVENTIONS_INSTRUCTIONS } from "../src/roles/gatekeeper.ts";
import { plannerAgent } from "../src/roles/planner.ts";
import { RunLog } from "../src/runlog.ts";
import type { Gatekeeper, Learned, TaskDeps } from "../src/steps.ts";
import type { Coder } from "../src/tirion.ts";
import type { TaskRunOptions } from "../src/workflow.ts";
import type { Workspace } from "../src/worktree.ts";
import { fakeClock } from "./helpers.ts";

export const ITEM: BacklogItem = {
  id: "todo-1",
  source: "todo",
  title: "Handle the empty list",
  detail: "src/list.ts:12 TODO handle the empty list",
  priority: 2,
};

/** The brief the fake model answers every item with. */
export const BRIEF = "Goal: handle the empty list.\nAcceptance criteria:\n- no crash";

/** The convention the fake model names for every merged item it is asked about. */
export const CONVENTION = "Tests replace the outside world with fakes.";

/** The files the fake git names for the branch of every item. */
export const CHANGED_FILES: readonly string[] = ["src/list.ts", "test/list.test.ts"];

/** The commit the fake branch of every item is at, until a fake rebase moves it. */
export const HEAD = "1111111";

/** What the fake rebase answers when its script says nothing: the branch is on top of main. */
export const UP_TO_DATE: RebaseResult = { status: "up-to-date", head: HEAD };

/** A rebase that moved the branch off `HEAD`. */
export const REBASED: RebaseResult = { status: "rebased", head: "2222222", previous: HEAD };

/** One answer of the fake rebase: a result, or the fetch of main failing. */
export type FakeRebase = RebaseResult | "fetch-failed";

/** The result of each call of a step, by the number of calls that finished before it; true when absent. */
export interface WorldScript {
  readonly code?: readonly boolean[];
  readonly verify?: readonly boolean[];
  /** The commit the fake local checks say they ran on, call by call as `verify` is; none when absent. */
  readonly verifySha?: readonly (string | undefined)[];
  readonly gate?: readonly boolean[];
  readonly merge?: readonly boolean[];
  /**
   * With it the crew rebases before `open_pr` and before `merge`, as in production; an answer
   * that is absent is `UP_TO_DATE`. Without it the task has no rebase at all.
   */
  readonly rebase?: readonly FakeRebase[];
  /** A step whose fake throws. */
  readonly throwAt?: string;
}

/** Called when a fake starts (`start`) and after its side effect is in place (`effect`). */
export type WorldHook = (step: string, phase: "start" | "effect", occurrence: number) => void;

export interface FakePullRequest {
  number: number;
  open: boolean;
  merged: boolean;
}

/** What the fake outside world holds: the effects that must happen once however often a step runs. */
export interface WorldState {
  prs: Record<string, FakePullRequest>;
  opened: number;
  merges: number;
  closed: number;
  needsHuman: string[];
  worktrees: string[];
  /** The item of every cleanup of a worktree and its branch, in the order they were asked for. */
  released?: string[];
}

export interface WorldCall {
  readonly step: string;
  readonly phase: "start" | "done";
  readonly [detail: string]: unknown;
}

const EMPTY: WorldState = {
  prs: {},
  opened: 0,
  merges: 0,
  closed: 0,
  needsHuman: [],
  worktrees: [],
};

/**
 * Fakes for git, GitHub, SonarQube, Tirion and the model. Their state and the log of their calls
 * are files, so they outlive a killed process the way the real services do.
 */
export class FakeWorld {
  readonly #statePath: string;
  readonly #calls: JsonlFile;
  readonly #script: WorldScript;
  readonly #hook: WorldHook | undefined;

  constructor(dir: string, script: WorldScript = {}, hook?: WorldHook) {
    this.#statePath = join(dir, "world.json");
    this.#calls = new JsonlFile(join(dir, "calls.jsonl"));
    this.#script = script;
    this.#hook = hook;
  }

  state(): WorldState {
    try {
      return JSON.parse(readFileSync(this.#statePath, "utf8")) as WorldState;
    } catch (error) {
      if (isMissingFile(error)) return structuredClone(EMPTY);
      throw error;
    }
  }

  calls(): WorldCall[] {
    return this.#calls.read() as WorldCall[];
  }

  /** The steps that started, in order. */
  started(): string[] {
    return this.calls()
      .filter((call) => call.phase === "start")
      .map((call) => call.step);
  }

  /** The calls of one step that started, with what they were given. */
  startsOf(step: string): WorldCall[] {
    return this.calls().filter((call) => call.step === step && call.phase === "start");
  }

  #count(step: string, phase: "start" | "done"): number {
    return this.calls().filter((call) => call.step === step && call.phase === phase).length;
  }

  #update(change: (state: WorldState) => void): void {
    const state = this.state();
    change(state);
    writeFileSync(this.#statePath, JSON.stringify(state));
  }

  /** Runs one fake call: logs it, applies `effect`, and gives the hook its two chances to kill. */
  call<T>(step: string, detail: Record<string, unknown>, effect: (finished: number) => T): T {
    const occurrence = this.#count(step, "start") + 1;
    this.#calls.append({ step, phase: "start", ...detail });
    this.#hook?.(step, "start", occurrence);
    if (this.#script.throwAt === step) throw new Error(`${step} is down`);
    const result = effect(this.#count(step, "done"));
    this.#hook?.(step, "effect", occurrence);
    this.#calls.append({ step, phase: "done" });
    return result;
  }

  readonly model: ModelProvider = {
    id: "fake",
    supports: ["text"],
    generate: async (request) => {
      const prompt = request.messages.at(-1)?.content;
      const system = request.messages.find((message) => message.role === "system")?.content;
      const said = { prompt: String(prompt ?? ""), system: String(system ?? "") };
      // The Gatekeeper agent, asked for the conventions of a merged item.
      if (said.system === CONVENTIONS_INSTRUCTIONS) {
        return this.call("conventions", said, () => ({ content: JSON.stringify([CONVENTION]) }));
      }
      return this.call("plan", said, () => ({ content: BRIEF }));
    },
  };

  readonly coder: Coder = {
    run: async (request) =>
      this.call(
        "code",
        { label: request.label, resume: request.resume ?? null, prompt: request.prompt },
        (finished) => {
          const ok = this.#script.code?.[finished] ?? true;
          return {
            ok,
            status: ok ? "succeeded" : "failed",
            exitCode: ok ? 0 : 1,
            sessionId: `sess_${itemSlug(request.item)}`,
            finalText: `Implemented in ${request.label}.`,
            attempts: 1,
            resultFile: join(request.worktree, `${request.label}.result.json`),
            ...(ok ? {} : { error: "Tirion exited with code 1" }),
          };
        },
      ),
  };

  readonly workspace: Workspace = {
    prepare: async (item) => {
      const worktree = `/worktrees/${itemSlug(item.id)}`;
      this.#update((state) => {
        if (!state.worktrees.includes(worktree)) state.worktrees.push(worktree);
      });
      return { branch: itemBranch(item.id), worktree };
    },
    check: async (worktree) =>
      this.call("verify", { worktree }, (finished) => {
        const passed = this.#script.verify?.[finished] ?? true;
        const sha = this.#script.verifySha?.[finished];
        return {
          passed,
          output: passed ? "all checks passed" : `check failure ${finished + 1}`,
          ...(sha === undefined ? {} : { sha }),
        };
      }),
    changedFiles: async () => [...CHANGED_FILES],
    release: async (item) => {
      this.#update((state) => {
        state.released = [...(state.released ?? []), item.id];
      });
    },
  };

  /** The rebase onto `origin/main`, answered from the script. */
  readonly rebase = async (worktree: string): Promise<RebaseResult> =>
    this.call("rebase", { worktree }, (finished) => {
      const answer = this.#script.rebase?.[finished] ?? UP_TO_DATE;
      if (answer === "fetch-failed") throw new Error("git fetch of origin/main failed: no route");
      return answer;
    });

  readonly gatekeeper: Gatekeeper = {
    push: async ({ branch, lease }) => this.call("push", { branch, lease }, () => undefined),
    openPr: async ({ branch, rounds }) =>
      this.call("open_pr", { branch, rounds }, () => {
        const existing = this.state().prs[branch];
        if (existing)
          return { number: existing.number, url: prUrl(existing.number), created: false };
        const number = this.state().opened + 1;
        this.#update((state) => {
          state.opened = number;
          state.prs[branch] = { number, open: true, merged: false };
        });
        return { number, url: prUrl(number), created: true };
      }),
    gate: async ({ pr }) =>
      this.call("gate", { pr: pr.number }, (finished) => {
        const green = this.#script.gate?.[finished] ?? true;
        return green
          ? { green, summary: "Quality gate passed", findings: "" }
          : { green, summary: "Quality gate failed", findings: `finding ${finished + 1}` };
      }),
    merge: async ({ pr }) =>
      this.call("merge", { pr: pr.number }, (finished) => {
        if (!(this.#script.merge?.[finished] ?? true)) {
          return { merged: false, reason: "The branch is behind main" };
        }
        this.#update((state) => {
          const found = Object.values(state.prs).find((entry) => entry.number === pr.number);
          // The merge check before the merge: a merged pull request is not merged again.
          if (!found || found.merged) return;
          found.merged = true;
          found.open = false;
          state.merges += 1;
        });
        return { merged: true };
      }),
    giveUp: async ({ item, pr, reason }) =>
      this.call("give_up", { pr: pr?.number ?? null, reason }, () => {
        this.#update((state) => {
          const found = Object.values(state.prs).find((entry) => entry.number === pr?.number);
          if (found?.open) {
            found.open = false;
            state.closed += 1;
          }
          if (!state.needsHuman.includes(item.id)) state.needsHuman.push(item.id);
        });
      }),
  };
}

function prUrl(number: number): string {
  return `https://github.example/pull/${number}`;
}

export interface TaskFixture {
  readonly world: FakeWorld;
  readonly ledger: Ledger;
  readonly checkpoints: CheckpointStore;
  readonly runLog: RunLog;
  readonly options: TaskRunOptions;
}

export interface TaskFixtureOptions {
  readonly script?: WorldScript;
  readonly hook?: WorldHook;
  readonly ledger?: Ledger;
  readonly item?: BacklogItem;
  /** The crew's memory: the record step keeps lessons in it and the Planner recalls them. */
  readonly memory?: CrewMemory;
  /** The time budget of an item (`limits.itemMinutes`). @default 90 */
  readonly itemMinutes?: number;
}

/** The run log line of a finished step that took `minutes`, as any process of the run wrote it. */
export function logWorked(runLog: RunLog, minutes: number, item: string = ITEM.id): void {
  runLog.append("step.finished", {
    item,
    role: "coder",
    detail: { step: "code", status: "succeeded", durationMs: minutes * 60_000 },
  });
}

/** Everything `runTask` needs, on fakes, with its state under `dir`. */
export function taskFixture(dir: string, fixture: TaskFixtureOptions = {}): TaskFixture {
  const world = new FakeWorld(dir, fixture.script, fixture.hook);
  const { memory } = fixture;
  const ledger =
    fixture.ledger ?? new Ledger({ path: join(dir, "ledger.jsonl"), now: fakeClock() });
  const checkpoints = new CheckpointStore({ dir: join(dir, "checkpoints"), now: fakeClock() });
  const runLog = new RunLog({ dir: join(dir, "runs"), runId: "night-test", now: fakeClock() });
  const deps: TaskDeps = {
    coder: world.coder,
    workspace: world.workspace,
    gatekeeper: world.gatekeeper,
    ledger,
    reviseRounds: 3,
    ...(fixture.script?.rebase ? { rebase: world.rebase } : {}),
    budget: { itemMinutes: fixture.itemMinutes ?? 90, readLog: () => runLog.entries() },
    evidenceDir: join(dir, "tirion"),
    ...(memory ? { remember: (learned: Learned) => memory.learn(learned) } : {}),
    log: (event, fields) => void runLog.append(event, fields),
  };
  const options: TaskRunOptions = {
    item: fixture.item ?? ITEM,
    deps,
    planner: plannerAgent("fake"),
    providers: [world.model],
    ...(memory ? { memory: memory.store } : {}),
    checkpoints,
    maxSupersteps: 64,
  };
  return { world, ledger, checkpoints, runLog, options };
}

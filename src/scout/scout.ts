import { join } from "node:path";
import {
  AgentWorkflowRunner,
  type AgentWorkflowRunOutput,
  defineWorkflow,
  type JsonObject,
  OmegaRuntime,
  type OmegaWorkflow,
  type ToolDefinition,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import {
  type NightshiftConfig,
  type ReadTextFile,
  type Secrets,
  type SourceName,
  type SourceWeights,
  STATE_DIR,
} from "../config.ts";
import { GitHubClient } from "../github.ts";
import { asRecord, asRecords, asString, type Fetch, type Sleep } from "../http.ts";
import { type BacklogItem, isBacklogItem, itemFromJson, itemToJson } from "../item.ts";
import { SonarClient } from "../sonar.ts";
import { type RunCommand, worktreesDirOf } from "../worktree.ts";
import { coverageSource } from "./coverage.ts";
import { dependenciesSource } from "./dependencies.ts";
import { githubCiSource } from "./github-ci.ts";
import { githubIssuesSource } from "./github-issues.ts";
import { longFilesSource } from "./long-files.ts";
import type { RepoFiles } from "./repo-files.ts";
import { skippedTestsSource } from "./skipped-tests.ts";
import { sonarSource } from "./sonar.ts";
import type { WorkSource } from "./source.ts";
import { todoSource } from "./todo.ts";
import { tooManyParametersSource } from "./too-many-parameters.ts";
import { undocumentedExportsSource } from "./undocumented-exports.ts";

export const SCOUT_WORKFLOW_ID = "nightshift-scout";

/** The longest one source may take; Omega sets no limit of its own. */
export const DEFAULT_SOURCE_TIMEOUT_MS = 5 * 60_000;

/** A source that could not be scanned. The other sources still yield their items. */
export interface SourceFailure {
  readonly source: string;
  readonly error: string;
}

/** What one scan found. */
export interface Backlog {
  /** Each item once, the most urgent first. */
  readonly items: readonly BacklogItem[];
  readonly failures: readonly SourceFailure[];
}

/** The id of a source's step and the end of its tool's name: no `-`, which a tool name cannot have. */
function stepId(source: WorkSource): string {
  return source.name.replaceAll("-", "_");
}

/**
 * The Omega tool that scans one source. It takes no input and only reads. A source that throws
 * is an answer with an `error`, so one source that is down does not stop the scan of the others.
 */
export function sourceTool(
  source: WorkSource,
  timeoutMs: number = DEFAULT_SOURCE_TIMEOUT_MS,
): ToolDefinition {
  return tool({
    name: `nightshift_scout_${stepId(source)}`,
    description: `Collects the work items of the ${source.name} source of the target repository.`,
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { readOnly: true, timeoutMs },
    execute: async (): Promise<JsonObject> => {
      try {
        return { source: source.name, items: (await source.collect()).map(itemToJson) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { source: source.name, items: [], error: message };
      }
    },
  }) as ToolDefinition;
}

/** The scan as an Omega workflow: one tool step for each source, in order, and no model. */
export function defineScoutWorkflow(
  sources: readonly WorkSource[],
  timeoutMs: number = DEFAULT_SOURCE_TIMEOUT_MS,
): OmegaWorkflow {
  return defineWorkflow({
    id: SCOUT_WORKFLOW_ID,
    name: "Night Shift scout",
    description: "Collects work items from the target repository into the backlog.",
    steps: sources.map((source) => toolStep(stepId(source), sourceTool(source, timeoutMs))),
  });
}

interface SourceResult {
  readonly items: readonly BacklogItem[];
  readonly error?: string;
}

/** The part of a workflow run's output a scan is read from. */
export interface ScanOutput {
  readonly status: string;
  readonly steps: readonly {
    readonly nodeId: string;
    readonly status: string;
    readonly error?: string;
    readonly toolResult?: { readonly content: unknown };
  }[];
}

/** What the step of a source left in the run; a step that never ran has no result. */
function sourceResult(output: ScanOutput, source: WorkSource): SourceResult {
  const step = output.steps.findLast((result) => result.nodeId === stepId(source));
  if (!step) return { items: [], error: `The scan ended ${output.status} before this source` };
  if (step.status !== "succeeded") {
    return { items: [], error: step.error ?? `The source's step ended ${step.status}` };
  }
  const content = asRecord(step.toolResult?.content);
  const error = asString(content.error);
  return {
    items: asRecords(content.items).filter(isBacklogItem).map(itemFromJson),
    ...(error === "" ? {} : { error }),
  };
}

/** The weight the configuration gives a source: 0 for a source it does not name. */
export function sourceWeight(weights: SourceWeights, source: string): number {
  return Object.entries(weights).find(([name]) => name === source)?.[1] ?? 0;
}

/** The item with the weight of its source added to its priority. */
function weighted(item: BacklogItem, weights: SourceWeights): BacklogItem {
  return { ...item, priority: item.priority + sourceWeight(weights, item.source) };
}

/**
 * The backlog of a finished scan: each id once, the lowest priority number first, where the
 * priority of an item is the one its source gave it plus the weight of that source. A source
 * whose step failed, or never ran because an earlier step stopped the run, is a failure.
 */
export function readScan(
  output: ScanOutput,
  sources: readonly WorkSource[],
  weights: SourceWeights = {},
): Backlog {
  const results = sources.map((source) => ({
    source: source.name,
    result: sourceResult(output, source),
  }));
  const byId = new Map<string, BacklogItem>();
  for (const item of results.flatMap(({ result }) => result.items)) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  return {
    // The sort is stable: items of one priority stay in the order of their sources.
    items: [...byId.values()]
      .map((item) => weighted(item, weights))
      .sort((a, b) => a.priority - b.priority),
    failures: results.flatMap(({ source, result }) =>
      result.error === undefined ? [] : [{ source, error: result.error }],
    ),
  };
}

export interface ScoutOptions {
  /** The enabled sources, in the order they are scanned. */
  readonly sources: readonly WorkSource[];
  /** The longest one source may take. @default 5 minutes */
  readonly sourceTimeoutMs?: number;
  /** Added to the priority of each source's items before they are ordered. @default no weights */
  readonly sourceWeights?: SourceWeights;
}

/**
 * A scan takes a superstep for each source and one each for the workflow's input and output
 * nodes. The budget is set from that; Omega's default of 64 is not relied on.
 */
const EDGE_SUPERSTEPS = 2;

/** Collects the backlog: runs the sources as Omega tools, with no model. */
export class Scout {
  readonly #sources: readonly WorkSource[];
  readonly #timeoutMs: number;
  readonly #weights: SourceWeights;

  constructor(options: ScoutOptions) {
    this.#sources = options.sources;
    this.#timeoutMs = options.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
    this.#weights = options.sourceWeights ?? {};
  }

  /** The names of the sources a scan reads. */
  get sources(): SourceName[] {
    return this.#sources.map((source) => source.name);
  }

  /** Scans every source. A source that fails is listed in `failures`; a scan does not throw for it. */
  async backlog(): Promise<Backlog> {
    if (this.#sources.length === 0) return { items: [], failures: [] };
    const { workflow, tools } = defineScoutWorkflow(this.#sources, this.#timeoutMs);
    const runtime = new OmegaRuntime();
    for (const definition of tools) runtime.tools.register(definition);
    const runner = new AgentWorkflowRunner({
      runtime,
      // A scan only reads and is short: one that died is run again from its start.
      journal: false,
      maxSupersteps: this.#sources.length + EDGE_SUPERSTEPS,
    });
    const output: AgentWorkflowRunOutput = await runner.run(workflow, { input: {} });
    return readScan(output, this.#sources, this.#weights);
  }
}

export interface ScoutSetup {
  readonly config: NightshiftConfig;
  readonly secrets: Pick<Secrets, "githubToken" | "sonarqubeToken">;
  /** Runs `git grep` and `npm outdated`, in the sandbox of the target repository. */
  readonly run: RunCommand;
  readonly fetch?: Fetch;
  readonly sleep?: Sleep;
  /** Reads the coverage report; tests pass a fake. */
  readonly readText?: ReadTextFile;
  /** Lists the checkout and reads its test and source files; tests pass a fake. */
  readonly files?: RepoFiles;
}

function httpOptions(setup: ScoutSetup) {
  return {
    ...(setup.fetch ? { fetch: setup.fetch } : {}),
    ...(setup.sleep ? { sleep: setup.sleep } : {}),
  };
}

function githubClient(setup: ScoutSetup): GitHubClient {
  return new GitHubClient({
    repo: setup.config.target.repo,
    token: setup.secrets.githubToken,
    ...httpOptions(setup),
  });
}

/** How each source of the configuration is made. */
const SOURCE_BUILDERS: Record<SourceName, (setup: ScoutSetup) => WorkSource> = {
  sonar: (setup) =>
    sonarSource({
      sonar: new SonarClient({
        sonar: setup.config.sonar,
        token: setup.secrets.sonarqubeToken,
        ...httpOptions(setup),
      }),
    }),
  "github-issues": (setup) => githubIssuesSource({ github: githubClient(setup) }),
  "github-ci": (setup) => githubCiSource({ github: githubClient(setup) }),
  coverage: (setup) =>
    coverageSource({
      repoPath: setup.config.target.path,
      ...(setup.readText ? { readText: setup.readText } : {}),
    }),
  todo: (setup) => todoSource({ repoPath: setup.config.target.path, run: setup.run }),
  "skipped-tests": (setup) =>
    skippedTestsSource({
      repoPath: setup.config.target.path,
      // Where the crew keeps its worktrees of this checkout, as `createCrew` places them.
      worktreesDir: worktreesDirOf(join(setup.config.target.path, STATE_DIR)),
      ...(setup.files ? { files: setup.files } : {}),
    }),
  dependencies: (setup) =>
    dependenciesSource({ repoPath: setup.config.target.path, run: setup.run }),
  "long-files": (setup) =>
    longFilesSource({
      repoPath: setup.config.target.path,
      maxLines: setup.config.limits.longFileLines,
      ...(setup.files ? { files: setup.files } : {}),
    }),
  "undocumented-exports": (setup) =>
    undocumentedExportsSource({
      repoPath: setup.config.target.path,
      ...(setup.files ? { files: setup.files } : {}),
    }),
  "too-many-parameters": (setup) =>
    tooManyParametersSource({
      repoPath: setup.config.target.path,
      maxParameters: setup.config.limits.maxFunctionParameters,
      ...(setup.files ? { files: setup.files } : {}),
    }),
};

/** The enabled sources of the configured target repository, in the order of the configuration. */
export function createSources(setup: ScoutSetup): WorkSource[] {
  return setup.config.sources.map((name) => SOURCE_BUILDERS[name](setup));
}

/** The Scout of the configured target repository and SonarQube project. */
export function createScout(setup: ScoutSetup): Scout {
  return new Scout({
    sources: createSources(setup),
    sourceWeights: setup.config.sourceWeights ?? {},
  });
}

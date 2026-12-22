import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStreamEvent,
  AgentWorkflowStreamEventHandler,
  JsonValue,
} from "@future-agi/omega-core";
import { isMissingFile, isRecord } from "./jsonl.ts";

const SUFFIX = ".json";

/** The content of `.nightshift/checkpoints/<item-id>.json`: all a restart needs to resume the item. */
export interface StoredCheckpoint {
  /** The backlog item's stable id. */
  readonly item: string;
  /** When the file was written, ISO 8601 UTC. */
  readonly savedAt: string;
  readonly workflowId: string;
  /** The run that wrote the checkpoint; a resumed run gets a new id. */
  readonly workflowRunId: string;
  /** The workflow input, passed again to `runner.resume(workflow, { input }, { checkpoint })`. */
  readonly input: JsonValue;
  /** The latest checkpoint of the item's workflow run. */
  readonly checkpoint: AgentWorkflowCheckpoint;
}

export interface CheckpointStoreOptions {
  /** Directory of the checkpoint files, `.nightshift/checkpoints` in production. */
  readonly dir: string;
  /** The clock. @default the wall clock */
  readonly now?: () => Date;
}

function isCheckpoint(value: unknown): value is AgentWorkflowCheckpoint {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.phase === "string" &&
    typeof value.superstep === "number" &&
    Array.isArray(value.nextNodeIds) &&
    isRecord(value.state)
  );
}

function isStoredCheckpoint(value: unknown): value is StoredCheckpoint {
  return (
    isRecord(value) &&
    typeof value.item === "string" &&
    typeof value.savedAt === "string" &&
    typeof value.workflowId === "string" &&
    typeof value.workflowRunId === "string" &&
    value.input !== undefined &&
    isCheckpoint(value.checkpoint)
  );
}

function parseStored(text: string, path: string): StoredCheckpoint {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new Error(`Checkpoint file ${path} is not valid JSON`, { cause });
  }
  if (!isStoredCheckpoint(value)) throw new Error(`Checkpoint file ${path} is not a checkpoint`);
  return value;
}

/**
 * Keeps the latest workflow checkpoint of each in-flight item on disk.
 *
 * Omega does not persist checkpoints, so `saver` is passed to the runner as `onEvent` and writes
 * every `workflow.checkpointed` event. A write goes to `<file>.tmp` and is renamed over the file,
 * so a kill at any moment leaves either the previous checkpoint or the new one, never half of one.
 */
export class CheckpointStore {
  readonly dir: string;
  readonly #now: () => Date;

  constructor(options: CheckpointStoreOptions) {
    this.dir = options.dir;
    this.#now = options.now ?? (() => new Date());
  }

  /** The checkpoint file of an item. The id is percent-encoded, so it cannot leave the directory. */
  pathFor(item: string): string {
    if (item === "") throw new Error("A checkpoint needs an item id");
    return join(this.dir, `${encodeURIComponent(item)}${SUFFIX}`);
  }

  /**
   * An `onEvent` handler for the runner of one item's workflow. It saves this run's own
   * checkpoints and ignores every other event, including a child workflow's
   * `workflow.subgraph.checkpointed`.
   */
  saver(item: string, input: JsonValue): AgentWorkflowStreamEventHandler {
    return (event: AgentWorkflowStreamEvent) => {
      if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
      this.save({
        item,
        workflowId: event.workflowId,
        workflowRunId: event.workflowRunId,
        input,
        checkpoint: event.checkpoint,
      });
    };
  }

  /** Atomically replaces the item's checkpoint file and returns what was written. */
  save(record: Omit<StoredCheckpoint, "savedAt">): StoredCheckpoint {
    const stored: StoredCheckpoint = { ...record, savedAt: this.#now().toISOString() };
    const path = this.pathFor(stored.item);
    const tmp = `${path}.tmp`;
    mkdirSync(this.dir, { recursive: true });
    // Flushed to disk before the rename, so the name never points at unwritten data.
    writeFileSync(tmp, `${JSON.stringify(stored)}\n`, { flush: true });
    renameSync(tmp, path);
    return stored;
  }

  /** The item's saved checkpoint, or undefined when it has none. Throws on an unreadable file. */
  load(item: string): StoredCheckpoint | undefined {
    const path = this.pathFor(item);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
    return parseStored(text, path);
  }

  /** Deletes the item's checkpoint, and a leftover `.tmp`, once the item is in the ledger. */
  remove(item: string): void {
    const path = this.pathFor(item);
    rmSync(path, { force: true });
    rmSync(`${path}.tmp`, { force: true });
  }

  /** Ids of the items that have a checkpoint, sorted: the items a restart may have to resume. */
  items(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith(SUFFIX))
      .map((name) => decodeURIComponent(name.slice(0, -SUFFIX.length)))
      .sort((a, b) => a.localeCompare(b));
  }
}

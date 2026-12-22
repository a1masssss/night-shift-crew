import { createHash } from "node:crypto";
import type { JsonObject } from "@future-agi/omega-core";
import { isRecord } from "./jsonl.ts";

/** One unit of work a Scout source found in the target repository. */
export interface BacklogItem {
  /** Stable across scans, so the same item is never queued twice. */
  readonly id: string;
  /** The work source the item came from. */
  readonly source: string;
  readonly title: string;
  readonly detail: string;
  /** Lower runs first. */
  readonly priority: number;
}

export function isBacklogItem(value: unknown): value is BacklogItem {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id !== "" &&
    typeof value.source === "string" &&
    typeof value.title === "string" &&
    typeof value.detail === "string" &&
    typeof value.priority === "number"
  );
}

/** The item as the JSON input of its workflow run. */
export function itemToJson(item: BacklogItem): JsonObject {
  return {
    id: item.id,
    source: item.source,
    title: item.title,
    detail: item.detail,
    priority: item.priority,
  };
}

/** Reads the item back from workflow state. Throws when the value is not an item. */
export function itemFromJson(value: unknown): BacklogItem {
  if (!isBacklogItem(value)) throw new Error("The workflow input is not a backlog item");
  return itemToJson(value) as unknown as BacklogItem;
}

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SLUG_WORDS = 48;

/**
 * A name for the item that is safe in a git branch, a directory and a Tirion session id: lower
 * case letters, digits, `_` and `-`. An id that already is one is used as it is; any other id
 * becomes its words plus a hash of the whole id, so two different ids never share a slug.
 */
export function itemSlug(id: string): string {
  if (id === "") throw new Error("An item needs an id");
  if (SAFE_ID.test(id)) return id;
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 8);
  const words = id
    .toLowerCase()
    .slice(0, SLUG_WORDS)
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
  return [...words, hash].join("-");
}

/** What the name of every branch of the crew starts with. */
export const BRANCH_PREFIX = "night/";

/** The branch an item is implemented on. */
export function itemBranch(id: string): string {
  return `${BRANCH_PREFIX}${itemSlug(id)}`;
}

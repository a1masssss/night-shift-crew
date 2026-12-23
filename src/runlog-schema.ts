import { isRecord } from "./jsonl.ts";
import { ROLES, type Role, type RunEvent } from "./runlog.ts";

/** The types a field of a run log line can have. */
export type FieldType = "string" | "number" | "boolean" | "array" | "object" | "role";

/** The type of a field; a `?` after it marks a field that may be left out. */
export type FieldSpec = FieldType | `${FieldType}?`;

/** The fields of an object, each with its type. A field the shape does not name is allowed. */
export type Shape = Readonly<Record<string, FieldSpec>>;

/** The fields of a line that not every event has. */
export type EventField = "item" | "role" | "detail";

/** What the crew writes for one event. */
export interface EventSchema {
  /** The fields every line of the event has, besides `ts`, `run` and `event`. */
  readonly required: readonly EventField[];
  /** The fields of `detail`. */
  readonly detail: Shape;
}

/** An event of the run as a whole, and one of the work on an item. */
const OF_THE_RUN: readonly EventField[] = ["role", "detail"];
const OF_AN_ITEM: readonly EventField[] = ["item", "role", "detail"];

const RUN_OPENED: EventSchema = { required: OF_THE_RUN, detail: { endAt: "string" } };
const PULL_REQUEST: EventSchema = {
  required: OF_AN_ITEM,
  detail: { number: "number", url: "string" },
};
/**
 * A verdict of the gate. `sha` is the commit it was measured on, and `checks` the GitHub checks of
 * that reading, each with its name, its state and its own `sha`; a line of an older log has neither.
 */
const GATE: EventSchema = {
  required: OF_AN_ITEM,
  detail: { pr: "number", summary: "string", sha: "string?", checks: "array?" },
};
const FAILURE: EventSchema = { required: OF_THE_RUN, detail: { error: "string" } };
/** The start and the end of a hold by the pause file: the line itself says all there is. */
const HOLD: EventSchema = { required: ["role"], detail: {} };

/**
 * Every event of the run log as the crew writes it today: one entry for each name in
 * `RUN_EVENTS`. It describes the lines, it does not change them: nothing is checked at write time.
 */
export const RUN_LOG_SCHEMA: Readonly<Record<RunEvent, EventSchema>> = {
  "run.started": RUN_OPENED,
  "run.resumed": RUN_OPENED,
  heartbeat: {
    required: OF_THE_RUN,
    // `nextScanAt` during the sleep before a rescan of an empty backlog: when that sleep ends.
    detail: { beat: "number", item: "string?", step: "string?", nextScanAt: "string?" },
  },
  "item.started": {
    required: OF_AN_ITEM,
    detail: { source: "string", title: "string", resumed: "boolean" },
  },
  "step.started": { required: OF_AN_ITEM, detail: { step: "string" } },
  // The duration is what an item's time budget is measured on; a line of an older log has none.
  // The plan step alone has a brief: its first 500 characters, and why its file is missing if so.
  // The verify step alone has `passed`, what the local checks said, and `sha`, the commit they ran
  // on when the worktree had no change besides it.
  "step.finished": {
    required: OF_AN_ITEM,
    detail: {
      step: "string",
      status: "string",
      durationMs: "number?",
      brief: "string?",
      briefError: "string?",
      passed: "boolean?",
      sha: "string?",
    },
  },
  "tirion.started": {
    required: OF_AN_ITEM,
    detail: { label: "string", attempt: "number", resumed: "boolean" },
  },
  "tirion.finished": {
    required: OF_AN_ITEM,
    detail: {
      label: "string",
      attempt: "number",
      status: "string",
      exitCode: "number",
      session: "string?",
    },
  },
  "pr.opened": PULL_REQUEST,
  "gate.passed": GATE,
  "gate.failed": GATE,
  "pr.merged": PULL_REQUEST,
  "item.finished": {
    required: OF_AN_ITEM,
    detail: { outcome: "string", pr: "string?", error: "string?" },
  },
  // Named by the specification; an unattended crew has no code that writes it.
  "human.input.requested": { required: [], detail: {} },
  "run.finished": { required: OF_THE_RUN, detail: { items: "number", reportError: "string?" } },
  // `skipped` when the scan left quarantined items out: each with its `id` and its `reason`. They
  // are not among the `pending`; a line of an older log has no `skipped`.
  "backlog.scanned": {
    required: OF_THE_RUN,
    detail: { items: "number", pending: "number", skipped: "array?", failures: "array?" },
  },
  "log.publish.failed": FAILURE,
  // With the item whose worktree stayed behind, when it is the one of an item that just ended.
  "worktree.cleanup.failed": FAILURE,
  "run.paused": HOLD,
  "run.unpaused": HOLD,
  // The pid and the start time of the supervisor whose lock was taken over.
  "lock.recovered": { required: OF_THE_RUN, detail: { pid: "number", startedAt: "string" } },
  // The Tirion runs in the log when the budget of the shift was found spent, and that budget.
  "budget.exhausted": { required: OF_THE_RUN, detail: { runs: "number", limit: "number" } },
  // The minutes before the end time in which no new item starts (`limits.lastStartMinutes`).
  "run.winding_down": { required: OF_THE_RUN, detail: { lastStartMinutes: "number" } },
  // The source that is skipped from here on, its `sourceLimits` entry and its items taken so far.
  "source.limit_reached": {
    required: OF_THE_RUN,
    detail: { source: "string", limit: "number", taken: "number" },
  },
  "quality.measured": {
    required: OF_THE_RUN,
    detail: { at: "string", issues: "number?", coverage: "number?" },
  },
  "report.written": {
    required: OF_THE_RUN,
    detail: {
      date: "string",
      merged: "number",
      failed: "number",
      needsHuman: "number",
      narrated: "boolean",
    },
  },
  "pr.summary.failed": { required: OF_AN_ITEM, detail: { pr: "number", error: "string" } },
  // The kind of the message, `start`, `given-up` or `end`, and the error or the status.
  "notify.failed": { required: OF_THE_RUN, detail: { kind: "string", error: "string" } },
  // The name of the check, where it ran (`local` or `github`) and the commit it ran on.
  "check.flaky": {
    required: OF_AN_ITEM,
    detail: { check: "string", source: "string", sha: "string" },
  },
};

/** The type of each field of a line that not every event has. */
const EVENT_FIELD_TYPES: Readonly<Record<EventField, FieldType>> = {
  item: "string",
  role: "role",
  detail: "object",
};

interface TypeCheck {
  /** The type in words, as a reason names it. */
  readonly name: string;
  readonly is: (value: unknown) => boolean;
}

const TYPE_CHECKS: Readonly<Record<FieldType, TypeCheck>> = {
  string: { name: "a string", is: (value) => typeof value === "string" },
  number: { name: "a number", is: (value) => typeof value === "number" },
  boolean: { name: "a boolean", is: (value) => typeof value === "boolean" },
  array: { name: "an array", is: (value) => Array.isArray(value) },
  object: { name: "an object", is: (value) => isRecord(value) },
  role: { name: `one of ${ROLES.join(", ")}`, is: (value) => ROLES.includes(value as Role) },
};

/** Why the value is not what the field must hold, or undefined when it is. */
function fieldFault(name: string, value: unknown, spec: FieldSpec): string | undefined {
  const optional = spec.endsWith("?");
  if (value === undefined) return optional ? undefined : `${name} is missing`;
  const check = TYPE_CHECKS[(optional ? spec.slice(0, -1) : spec) as FieldType];
  return check.is(value) ? undefined : `${name} is not ${check.name}`;
}

/** The first fault among the fields of the shape, or undefined when the record has none. */
function shapeFault(
  record: Record<string, unknown>,
  shape: Shape,
  prefix = "",
): string | undefined {
  for (const [name, spec] of Object.entries(shape)) {
    const fault = fieldFault(`${prefix}${name}`, record[name], spec);
    if (fault !== undefined) return fault;
  }
  return undefined;
}

/** The fields of a line of the event: the three every line has, then the event's own. */
function lineShape(schema: EventSchema): Shape {
  const own = Object.entries(EVENT_FIELD_TYPES).map(([name, type]): [string, FieldSpec] => [
    name,
    schema.required.includes(name as EventField) ? type : `${type}?`,
  ]);
  return { ts: "string", run: "string", ...Object.fromEntries(own) };
}

function entryFault(entry: Record<string, unknown>): string | undefined {
  const { event, detail } = entry;
  if (typeof event !== "string") return fieldFault("event", event, "string");
  if (!Object.hasOwn(RUN_LOG_SCHEMA, event)) return `unknown event ${JSON.stringify(event)}`;
  const schema = RUN_LOG_SCHEMA[event as RunEvent];
  const fault = shapeFault(entry, lineShape(schema));
  // Without a fault above, a detail that is there is an object.
  if (fault !== undefined || !isRecord(detail)) return fault;
  return shapeFault(detail, schema.detail, "detail.");
}

/**
 * Checks one line of a run log against the schema. Returns undefined for a line the crew could
 * have written, and otherwise the reason it is a bad one: it is blank, not JSON or not an object,
 * its event is unknown, or a field is missing or of the wrong type.
 */
export function checkRunLogLine(line: string): string | undefined {
  if (line.trim() === "") return "blank line";
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return "not valid JSON";
  }
  return isRecord(value) ? entryFault(value) : "not a JSON object";
}

/** A line of a run log that does not fit the schema. */
export interface BadLine {
  /** Counted from 1. */
  readonly lineNumber: number;
  readonly reason: string;
}

export interface RunLogVerdict {
  /** The lines that were checked. */
  readonly lines: number;
  /** The bad ones, in the order of the log. */
  readonly bad: readonly BadLine[];
}

/**
 * Checks every line of the text of a run log. The newline that ends the last line is not a line
 * of its own; any other blank line is a bad one.
 */
export function verifyRunLog(text: string): RunLogVerdict {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const bad = lines.flatMap((line, index) => {
    const reason = checkRunLogLine(line);
    return reason === undefined ? [] : [{ lineNumber: index + 1, reason }];
  });
  return { lines: lines.length, bad };
}

import type { JsonObject } from "@future-agi/omega-core";
import type { BranchRemover } from "./branches.ts";
import { shiftBudget } from "./budget.ts";
import type { CheckpointStore } from "./checkpoint.ts";
import { DEFAULT_LIMITS, type SourceLimits } from "./config.ts";
import { type FlakyCheck, unrecordedFlaky } from "./flaky.ts";
import type { GivenUpCommenter } from "./issue-comment.ts";
import { type BacklogItem, isBacklogItem, itemFromJson } from "./item.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import { flakyLesson, type Lesson } from "./memory.ts";
import type { RunNotifier } from "./notify.ts";
import { holdWhilePaused, type PauseCheck } from "./pause.ts";
import { type QuarantineEntry, quarantinedAmong, quarantineReasons } from "./quarantine.ts";
import {
  type IntervalTimers,
  type RunEvent,
  RunLog,
  type RunLogEntry,
  type RunLogFields,
  startHeartbeat,
  systemTimers,
} from "./runlog.ts";
import type { Backlog } from "./scout/scout.ts";
import { applySourceLimits, type LimitedItems } from "./source-limits.ts";
import type { TaskRunResult } from "./workflow.ts";

/** How often the supervisor looks at the clock for the end time and a due log publication. */
export const HOUSEKEEPING_INTERVAL_MS = 15_000;

/** The run log is committed and pushed this often during a run, and once more at its end. */
export const PUBLISH_INTERVAL_MS = 30 * 60_000;

/**
 * This many items failing in a row means something around the crew is down, such as the model
 * or GitHub. From then on the supervisor waits before each next item, so an outage costs a few
 * items and not the whole backlog.
 */
export const FAILURE_STREAK = 3;

const ERROR_CHARS = 2000;

/** 2 ** 1023 is the largest power of two that is a finite number. */
const MAX_DOUBLINGS = 1023;

/**
 * The sleep before the rescan that follows the `emptyScans`th scan in a row with nothing to start:
 * `baseMs` after the first, twice as long after each further one, and no longer than `maxMs`. It
 * is never shorter than `baseMs`, so a maximum below the base leaves the sleep flat.
 */
export function idleDelayMs(baseMs: number, maxMs: number, emptyScans: number): number {
  const doublings = Math.min(Math.max(0, emptyScans - 1), MAX_DOUBLINGS);
  return Math.min(Math.max(baseMs, maxMs), baseMs * 2 ** doublings);
}

/** Waits `ms`, or until the signal fires when that comes first; tests pass a fake. */
export type StoppableSleep = (ms: number, signal: AbortSignal) => Promise<void>;

/** A `StoppableSleep` on the wall clock. */
export const wallSleepUnless: StoppableSleep = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/** The part of the Scout the supervisor uses; tests pass a fake. */
export interface BacklogSource {
  backlog(): Promise<Backlog>;
}

/**
 * Runs the workflow of one item, or resumes it from its checkpoint (`runTask`). Once `drain`
 * fires the step in flight finishes, its checkpoint is saved and the run returns `interrupted`.
 */
export type RunItem = (item: BacklogItem, drain: AbortSignal) => Promise<TaskRunResult>;

/**
 * What the crew is doing right now, kept from the events it logs: the item in flight and its
 * step. Every heartbeat carries it.
 */
export class Activity {
  #item: string | undefined;
  #step: string | undefined;

  /** Takes note of one run log event. */
  observe(event: RunEvent, fields: RunLogFields): void {
    if (event === "item.started") {
      this.#item = fields.item;
      this.#step = undefined;
    } else if (event === "item.finished") {
      this.#item = undefined;
      this.#step = undefined;
    } else if (event === "step.started" && typeof fields.detail?.step === "string") {
      this.#step = fields.detail.step;
    }
  }

  /** `{ item, step }`, as far as each is known. */
  detail(): JsonObject {
    return {
      ...(this.#item === undefined ? {} : { item: this.#item }),
      ...(this.#step === undefined ? {} : { step: this.#step }),
    };
  }
}

/** A run log that keeps an `Activity` up to date with everything written to it. */
export class ActivityRunLog extends RunLog {
  readonly activity = new Activity();

  override append(event: RunEvent, fields: RunLogFields = {}): RunLogEntry {
    this.activity.observe(event, fields);
    return super.append(event, fields);
  }
}

export interface SupervisorOptions {
  /** The log of the run this process works on. */
  readonly log: RunLog;
  readonly ledger: Ledger;
  readonly checkpoints: CheckpointStore;
  readonly scout: BacklogSource;
  readonly runItem: RunItem;
  /** When the run stops taking work. */
  readonly endAt: Date;
  /** True when this process takes up a run an earlier one left: logged as `run.resumed`. */
  readonly resumed: boolean;
  /**
   * Sleep before a rescan after the first scan with nothing to start, in the last start minutes,
   * and before the next item after failures in a row.
   */
  readonly idleSleepMs: number;
  /**
   * The most the sleep before a rescan grows to (`limits.idleSleepMaxSeconds`): it doubles after
   * each further scan in a row with nothing to start. One below `idleSleepMs` leaves the sleep
   * flat. @default 30 minutes
   */
  readonly idleSleepMaxMs?: number;
  /**
   * Tirion runs the whole shift may take (`limits.shiftTirionRuns`), counted in the run log. Once
   * they are used up no new item starts and the run closes with its report. @default 200
   */
  readonly shiftTirionRuns?: number;
  /**
   * Minutes before the end time from which no new item starts (`limits.lastStartMinutes`): the
   * supervisor logs `run.winding_down` once and idles to the end. 0 turns the window off.
   */
  readonly lastStartMinutes: number;
  /**
   * The most items of a source the shift may take (`sourceLimits`), by the name of the source and
   * counted in the run log. A source at its limit is left out of every scan from then on, with one
   * `source.limit_reached` in the log. @default no source has a limit
   */
  readonly sourceLimits?: SourceLimits;
  /** Fires when the process is asked to stop (SIGTERM). */
  readonly stop?: AbortSignal;
  /**
   * True while the pause file is there (`.nightshift/PAUSE`): the item in flight finishes, and no
   * other starts until the file is gone. @default never
   */
  readonly paused?: PauseCheck;
  /**
   * Reads the quarantine list (`.nightshift/quarantine.json`): the items the crew must not take.
   * It is read once, as the run starts and before anything is logged, and a list that throws ends
   * the run there, with no item taken. @default no item is quarantined
   */
  readonly quarantine?: () => readonly QuarantineEntry[];
  /** Extra detail for each heartbeat (`Activity.detail`). */
  readonly heartbeatDetail?: () => JsonObject;
  /**
   * Runs once the start of the run is logged and before any work, such as the Reporter's reading
   * of the quality at the start of the shift. A failure is ignored.
   */
  readonly started?: () => Promise<void>;
  /** Commits and pushes the run log. Without it the log stays local. */
  readonly publish?: () => Promise<void>;
  /** @default 30 minutes */
  readonly publishIntervalMs?: number;
  /** The Reporter: writes the morning report when the run ends, and returns where it is. */
  readonly report?: () => Promise<string | undefined>;
  /**
   * Posts a message when the run starts, when an item is given up for a human and when the run
   * ends. Without it nothing is posted, and one that fails changes nothing for the run.
   */
  readonly notifier?: RunNotifier;
  /**
   * Comments on the GitHub issue of an item that was given up for a human, once its pull request
   * is closed (`commentOnGivenUpIssue`). Without it no comment is written, and one that fails
   * changes nothing for the item or the run.
   */
  readonly issueComment?: GivenUpCommenter;
  /**
   * Deletes the remote branch of an item that was merged or given up for a human, the last thing
   * done for it (`deleteItemBranch`). Without it the branch stays, and one that fails changes
   * nothing for the item or the run.
   */
  readonly deleteBranch?: BranchRemover;
  /**
   * Keeps the lesson of a check that failed and then passed on the same commit
   * (`CrewMemory.remember`). Without it a flaky check is logged and no lesson is kept, and one
   * that fails is logged and changes nothing for the item or the run.
   */
  readonly remember?: (lesson: Lesson) => Promise<unknown>;
  /** The clock. @default the wall clock */
  readonly now?: () => Date;
  readonly sleep?: StoppableSleep;
  /** @default the system timers */
  readonly timers?: IntervalTimers;
}

export interface SupervisorResult {
  /**
   * `finished`: the end time came and the run is over. `stopped`: the process was asked to stop;
   * the run is taken up again by the next start.
   */
  readonly status: "finished" | "stopped";
  /** Items that reached the ledger in this process. */
  readonly items: number;
}

/** How an item ended, as far as the loop reads it. */
type Ended = Pick<LedgerEntry, "outcome" | "reason" | "reviseRounds" | "lastError" | "pr">;

/** The morning report of a run that ended: where it is, or why there is none. */
interface Reported {
  readonly path: string | undefined;
  readonly error: string | undefined;
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, ERROR_CHARS);
}

/**
 * The items of a scan the crew takes, in the order it takes them: the order of the backlog, the
 * most urgent first, without the items in the ledger.
 */
export function pendingItems(
  backlog: Pick<Backlog, "items">,
  ledger: Pick<Ledger, "has">,
): BacklogItem[] {
  return backlog.items.filter((item) => !ledger.has(item.id));
}

/** The items the crew takes of the ones given: the ones the quarantine list does not hold. */
export function withoutQuarantined(
  items: readonly BacklogItem[],
  quarantined: Pick<ReadonlyMap<string, string>, "has">,
): BacklogItem[] {
  return items.filter((item) => !quarantined.has(item.id));
}

/**
 * True within the last `lastStartMinutes` before the end time, from the very minute they begin:
 * an item started then would be drained before it is done. Never true for 0 minutes, which turns
 * the window off, nor for a run without an end time.
 */
export function isWindingDown(
  now: Date,
  endAt: Date | undefined,
  lastStartMinutes: number,
): boolean {
  if (endAt === undefined || lastStartMinutes <= 0) return false;
  return now.getTime() >= endAt.getTime() - lastStartMinutes * 60_000;
}

/**
 * The long-running process of a night: resumes what an earlier process left in flight, then
 * takes the next backlog item that is not in the ledger and runs its workflow, until the end
 * time. An item on the quarantine list is never taken. It keeps no state of its own. The run log, the ledger and the checkpoints are on disk, so
 * a process killed at any moment is replaced by one that carries on.
 */
export class Supervisor {
  readonly #options: SupervisorOptions;
  readonly #now: () => Date;
  readonly #sleep: StoppableSleep;
  readonly #timers: IntervalTimers;
  readonly #paused: PauseCheck;
  /** Fires at the end time and on a request to stop: no new work, the step in flight finishes. */
  readonly #drain = new AbortController();
  #items = 0;
  #failures = 0;
  /** The scans in a row that found nothing to start. In memory only: a restart begins at 0. */
  #emptyScans = 0;
  /** When the sleep before a rescan ends, during that sleep. */
  #nextScanAt: string | undefined;
  #publishedAt = 0;
  #publishing: Promise<void> | undefined;
  /** The reason of each quarantined item, by its id: the list as it was when the run started. */
  #quarantined: ReadonlyMap<string, string> = new Map();

  constructor(options: SupervisorOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    this.#sleep = options.sleep ?? wallSleepUnless;
    this.#timers = options.timers ?? systemTimers;
    this.#paused = options.paused ?? (() => false);
  }

  async run(): Promise<SupervisorResult> {
    const { log, resumed, endAt } = this.#options;
    // First of all: a list that cannot be read stops the run before it takes anything.
    this.#quarantined = quarantineReasons(this.#options.quarantine?.() ?? []);
    log.append(resumed ? "run.resumed" : "run.started", {
      role: "supervisor",
      detail: { endAt: endAt.toISOString() },
    });
    this.#publishedAt = this.#now().getTime();
    const unwatch = this.#watch();
    try {
      // A process that takes a run up again does not announce it a second time.
      if (!resumed) await this.#notify((notifier) => notifier.started(endAt.toISOString()));
      await this.#started();
      await this.#resumeInFlight();
      await this.#work();
    } finally {
      unwatch();
    }
    if (this.#stopRequested()) return { status: "stopped", items: this.#items };
    await this.#close();
    return { status: "finished", items: this.#items };
  }

  #stopRequested(): boolean {
    return this.#options.stop?.aborted === true;
  }

  async #started(): Promise<void> {
    try {
      await this.#options.started?.();
    } catch {
      // Not what the night depends on: the work goes on without it.
    }
  }

  /** One message of the run. The night does not depend on it: a post that throws is ignored. */
  async #notify(post: (notifier: RunNotifier) => Promise<void>): Promise<void> {
    const { notifier } = this.#options;
    if (!notifier) return;
    try {
      await post(notifier);
    } catch {
      // The notifier logs what it could not post; the work goes on either way.
    }
  }

  /** The heartbeat, the stop request and the housekeeping timer, until the returned call. */
  #watch(): () => void {
    const { log, stop } = this.#options;
    const drain = () => this.#drain.abort();
    if (stop?.aborted) drain();
    stop?.addEventListener("abort", drain, { once: true });
    const stopHeartbeat = startHeartbeat(log, {
      timers: this.#timers,
      detail: () => this.#heartbeatDetail(),
    });
    const housekeeping = this.#timers.setInterval(() => this.#tick(), HOUSEKEEPING_INTERVAL_MS);
    return () => {
      stop?.removeEventListener("abort", drain);
      stopHeartbeat();
      this.#timers.clearInterval(housekeeping);
    };
  }

  /** The caller's detail and, during the sleep before a rescan, when that sleep ends. */
  #heartbeatDetail(): JsonObject {
    return {
      ...this.#options.heartbeatDetail?.(),
      ...(this.#nextScanAt === undefined ? {} : { nextScanAt: this.#nextScanAt }),
    };
  }

  #tick(): void {
    this.#open();
    const due = this.#publishedAt + (this.#options.publishIntervalMs ?? PUBLISH_INTERVAL_MS);
    if (this.#now().getTime() >= due) void this.#publish();
  }

  /** True while work may start. At the end time the item in flight is drained. */
  #open(): boolean {
    if (this.#now().getTime() >= this.#options.endAt.getTime()) this.#drain.abort();
    return !this.#drain.signal.aborted;
  }

  /**
   * The items an earlier process left in flight go first: each continues from its checkpoint. One
   * that was quarantined since is left as it is, checkpoint and all, until it is off the list.
   */
  async #resumeInFlight(): Promise<void> {
    for (const id of this.#options.checkpoints.items()) {
      if (!this.#open()) return;
      const item = this.#quarantined.has(id) ? undefined : this.#inFlight(id);
      if (item) await this.#resume(item);
    }
  }

  /** An item in flight goes on once no pause file holds the crew, if work may still start then. */
  async #resume(item: BacklogItem): Promise<void> {
    await this.#hold();
    if (this.#open()) await this.#runOne(item);
  }

  /**
   * Waits while the pause file is there, between `run.paused` and `run.unpaused` in the log, and
   * no longer than work may start. The heartbeat is on its own timer and goes on all the while.
   * True when the crew was held.
   */
  #hold(): Promise<boolean> {
    return holdWhilePaused({
      paused: this.#paused,
      open: () => this.#open(),
      sleep: (ms) => this.#sleep(ms, this.#drain.signal),
      log: (pauseEvent) => void this.#options.log.append(pauseEvent, { role: "supervisor" }),
    });
  }

  /**
   * The item of a checkpoint, read from the workflow input saved with it. A checkpoint of an
   * item in the ledger, or one that cannot be read, is deleted: an unfinished item is then found
   * by the next scan and starts again from the top, which every step allows.
   */
  #inFlight(id: string): BacklogItem | undefined {
    const { checkpoints, ledger } = this.#options;
    try {
      const input = ledger.has(id) ? undefined : checkpoints.load(id)?.input;
      if (isBacklogItem(input) && input.id === id) return itemFromJson(input);
    } catch {
      // Not a checkpoint any more: deleted below.
    }
    checkpoints.remove(id);
    return undefined;
  }

  async #work(): Promise<void> {
    while (this.#open()) {
      // Straight to the end of the run: the Reporter writes the morning report from there.
      if (this.#budgetSpent()) return;
      if (this.#windingDown()) {
        await this.#idle();
        continue;
      }
      const next = await this.#next();
      if (!this.#open()) return;
      if (!next) await this.#idleUntilRescan();
      // After a hold the backlog may be another one: it is scanned again before an item starts.
      else if (!(await this.#hold())) await this.#runOne(next);
    }
  }

  /**
   * True once the Tirion runs in the run log have used up the budget of the shift. Asked before a
   * new item is taken, never during one, and logged as `budget.exhausted` once per run: a process
   * that finds the event in the log does not write it again.
   */
  #budgetSpent(): boolean {
    const { log, shiftTirionRuns = DEFAULT_LIMITS.shiftTirionRuns } = this.#options;
    const budget = shiftBudget(log.entries(), shiftTirionRuns);
    if (budget.spent && !budget.logged) {
      log.append("budget.exhausted", {
        role: "supervisor",
        detail: { runs: budget.runs, limit: budget.limit },
      });
    }
    return budget.spent;
  }

  /**
   * True in the last minutes before the end time, when no new item is taken. Asked where the next
   * item would be taken, never during one, and logged as `run.winding_down` once per run: a
   * process that finds the event in the log does not write it again.
   */
  #windingDown(): boolean {
    const { log, endAt, lastStartMinutes } = this.#options;
    if (!isWindingDown(this.#now(), endAt, lastStartMinutes)) return false;
    if (!log.entries().some((entry) => entry.event === "run.winding_down")) {
      log.append("run.winding_down", { role: "supervisor", detail: { lastStartMinutes } });
    }
    return true;
  }

  /** How long a sleep of `waitMs` that starts at `now` lasts: not past the end time. */
  #sleepMs(waitMs: number, now: number): number {
    return Math.max(0, Math.min(waitMs, this.#options.endAt.getTime() - now));
  }

  /** Sleeps in the last start minutes, or before the next item, and not past the end time. */
  #idle(): Promise<void> {
    const ms = this.#sleepMs(this.#options.idleSleepMs, this.#now().getTime());
    return this.#sleep(ms, this.#drain.signal);
  }

  /**
   * Sleeps before the rescan of an empty backlog, longer after each empty scan in a row
   * (`idleDelayMs`), and not past the end time. The heartbeats of the sleep say when it ends.
   */
  async #idleUntilRescan(): Promise<void> {
    const { idleSleepMs, idleSleepMaxMs = DEFAULT_LIMITS.idleSleepMaxSeconds * 1000 } =
      this.#options;
    const now = this.#now().getTime();
    const ms = this.#sleepMs(idleDelayMs(idleSleepMs, idleSleepMaxMs, this.#emptyScans), now);
    this.#nextScanAt = new Date(now + ms).toISOString();
    await this.#sleep(ms, this.#drain.signal);
    this.#nextScanAt = undefined;
  }

  async #scan(): Promise<Backlog> {
    try {
      return await this.#options.scout.backlog();
    } catch (error) {
      return { items: [], failures: [{ source: "scout", error: errorText(error) }] };
    }
  }

  /**
   * What the limits of the sources leave of the items given, read from the run log: the items of
   * a source that has had its share of the shift are left out. Nothing is kept in memory, so a
   * restart finds the same count.
   */
  #withinSourceLimits(items: readonly BacklogItem[]): LimitedItems {
    const { log, sourceLimits = {} } = this.#options;
    return applySourceLimits(items, sourceLimits, log.entries(), log.runId);
  }

  /**
   * Refreshes the backlog and returns its most urgent item that is neither in the ledger nor
   * quarantined nor of a source at its limit. The quarantined items the scan left out are named in
   * its line of the log, each with its reason: the morning report lists them as skipped. A source
   * the scan found at its limit gets its `source.limit_reached`, once per run.
   */
  async #next(): Promise<BacklogItem | undefined> {
    const { ledger, log } = this.#options;
    const backlog = await this.#scan();
    const unfinished = pendingItems(backlog, ledger);
    const skipped = quarantinedAmong(unfinished, this.#quarantined);
    const limited = this.#withinSourceLimits(withoutQuarantined(unfinished, this.#quarantined));
    const pending = limited.open;
    this.#emptyScans = pending.length === 0 ? this.#emptyScans + 1 : 0;
    const failures = backlog.failures.map(({ source, error }) => ({ source, error }));
    log.append("backlog.scanned", {
      role: "scout",
      detail: {
        items: backlog.items.length,
        pending: pending.length,
        ...(skipped.length === 0 ? {} : { skipped: skipped.map((entry) => ({ ...entry })) }),
        ...(failures.length === 0 ? {} : { failures }),
      },
    });
    for (const reached of limited.reached) {
      log.append("source.limit_reached", { role: "supervisor", detail: { ...reached } });
    }
    return pending[0];
  }

  async #runOne(item: BacklogItem): Promise<void> {
    const ended = await this.#ended(item);
    // However the run ended, also drained: what its checks showed so far is in the log.
    await this.#recordFlaky(item);
    // Drained: the checkpoint stays, and the item goes on at the next start.
    if (!ended) return;
    this.#items += 1;
    this.#failures = ended.outcome === "failed" ? this.#failures + 1 : 0;
    if (ended.outcome === "needs-human") await this.#givenUp(item, ended);
    await this.#deleteBranch(item, ended);
    if (this.#failures >= FAILURE_STREAK && this.#open()) await this.#idle();
  }

  /** How the workflow run of an item ended; undefined for a run that was drained. */
  async #ended(item: BacklogItem): Promise<Ended | undefined> {
    try {
      const result = await this.#options.runItem(item, this.#drain.signal);
      if (result.status === "interrupted") return undefined;
      return result.entry ?? { outcome: "failed" };
    } catch (error) {
      return this.#crashed(item, error);
    }
  }

  /**
   * Records the flaky checks of an item: every local check and GitHub check that, in the verify
   * and gate results of the item in the run log, failed and then passed on the same commit. Each
   * gets its lesson and then one `check.flaky`, and a check the log holds one of is left alone,
   * so neither a second pass nor a restart records it twice. The crew only observes: no check is
   * run again for it, and no verdict changes.
   */
  async #recordFlaky(item: BacklogItem): Promise<void> {
    const { log } = this.#options;
    for (const flaky of unrecordedFlaky(log.entries(), item.id)) {
      await this.#keepFlakyLesson(item, flaky);
      log.append("check.flaky", { item: item.id, role: "supervisor", detail: { ...flaky } });
    }
  }

  /** The lesson of a flaky check. The item does not depend on it: a store that throws is logged. */
  async #keepFlakyLesson(item: BacklogItem, flaky: FlakyCheck): Promise<void> {
    try {
      await this.#options.remember?.(flakyLesson(flaky, item));
    } catch (error) {
      const failure = `The lesson of the flaky ${flaky.source} check ${flaky.check} was not kept: ${errorText(error)}`;
      this.#options.log.append("notify.failed", {
        item: item.id,
        role: "supervisor",
        detail: { kind: "flaky-lesson", error: failure },
      });
    }
  }

  /**
   * Has the remote branch of an item deleted once the item is merged or given up for a human,
   * after the ledger entry, the run log and the comments: both outcomes come through here. The
   * branch of a failed item stays. Like a message, the delete is ignored when it throws.
   */
  async #deleteBranch(item: BacklogItem, ended: Ended): Promise<void> {
    if (ended.outcome === "failed") return;
    try {
      await this.#options.deleteBranch?.(item);
    } catch {
      // The remover logs what it could not delete; the work goes on either way.
    }
  }

  /**
   * Tells of an item the ledger holds as left for a human: on the webhook, and then on its GitHub
   * issue. The workflow closed its pull request before the ledger entry was written.
   */
  async #givenUp(item: BacklogItem, ended: Ended): Promise<void> {
    const { reason } = ended;
    await this.#notify((notifier) => notifier.givenUp({ id: item.id, title: item.title, reason }));
    await this.#commentOnIssue(item, ended);
  }

  /** The comment on the item's issue. Like a message, it is ignored when it throws. */
  async #commentOnIssue(item: BacklogItem, ended: Ended): Promise<void> {
    try {
      await this.#options.issueComment?.(item, ended);
    } catch {
      // The commenter logs what it could not write; the work goes on either way.
    }
  }

  /**
   * A workflow run that threw instead of ending. The item is recorded as failed, so the loop
   * moves on to the next one and does not meet the same error forever.
   */
  #crashed(item: BacklogItem, error: unknown): Ended {
    const { ledger, checkpoints, log } = this.#options;
    const entry = ledger.record({
      item: item.id,
      outcome: "failed",
      source: item.source,
      title: item.title,
      reason: "The workflow run threw an error",
      lastError: errorText(error),
    });
    checkpoints.remove(item.id);
    log.append("item.finished", {
      item: item.id,
      role: "supervisor",
      detail: { outcome: entry.outcome, error: errorText(error) },
    });
    return entry;
  }

  /** One publication at a time; a failed one is logged and tried again at the next interval. */
  #publish(): Promise<void> {
    this.#publishing ??= this.#publishOnce().finally(() => {
      this.#publishing = undefined;
    });
    return this.#publishing;
  }

  async #publishOnce(): Promise<void> {
    const { publish, log } = this.#options;
    this.#publishedAt = this.#now().getTime();
    if (!publish) return;
    try {
      await publish();
    } catch (error) {
      log.append("log.publish.failed", {
        role: "supervisor",
        detail: { error: errorText(error) },
      });
    }
  }

  /** The end of the run: the Reporter, the last message, `run.finished`, and the whole log pushed. */
  async #close(): Promise<void> {
    const report = await this.#report();
    await this.#notify((notifier) => notifier.finished(report.path));
    this.#options.log.append("run.finished", {
      role: "supervisor",
      detail: {
        items: this.#items,
        ...(report.error === undefined ? {} : { reportError: report.error }),
      },
    });
    // A publication under way has an older log: this one follows it.
    await this.#publishing;
    await this.#publish();
  }

  async #report(): Promise<Reported> {
    try {
      return { path: await this.#options.report?.(), error: undefined };
    } catch (error) {
      return { path: undefined, error: errorText(error) };
    }
  }
}

/** The part of `process` the signal handling uses; tests pass a fake. */
export interface SignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
}

export const STOP_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT"];

export interface StopOnSignals {
  /** Fires at the first signal: the supervisor finishes the current step's checkpoint and exits. */
  readonly signal: AbortSignal;
  /** Removes the handlers. */
  dispose(): void;
}

/**
 * Turns SIGTERM and SIGINT into a request to stop. A second signal calls `force`: the process
 * exits at once, which the checkpoints make as safe as a kill.
 */
export function stopOnSignals(source: SignalSource, force: () => void): StopOnSignals {
  const controller = new AbortController();
  const handler = () => {
    if (controller.signal.aborted) force();
    else controller.abort();
  };
  for (const signal of STOP_SIGNALS) source.on(signal, handler);
  return {
    signal: controller.signal,
    dispose: () => {
      for (const signal of STOP_SIGNALS) source.off(signal, handler);
    },
  };
}

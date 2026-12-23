import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import type { GitHubClient } from "./github.ts";
import type { BacklogItem } from "./item.ts";
import type { Ledger } from "./ledger.ts";
import type { PublishFile } from "./publish.ts";
import {
  collectFacts,
  isReading,
  type Narrative,
  QUALITY_EVENT,
  type Quality,
  type QualityMoment,
  qualityDetail,
  type ReportFacts,
  renderReport,
  renderReportJson,
} from "./report.ts";
import type { Narrator } from "./roles/reporter.ts";
import { type RunLogEntry, readRunLog } from "./runlog.ts";
import type { RunState } from "./runstate.ts";
import type { SonarClient } from "./sonar.ts";
import type { StepLog } from "./steps.ts";
import type { BacklogSource } from "./supervisor.ts";
import { readItemUsage } from "./tirion-usage.ts";

/** The directory of the morning reports, committed to the crew's repository. */
export const REPORTS_DIR = "reports";

/**
 * The label of a report posted as a GitHub issue. Not `night-shift`: the Scout takes issues with
 * that label for work.
 */
export const REPORT_LABEL = "night-shift-report";

/** GitHub takes an issue text of 65536 characters at most. */
const ISSUE_CHARS = 60_000;

/** The part of the SonarQube client the Reporter uses; tests pass a fake. */
export type QualityApi = Pick<SonarClient, "issues" | "measures">;

/** The part of the GitHub client the Reporter posts with; tests pass a fake. */
export type IssueApi = Pick<GitHubClient, "issues" | "createIssue" | "updateIssue">;

/** Writes the morning report of a run and returns the path of the file. */
export type WriteReport = (run: RunState) => Promise<string>;

export interface ReporterOptions {
  /** Directory of the reports, `reports` in production. */
  readonly dir: string;
  /** Directory of the run logs, `runs` in production. */
  readonly runsDir: string;
  /** Root of Tirion's evidence, `.nightshift/tirion` in production: the result files of each item. */
  readonly tirionDir: string;
  readonly ledger: Ledger;
  /** Scans the backlog for what still waits. */
  readonly scout: BacklogSource;
  readonly sonar: QualityApi;
  /** The Reporter agent. Without it, or when it fails, the report is its facts alone. */
  readonly narrator?: Narrator;
  /** Commits and pushes the report. Without it the file stays local. */
  readonly publish?: PublishFile;
  /** Posts the report as a GitHub issue: set when `REPORT_ISSUE=1`. */
  readonly github?: IssueApi;
  /** Writes the Reporter's run log events. Without it nothing is logged. */
  readonly log?: StepLog;
  /** The clock. @default the wall clock */
  readonly now?: () => Date;
}

/** The value, or undefined when it could not be read: a report is written with what there is. */
async function attempt<T>(reading: () => Promise<T>): Promise<T | undefined> {
  try {
    return await reading();
  } catch {
    return undefined;
  }
}

/**
 * The open issues and the coverage of the project's main branch, each as far as SonarQube
 * answered; undefined when it gave neither.
 */
export async function measureQuality(sonar: QualityApi): Promise<Quality | undefined> {
  const [issues, measures] = await Promise.all([
    attempt(async () => (await sonar.issues({}, 1)).total),
    attempt(() => sonar.measures(["coverage"])),
  ]);
  const coverage = Number(measures?.coverage ?? Number.NaN);
  if (issues === undefined && Number.isNaN(coverage)) return undefined;
  return {
    ...(issues === undefined ? {} : { issues }),
    ...(Number.isNaN(coverage) ? {} : { coverage }),
  };
}

/** The title of a run's report as an issue: one issue for each run, found again by it. */
export function reportIssueTitle(facts: ReportFacts): string {
  return `Night shift report ${facts.date} (${facts.runId})`;
}

/**
 * The Reporter: gathers the facts of a run from the ledger, the run log, the backlog and
 * SonarQube, has the Reporter agent word the night, and writes `reports/<date>.md` and, beside
 * it, the same facts for programs as `reports/<date>.json`. The Markdown report is committed and
 * pushed and, when asked for, posted as a GitHub issue.
 *
 * Writing it twice is safe: the files are replaced, an unchanged file makes no commit, and the
 * issue of the run is updated, not opened again.
 */
export class Reporter {
  readonly #options: ReporterOptions;
  readonly #now: () => Date;

  constructor(options: ReporterOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
  }

  #entries(run: RunState): RunLogEntry[] {
    return readRunLog(join(this.#options.runsDir, `${run.runId}.jsonl`));
  }

  /** Reads the quality now and logs it. */
  async #measure(at: QualityMoment): Promise<Quality | undefined> {
    const quality = await measureQuality(this.#options.sonar);
    if (quality) {
      this.#options.log?.(QUALITY_EVENT, { role: "reporter", detail: qualityDetail(quality, at) });
    }
    return quality;
  }

  /**
   * Logs the quality at the start of the shift, once for each run: a restarted process finds the
   * reading in the log. It never throws; a start without a reading reports the trend as unknown.
   */
  async baseline(run: RunState): Promise<void> {
    await attempt(async () => {
      if (!this.#entries(run).some((entry) => isReading(entry, "start"))) {
        await this.#measure("start");
      }
    });
  }

  /** The backlog items that are not in the ledger; none when the scan failed. */
  async #pending(): Promise<readonly BacklogItem[]> {
    const backlog = await attempt(() => this.#options.scout.backlog());
    return (backlog?.items ?? []).filter((item) => !this.#options.ledger.has(item.id));
  }

  async #facts(run: RunState): Promise<ReportFacts> {
    const [pending, quality] = await Promise.all([this.#pending(), this.#measure("end")]);
    return collectFacts({
      run,
      entries: this.#entries(run),
      ledger: this.#options.ledger.entries(),
      pending,
      ...(quality ? { quality } : {}),
      usageOf: (item) => readItemUsage(this.#options.tirionDir, item),
      now: this.#now(),
    });
  }

  async #narrative(facts: ReportFacts): Promise<Partial<Narrative>> {
    const { narrator } = this.#options;
    return (narrator ? await attempt(() => narrator(facts)) : undefined) ?? {};
  }

  /** Opens the issue of the run, or replaces the text of the one that is open. */
  async #post(github: IssueApi, facts: ReportFacts, report: string): Promise<void> {
    const title = reportIssueTitle(facts);
    const body = report.slice(0, ISSUE_CHARS);
    const posted = (await github.issues(REPORT_LABEL)).find((issue) => issue.title === title);
    if (posted) await github.updateIssue(posted.number, body);
    else await github.createIssue({ title, body, labels: [REPORT_LABEL] });
  }

  /**
   * Writes the report of the run, as Markdown and as JSON from the same facts, and returns the
   * path of the Markdown. The files are written first: a commit, a push or an issue that fails
   * afterwards throws, and the report is on disk all the same.
   */
  async write(run: RunState): Promise<string> {
    const { dir, publish, github, log } = this.#options;
    const facts = await this.#facts(run);
    const narrative = await this.#narrative(facts);
    const report = renderReport(facts, narrative);
    const path = join(dir, `${facts.date}.md`);
    writeFileAtomic(path, report);
    writeFileAtomic(join(dir, `${facts.date}.json`), renderReportJson(facts));
    log?.("report.written", {
      role: "reporter",
      detail: {
        date: facts.date,
        merged: facts.merged.length,
        failed: facts.failed.length,
        needsHuman: facts.needsHuman.length,
        narrated: Boolean(narrative.summary || narrative.next),
      },
    });
    await publish?.(path, `Add the night shift report of ${facts.date}`);
    if (github) await this.#post(github, facts, report);
    return path;
  }
}

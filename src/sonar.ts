import type { SonarConfig, SonarRegion } from "./config.ts";
import {
  asRecord,
  asRecords,
  asString,
  type Fetch,
  HttpError,
  JsonApi,
  type Query,
  type Sleep,
} from "./http.ts";

/** SonarQube Cloud's API host of each region. */
export const SONAR_BASE_URLS: Record<SonarRegion, string> = {
  eu: "https://sonarcloud.io",
  us: "https://sonarqube.us",
};

/** What is looked at: a pull request, a branch, or the main branch when neither is named. */
export interface SonarScope {
  readonly pullRequest?: number;
  readonly branch?: string;
}

export interface GateCondition {
  readonly metric: string;
  /** `OK` or `ERROR`. */
  readonly status: string;
  /** `LT` or `GT`: the value fails when it is on that side of the threshold. */
  readonly comparator: string;
  readonly threshold: string;
  readonly actual: string;
}

export interface QualityGate {
  /** `OK`, `ERROR`, or `NONE` when nothing was analysed yet. */
  readonly status: string;
  readonly conditions: readonly GateCondition[];
}

/** The last analysis of a pull request. */
export interface PullRequestAnalysis {
  readonly pullRequest: number;
  /** The quality gate status of that analysis: `OK`, `ERROR` or `NONE`. */
  readonly status: string;
  /** The commit that was analysed. */
  readonly sha?: string;
  readonly analysisDate?: string;
}

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  /** Path in the repository. */
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

export interface SonarHotspot {
  readonly key: string;
  readonly rule: string;
  /** `HIGH`, `MEDIUM` or `LOW`. */
  readonly probability: string;
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

/** Some of the matches, and how many there are in all. */
export interface SonarPage<T> {
  readonly items: readonly T[];
  readonly total: number;
}

export interface SonarClientOptions {
  readonly sonar: SonarConfig;
  /** `SONARQUBE_TOKEN`. */
  readonly token: string;
  /** @default the host of the configured region */
  readonly baseUrl?: string;
  readonly fetch?: Fetch;
  readonly sleep?: Sleep;
}

/** The read of a project's quality gate. */
export const QUALITY_GATE_PATH = "/api/qualitygates/project_status";

/** The headers of every request to the SonarQube REST API, with the credential. */
export function sonarHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: "application/json" };
}

export const SONAR_PAGE_SIZE = 100;
export const DEFAULT_SONAR_LIMIT = 100;

function scopeQuery(scope: SonarScope): Query {
  return {
    ...(scope.pullRequest === undefined ? {} : { pullRequest: scope.pullRequest }),
    ...(scope.branch === undefined ? {} : { branch: scope.branch }),
  };
}

function lineOf(value: unknown): { line?: number } {
  return typeof value === "number" ? { line: value } : {};
}

/** The SonarQube REST API of one project: its quality gate, issues and security hotspots. */
export class SonarClient {
  readonly #api: JsonApi;
  readonly #project: string;

  constructor(options: SonarClientOptions) {
    this.#project = options.sonar.projectKey;
    this.#api = new JsonApi({
      name: "SonarQube",
      baseUrl: options.baseUrl ?? SONAR_BASE_URLS[options.sonar.region],
      headers: sonarHeaders(options.token),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
  }

  /** The quality gate and its conditions. A scope that was never analysed reads as `NONE`. */
  async qualityGate(scope: SonarScope = {}): Promise<QualityGate> {
    let body: unknown;
    try {
      body = await this.#api.get(QUALITY_GATE_PATH, {
        projectKey: this.#project,
        ...scopeQuery(scope),
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        return { status: "NONE", conditions: [] };
      }
      throw error;
    }
    const status = asRecord(asRecord(body).projectStatus);
    return {
      status: asString(status.status) || "NONE",
      conditions: asRecords(status.conditions).map((condition) => ({
        metric: asString(condition.metricKey),
        status: asString(condition.status),
        comparator: asString(condition.comparator),
        threshold: asString(condition.errorThreshold),
        actual: asString(condition.actualValue),
      })),
    };
  }

  /** The last analysis of a pull request; undefined while SonarQube has not seen it. */
  async pullRequestAnalysis(pullRequest: number): Promise<PullRequestAnalysis | undefined> {
    const body = await this.#api.get("/api/project_pull_requests/list", {
      project: this.#project,
    });
    const found = asRecords(asRecord(body).pullRequests).find(
      (entry) => entry.key === String(pullRequest),
    );
    if (!found) return undefined;
    const sha = asString(asRecord(found.commit).sha);
    const analysisDate = asString(found.analysisDate);
    return {
      pullRequest,
      status: asString(asRecord(found.status).qualityGateStatus) || "NONE",
      ...(sha === "" ? {} : { sha }),
      ...(analysisDate === "" ? {} : { analysisDate }),
    };
  }

  /** The open issues of the scope, at most `limit` of them. */
  async issues(
    scope: SonarScope = {},
    limit = DEFAULT_SONAR_LIMIT,
  ): Promise<SonarPage<SonarIssue>> {
    const query = { componentKeys: this.#project, resolved: false, ...scopeQuery(scope) };
    const page = await this.#collect("/api/issues/search", query, "issues", limit);
    return {
      total: page.total,
      items: page.items.map((issue) => ({
        key: asString(issue.key),
        rule: asString(issue.rule),
        severity: asString(issue.severity),
        type: asString(issue.type),
        file: this.#file(issue.component),
        ...lineOf(issue.line),
        message: asString(issue.message),
      })),
    };
  }

  /** The security hotspots of the scope that wait for a review, at most `limit` of them. */
  async hotspots(
    scope: SonarScope = {},
    limit = DEFAULT_SONAR_LIMIT,
  ): Promise<SonarPage<SonarHotspot>> {
    const query = { projectKey: this.#project, status: "TO_REVIEW", ...scopeQuery(scope) };
    const page = await this.#collect("/api/hotspots/search", query, "hotspots", limit);
    return {
      total: page.total,
      items: page.items.map((hotspot) => ({
        key: asString(hotspot.key),
        rule: asString(hotspot.ruleKey),
        probability: asString(hotspot.vulnerabilityProbability),
        file: this.#file(hotspot.component),
        ...lineOf(hotspot.line),
        message: asString(hotspot.message),
      })),
    };
  }

  /**
   * The project's value of each metric named, such as `coverage`, by metric key. A metric
   * SonarQube has no value for is left out.
   */
  async measures(
    metrics: readonly string[],
    scope: SonarScope = {},
  ): Promise<Record<string, string>> {
    const body = await this.#api.get("/api/measures/component", {
      component: this.#project,
      metricKeys: metrics.join(","),
      ...scopeQuery(scope),
    });
    const measures = asRecords(asRecord(asRecord(body).component).measures);
    const valued = measures.filter((measure) => typeof measure.value === "string");
    return Object.fromEntries(
      valued.map((measure) => [asString(measure.metric), asString(measure.value)]),
    );
  }

  /** A component key is the project key, a colon and the file's path. */
  #file(component: unknown): string {
    const key = asString(component);
    const prefix = `${this.#project}:`;
    return key.startsWith(prefix) ? key.slice(prefix.length) : key;
  }

  /** Reads pages of a search until `limit` rows are in or there are no more. */
  async #collect(
    path: string,
    query: Query,
    field: string,
    limit: number,
  ): Promise<SonarPage<Record<string, unknown>>> {
    const items: Record<string, unknown>[] = [];
    let total = 0;
    for (let page = 1; items.length < limit; page += 1) {
      const body = asRecord(await this.#api.get(path, { ...query, p: page, ps: SONAR_PAGE_SIZE }));
      const rows = asRecords(body[field]);
      items.push(...rows);
      const reported = asRecord(body.paging).total;
      total = Math.max(typeof reported === "number" ? reported : 0, items.length);
      if (rows.length < SONAR_PAGE_SIZE || items.length >= total) break;
    }
    return { items: items.slice(0, limit), total };
  }
}

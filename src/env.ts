/**
 * The one module that reads the environment of the process. Every variable the crew takes from it
 * is in `SPECS`, and the rest of `src/` gets its values from here: `test/env-single-source.test.ts`
 * fails when another module names the environment of the process itself.
 */

/** Environment variables by name, as the process holds them; tests pass a plain object. */
export type EnvSource = Readonly<Record<string, string | undefined>>;

/** The environment variable each secret comes from; the same list as `.env.example`. */
export const SECRET_ENV = {
  anthropicApiKey: "ANTHROPIC_API_KEY",
  githubToken: "GITHUB_TOKEN",
  sonarqubeToken: "SONARQUBE_TOKEN",
} as const;

/**
 * The variable of the webhook a run posts its notifications to. It is optional, so it is not in
 * `SECRET_ENV`, and it is a secret all the same: the URL is never logged.
 */
export const NOTIFY_WEBHOOK_ENV = "NOTIFY_WEBHOOK_URL";

/** The variable that names the configuration file when `--config` does not. It is not a secret. */
export const CONFIG_ENV = "NIGHTSHIFT_CONFIG";

/** Omega's own default Anthropic model string in 1.9.0 (`OMEGA_DEFAULT_BUILDER_MODEL`). */
export const DEFAULT_OMEGA_MODEL = "anthropic:claude-sonnet-5-5";

/** What the crew takes from the environment, validated. */
export interface Env {
  /** The model credential of the Omega agents and of Tirion, from `ANTHROPIC_API_KEY`. */
  readonly anthropicApiKey: string;
  /** From `GITHUB_TOKEN`. */
  readonly githubToken: string;
  /** From `SONARQUBE_TOKEN`. */
  readonly sonarqubeToken: string;
  /** Model for the Omega agents, from `OMEGA_MODEL`. @default DEFAULT_OMEGA_MODEL */
  readonly model: string;
  /** Whether the morning report is also posted as a GitHub issue, from `REPORT_ISSUE=1`. */
  readonly reportIssue: boolean;
  /** The webhook URL, or undefined when the variable is unset or blank: no notification is sent. */
  readonly notifyWebhookUrl: string | undefined;
  /** The configuration file `NIGHTSHIFT_CONFIG` names, or undefined when it is unset or blank. */
  readonly configPath: string | undefined;
  /** The directories programs are looked up in, from `PATH`; empty when it is unset. */
  readonly path: string;
}

export type EnvKey = keyof Env;

/** One variable that cannot be used, by its name; `reason` never holds its value. */
export interface EnvProblem {
  readonly name: string;
  readonly reason: string;
}

function problemLine({ name, reason }: EnvProblem): string {
  return `- environment variable ${name} ${reason}`;
}

/** An environment that cannot be used; `problems` lists every variable wrong in it. */
export class EnvError extends Error {
  readonly problems: readonly EnvProblem[];

  constructor(problems: readonly EnvProblem[]) {
    super(`Invalid configuration:\n${problems.map(problemLine).join("\n")}`);
    this.name = "EnvError";
    this.problems = problems;
  }
}

/** What a parser answers for a variable that cannot be used. */
class Rejected {
  readonly reason: string;

  constructor(reason: string) {
    this.reason = reason;
  }
}

/** Reads one variable; `raw` is empty when it is unset. */
type Parser<T> = (raw: string) => T | Rejected;

interface Spec<T> {
  readonly name: string;
  readonly parse: Parser<T>;
}

/** A variable the crew cannot do without: unset and empty are both missing. */
const required: Parser<string> = (raw) => (raw === "" ? new Rejected("is not set") : raw);

/** Every variable the crew reads, with what an unset or empty one means. */
const SPECS: { readonly [K in EnvKey]: Spec<Env[K]> } = {
  anthropicApiKey: { name: SECRET_ENV.anthropicApiKey, parse: required },
  githubToken: { name: SECRET_ENV.githubToken, parse: required },
  sonarqubeToken: { name: SECRET_ENV.sonarqubeToken, parse: required },
  model: { name: "OMEGA_MODEL", parse: (raw) => raw || DEFAULT_OMEGA_MODEL },
  reportIssue: { name: "REPORT_ISSUE", parse: (raw) => raw === "1" },
  notifyWebhookUrl: { name: NOTIFY_WEBHOOK_ENV, parse: (raw) => raw.trim() || undefined },
  configPath: { name: CONFIG_ENV, parse: (raw) => raw.trim() || undefined },
  path: { name: "PATH", parse: (raw) => raw },
};

const ENV_KEYS = Object.keys(SPECS) as EnvKey[];

/** What an environment holds of the variables asked for. */
export interface EnvReport {
  /** The variables that can be used; one with a problem is left out. */
  readonly values: Partial<Env>;
  /** One entry per variable that cannot be used, in the order they were asked for. */
  readonly problems: readonly EnvProblem[];
}

function inspect(source: EnvSource, keys: readonly EnvKey[]): EnvReport {
  const values: Partial<Record<EnvKey, unknown>> = {};
  const problems: EnvProblem[] = [];
  for (const key of keys) {
    const { name, parse } = SPECS[key];
    const parsed = parse(source[name] ?? "");
    if (parsed instanceof Rejected) problems.push({ name, reason: parsed.reason });
    else values[key] = parsed;
  }
  return { values: values as Partial<Env>, problems };
}

/**
 * Reads every variable without throwing, for a command that carries on with a credential missing:
 * `doctor` reports each one on a line of its own.
 */
export function inspectEnv(source: EnvSource): EnvReport {
  return inspect(source, ENV_KEYS);
}

/**
 * Reads only the variables of `keys`, for a command that needs no more. Throws one `EnvError`
 * listing every one of them that is missing or malformed.
 */
export function pickEnv<K extends EnvKey>(source: EnvSource, keys: readonly K[]): Pick<Env, K> {
  const { values, problems } = inspect(source, keys);
  if (problems.length > 0) throw new EnvError(problems);
  return values as Pick<Env, K>;
}

/**
 * Reads and validates every variable the crew takes from the environment. Throws one `EnvError`
 * listing every missing or malformed variable, by name and never by value.
 */
export function loadEnv(source: EnvSource = process.env): Env {
  return pickEnv(source, ENV_KEYS);
}

/**
 * The whole environment of this process, for what must be handed all of it: the context of the
 * command line, and through it the model provider, which reads the key of its own provider.
 */
export function processEnv(): EnvSource {
  return process.env;
}

import { ConfigError, checkConfig, EXIT_CONFIG, SECRET_ENV } from "./config.ts";
import { type EnvSource, NOTIFY_WEBHOOK_ENV } from "./env.ts";
import { isRecord } from "./jsonl.ts";

export const CONFIG_OK = 0;
/** The exit code of an invalid configuration: `EXIT_CONFIG`, 78. */
export const CONFIG_INVALID = EXIT_CONFIG;

/** Where a setting got its value: the configuration file, or the default of a setting left out. */
export type SettingSource = "file" | "default";

/** Whether a variable of the environment is set; all the report says of one. */
export type CredentialState = "present" | "missing";

/** One setting after the defaults were applied. */
export interface Setting {
  readonly value: unknown;
  readonly source: SettingSource;
}

/** What `config` prints; with `--json`, these keys in this order. */
export interface ConfigReport {
  readonly valid: boolean;
  /** Everything wrong with the configuration; empty when it is valid. */
  readonly problems: readonly string[];
  /** Every setting by its dotted key, sorted; empty when the configuration is invalid. */
  readonly values: Readonly<Record<string, Setting>>;
  /** Every credential by the name of its variable. The value of one is never read into here. */
  readonly credentials: Readonly<Record<string, CredentialState>>;
}

/**
 * The variables reported as credentials: the three secrets, then the webhook of the notifications,
 * which is optional and a secret all the same.
 */
export const CREDENTIAL_NAMES: readonly string[] = [
  ...Object.values(SECRET_ENV),
  NOTIFY_WEBHOOK_ENV,
];

/** Present when the variable is set to more than blank space. */
function stateOf(value: string | undefined): CredentialState {
  return (value ?? "").trim() === "" ? "missing" : "present";
}

function credentialsOf(env: EnvSource): Record<string, CredentialState> {
  return Object.fromEntries(CREDENTIAL_NAMES.map((name) => [name, stateOf(env[name])]));
}

/** A value of the configuration that is no section, and the keys that lead to it. */
interface Leaf {
  readonly path: readonly string[];
  readonly value: unknown;
}

/** The values under a section. A list is one value, and so is a section without a key. */
function leavesOf(value: unknown, path: readonly string[] = []): Leaf[] {
  if (!isRecord(value) || Object.keys(value).length === 0) return [{ path, value }];
  return Object.entries(value).flatMap(([key, inner]) => leavesOf(inner, [...path, key]));
}

/** True when the file has the key the path leads to, whatever value it gives it. */
function inFile(raw: unknown, path: readonly string[]): boolean {
  let node = raw;
  for (const key of path) node = isRecord(node) ? node[key] : undefined;
  return node !== undefined;
}

/** The settings by their dotted keys, in alphabetical order. */
function settingsOf(raw: unknown, config: object): Record<string, Setting> {
  const settings = leavesOf(config).map(({ path, value }): [string, Setting] => [
    path.join("."),
    { value, source: inFile(raw, path) ? "file" : "default" },
  ]);
  return Object.fromEntries(settings.sort(([a], [b]) => a.localeCompare(b, "en")));
}

/** The report of a configuration that cannot be used: its problems, and no setting. */
export function invalidReport(problems: readonly string[], env: EnvSource): ConfigReport {
  return { valid: false, problems, values: {}, credentials: credentialsOf(env) };
}

/**
 * The report of a configuration file, from its parsed JSON and the environment. The rules and the
 * defaults are those of `checkConfig`. A setting is from the file when the file has its key, also
 * with the value of the default.
 */
export function configReport(raw: unknown, env: EnvSource): ConfigReport {
  const { problems, config } = checkConfig(raw);
  if (config === undefined) return invalidReport(problems, env);
  return {
    valid: true,
    problems,
    values: settingsOf(raw, config),
    credentials: credentialsOf(env),
  };
}

/** One setting as `key = value (source)`; a value that is not text is printed as JSON. */
function settingLine(key: string, { value, source }: Setting): string {
  return `${key} = ${typeof value === "string" ? value : JSON.stringify(value)} (${source})`;
}

/** The lines of standard output: one per setting, then one per credential. The problems are not here. */
export function formatConfig(report: ConfigReport): string[] {
  return [
    ...Object.entries(report.values).map(([key, setting]) => settingLine(key, setting)),
    ...Object.entries(report.credentials).map(([name, state]) => `${name}: ${state}`),
  ];
}

/** The report as the one line `nightshift config --json` prints: a JSON object. */
export function formatConfigJson(report: ConfigReport): string {
  return JSON.stringify(report);
}

export interface ConfigCommandOptions {
  /** Reads the configuration file as parsed JSON; throws a `ConfigError` when it cannot. */
  readonly read: () => unknown;
  /** The environment; only whether a credential is set is taken from it. */
  readonly env: EnvSource;
  /** Prints one JSON object in place of the lines. @default false */
  readonly json?: boolean;
  /** Prints one line to standard output. */
  readonly out: (line: string) => void;
  /** Prints one line to standard error. */
  readonly err: (line: string) => void;
}

/** The report of the file `read` gives; a file that is missing or is not JSON is its problem. */
function reportOf({ read, env }: ConfigCommandOptions): ConfigReport {
  let raw: unknown;
  try {
    raw = read();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return invalidReport(error.problems, env);
  }
  return configReport(raw, env);
}

/**
 * `config`: prints the configuration in effect, changing nothing, and returns the exit code. A
 * valid one is every setting and every credential on standard output, and `CONFIG_OK`. An invalid
 * one is every problem on standard error, the credentials alone on standard output, and
 * `CONFIG_INVALID`. With `json`, one JSON object on standard output is all there is in both cases.
 */
export function runConfigCommand(options: ConfigCommandOptions): number {
  const report = reportOf(options);
  if (options.json) {
    options.out(formatConfigJson(report));
  } else {
    for (const problem of report.problems) options.err(problem);
    for (const line of formatConfig(report)) options.out(line);
  }
  return report.valid ? CONFIG_OK : CONFIG_INVALID;
}

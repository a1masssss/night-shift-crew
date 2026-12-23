import { ConfigError } from "./config.ts";
import { EnvError } from "./env.ts";

/**
 * Every exit code of `nightshift`, and the only place their numbers are written. `CONFIG` and
 * `LOCK_HELD` are the `EX_CONFIG` and `EX_TEMPFAIL` of `sysexits.h`: the systemd unit does not
 * start the supervisor again after the first, and does after the second.
 */
export const EXIT_CODES = Object.freeze({
  /** The command did what it was asked. */
  OK: 0,
  /** The command ran and failed. */
  FAILURE: 1,
  /** An unknown command, or arguments that are missing or wrong: the usage is printed. */
  USAGE: 2,
  /** The configuration is missing or invalid, or a credential is. A restart cannot fix that. */
  CONFIG: 78,
  /** Another supervisor holds the lock of the checkout, or the lock file cannot be read. */
  LOCK_HELD: 75,
  /** A second SIGINT or SIGTERM ended the process at once, before the step in flight finished. */
  INTERRUPTED: 130,
} as const);

/** One of the exit codes of `nightshift`. */
export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

/**
 * The exit code of a command that threw: `CONFIG` for a configuration or an environment that
 * cannot be used, `FAILURE` for anything else. Every command's error is mapped here and nowhere
 * else.
 */
export function exitCodeFor(error: unknown): ExitCode {
  if (error instanceof ConfigError || error instanceof EnvError) return EXIT_CODES.CONFIG;
  return EXIT_CODES.FAILURE;
}

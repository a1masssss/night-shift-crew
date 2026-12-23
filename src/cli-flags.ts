/** The flag of `status`, `history` and `memory list` that prints JSON in place of the text. */
export const JSON_FLAG = "--json";

/**
 * The flag of `start`, `memory prune` and `cleanup-branches` that prints what the command would
 * do, changing nothing.
 */
export const DRY_RUN_FLAG = "--dry-run";

/** The flag of every command that names the configuration file: `--config <path>`. */
export const CONFIG_FLAG = "--config";

/** A command line without its `--config <path>`. */
export interface ConfigFlagSplit {
  /** The arguments that are left, in their order. */
  readonly args: readonly string[];
  /** The path the flag named, as it was given; undefined without the flag. */
  readonly path: string | undefined;
}

/**
 * Takes `--config <path>` out of the arguments, wherever it stands, so that every command has the
 * flag without parsing it. Undefined when the flag is given twice or has no path after it: the end
 * of the line, a blank argument or another flag.
 */
export function splitConfigFlag(argv: readonly string[]): ConfigFlagSplit | undefined {
  const at = argv.indexOf(CONFIG_FLAG);
  if (at === -1) return { args: argv, path: undefined };
  const path = argv[at + 1] ?? "";
  const args = [...argv.slice(0, at), ...argv.slice(at + 2)];
  if (path.trim() === "" || path.startsWith("-") || args.includes(CONFIG_FLAG)) return undefined;
  return { args, path };
}

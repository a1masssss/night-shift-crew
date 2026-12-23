/** A flag of the table, as far as the usage reads it. */
export interface UsageFlag {
  /** The flag as it is typed, such as `--port`. */
  readonly name: string;
  /** What stands for the value after the flag, such as `<n>`. @default none: the flag takes no value */
  readonly value?: string;
  /** What the flag does, in one line. */
  readonly description: string;
  /** What holds without the flag. @default none: the usage states no default */
  readonly default?: string;
}

/** A command of the table, as far as the usage reads it. */
export interface UsageCommand {
  /** What the command does, in one line. */
  readonly summary: string;
  /** Every form of the command line, each from the name of the command on. */
  readonly synopsis: readonly string[];
  /** The flags of the command itself, in the order the usage lists them. */
  readonly options: readonly UsageFlag[];
  /** One command line that works, from the name of the command on. */
  readonly example: string;
}

/** The command table of the CLI, as far as the usage reads it. */
export interface UsageTable {
  /** What a command line starts with, before the name of the command. */
  readonly invocation: string;
  /** Every command by its name, in the order the usage lists them. */
  readonly commands: ReadonlyMap<string, UsageCommand>;
  /** The flags every command takes. */
  readonly globalOptions: readonly UsageFlag[];
  /** The words that ask for the usage in place of a command. */
  readonly help: readonly string[];
}

/** The furthest a command may be from a word that is not one and still be suggested for it. */
export const SUGGESTION_DISTANCE = 2;

/** Two columns under a heading: the labels padded to the longest, then what each one is. */
function rows(pairs: readonly (readonly [label: string, text: string])[]): string[] {
  const width = Math.max(0, ...pairs.map(([label]) => label.length));
  return pairs.map(([label, text]) => `  ${label.padEnd(width)}  ${text}`);
}

/** A flag as it is typed: its name, and what stands for its value when it takes one. */
function flagLabel(flag: UsageFlag): string {
  return flag.value === undefined ? flag.name : `${flag.name} ${flag.value}`;
}

function flagText(flag: UsageFlag): string {
  return flag.default === undefined
    ? flag.description
    : `${flag.description} (default: ${flag.default})`;
}

/** One line per flag, the flags of a command and the ones every command takes alike. */
function flagLines(flags: readonly UsageFlag[]): string[] {
  return rows(flags.map((flag) => [flagLabel(flag), flagText(flag)]));
}

/** The forms of a command line, the first after `Usage:` and the others under it. */
function synopsisLines(invocation: string, forms: readonly string[]): string[] {
  return forms.map((form, at) => `${at === 0 ? "Usage:" : "      "} ${invocation} ${form}`);
}

/** Where the usage of one command is: named with the first help word that is not a flag. */
function pointer(table: UsageTable): string[] {
  const word = table.help.find((help) => !help.startsWith("-"));
  if (word === undefined) return [];
  const asked = `${table.invocation} ${word} <command>`;
  return ["", `Run "${asked}" for the flags and an example of a command.`];
}

/**
 * The usage of the program: every command of the table with its summary, and the flags every
 * command takes with their defaults. Every word of it comes from the table.
 */
export function programUsage(table: UsageTable): string {
  const globals = table.globalOptions.map((flag) => ` [${flagLabel(flag)}]`).join("");
  return [
    `Usage: ${table.invocation} <command>${globals}`,
    "",
    "Commands:",
    ...rows([...table.commands].map(([name, command]) => [name, command.summary])),
    "",
    "Options:",
    ...flagLines(table.globalOptions),
    ...pointer(table),
  ].join("\n");
}

/**
 * The usage of one command: its synopsis, its summary, its flags and the ones every command takes,
 * each with its default when it has one, and its example. Undefined for a name the table does not
 * have.
 */
export function commandUsage(name: string, table: UsageTable): string | undefined {
  const command = table.commands.get(name);
  if (!command) return undefined;
  return [
    ...synopsisLines(table.invocation, command.synopsis),
    "",
    command.summary,
    "",
    "Options:",
    ...flagLines([...command.options, ...table.globalOptions]),
    "",
    "Example:",
    `  ${table.invocation} ${command.example}`,
  ].join("\n");
}

/** The fewest letters to add, to drop or to change to make one word of the other. */
export function editDistance(from: string, to: string): number {
  // The distances of the letters of `from` read so far to each start of `to`, the empty one left out.
  const target = [...to];
  let row = target.map((_, at) => at + 1);
  [...from].forEach((letter, read) => {
    let diagonal = read;
    let left = read + 1;
    row = row.map((above, at) => {
      left = Math.min(diagonal + (letter === target[at] ? 0 : 1), above + 1, left + 1);
      diagonal = above;
      return left;
    });
  });
  return row.at(-1) ?? from.length;
}

/**
 * The command a word that is not one was most likely meant to be: the one at the smallest edit
 * distance, the first of the table among equals. Undefined when none is within
 * `SUGGESTION_DISTANCE`.
 */
export function closestCommand(name: string, table: UsageTable): string | undefined {
  let closest: string | undefined;
  let least = SUGGESTION_DISTANCE + 1;
  for (const candidate of table.commands.keys()) {
    const distance = editDistance(name, candidate);
    if (distance < least) {
      closest = candidate;
      least = distance;
    }
  }
  return closest;
}

/**
 * The answer to a word that is not a command: the word, the command it was most likely meant to be
 * when one is close, then the usage of the program.
 */
export function unknownCommand(name: string, table: UsageTable): string {
  const closest = closestCommand(name, table);
  return [
    `unknown command: ${name}`,
    ...(closest === undefined ? [] : [`Did you mean "${closest}"?`]),
    programUsage(table),
  ].join("\n");
}

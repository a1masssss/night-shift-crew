/** A command of the table, as far as a completion script reads it. */
export interface CompletedCommand {
  /** The flags that may follow its name. @default none */
  readonly flags?: readonly string[];
}

/** The command table of the CLI, as far as a completion script reads it. */
export interface CompletionTable {
  /** The name the CLI is typed as: the command the shell completes for. */
  readonly program: string;
  /** Every command by its name, in the order the scripts list them. */
  readonly commands: ReadonlyMap<string, CompletedCommand>;
  /** The flags every command takes. */
  readonly globalFlags: readonly string[];
  /** The words that ask for the usage in place of a command. */
  readonly help: readonly string[];
}

/** How one shell names the line being completed and takes the words to offer. */
interface Dialect {
  /** The index of the first word after the program's name. */
  readonly first: number;
  /** The index of the word being completed, as the shell names it. */
  readonly current: string;
  /** The word of the line at an index. */
  readonly word: (index: string) => string;
  /** Offers the words of `$candidates`, and the files when none of them fits. */
  readonly offer: string;
  /** Makes a function the completion of a program. */
  readonly register: (fn: string, program: string) => string;
}

const SHELLS = {
  bash: {
    first: 1,
    current: "COMP_CWORD",
    word: (index) => `\${COMP_WORDS[${index}]}`,
    offer: 'COMPREPLY=($(compgen -W "$candidates" -- "$current"))',
    register: (fn, program) => `complete -F ${fn} -o default ${program}`,
  },
  zsh: {
    first: 2,
    current: "CURRENT",
    word: (index) => `\${words[${index}]}`,
    offer: `compadd -- \${=candidates} || _files`,
    register: (fn, program) => `compdef ${fn} ${program}`,
  },
} satisfies Record<string, Dialect>;

/** A shell a completion script can be written for. */
export type Shell = keyof typeof SHELLS;

/** Every shell a script can be written for, in the order the usage names them. */
export const SHELL_NAMES = Object.keys(SHELLS) as readonly Shell[];

export function isShell(name: string | undefined): name is Shell {
  return name !== undefined && Object.hasOwn(SHELLS, name);
}

function isFlag(word: string): boolean {
  return word.startsWith("-");
}

/** Words as one quoted list, the form both shells split on spaces. */
function quoted(words: readonly string[]): string {
  return `'${words.join(" ")}'`;
}

/** The name of the completion function: the program's, with only what a function name may hold. */
function functionName(program: string): string {
  return `_${program.replace(/\W/g, "_")}`;
}

/** What is offered before a command is named: the commands and the help words, then the flags. */
function opening(table: CompletionTable): string {
  const names = [...table.commands.keys(), ...table.help.filter((word) => !isFlag(word))];
  const flags = [...table.help.filter(isFlag), ...table.globalFlags];
  return `candidates=${quoted(names)} flags=${quoted(flags)}`;
}

/** One `case` arm per command: the flags offered once its name is on the line. */
function arms(table: CompletionTable): string[] {
  return [...table.commands].map(
    ([name, command]) =>
      `      ${name}) flags=${quoted([...(command.flags ?? []), ...table.globalFlags])} ;;`,
  );
}

/**
 * The lines of the completion function, the same walk of the line in every shell: the first word
 * that names a command decides the flags, and a flag is offered only to a word that starts as one.
 */
function body(dialect: Dialect, table: CompletionTable): string[] {
  return [
    `  local ${opening(table)} current="${dialect.word(dialect.current)}" i`,
    `  for ((i = ${dialect.first}; i < ${dialect.current}; i++)); do`,
    `    case "${dialect.word("$i")}" in`,
    ...arms(table),
    "      *) continue ;;",
    "    esac",
    "    candidates=''",
    "    break",
    "  done",
    "  [[ $current == -* ]] && candidates=$flags",
    `  ${dialect.offer}`,
  ];
}

/**
 * The completion script of a shell for the CLI of a command table, ending with a newline. It
 * completes the commands in the first position, then the flags of the command that was named and
 * the flags every command takes; any other word is left to the shell's completion of files.
 * Every command and flag in it comes from the table, and the same table gives the same text. The
 * script is one to source: its last line makes its function the completion of the program.
 */
export function completionScript(shell: Shell, table: CompletionTable): string {
  const dialect: Dialect = SHELLS[shell];
  const fn = functionName(table.program);
  const lines = [
    `# Completes ${table.program} in ${shell}. Written from its command table: source it.`,
    `${fn}() {`,
    ...body(dialect, table),
    "}",
    dialect.register(fn, table.program),
  ];
  return `${lines.join("\n")}\n`;
}

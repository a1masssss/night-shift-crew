import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMAND_TABLE, CONFIG_FLAG, DRY_RUN_FLAG, JSON_FLAG } from "../src/cli.ts";
import { type CompletionTable, completionScript, isShell, SHELL_NAMES } from "../src/completion.ts";
import { PORT_FLAG } from "../src/dashboard.ts";
import { OLDER_THAN_FLAG, TAG_FLAG } from "../src/memory-command.ts";
import { REASON_FLAG } from "../src/quarantine.ts";
import { OUT_FLAG } from "../src/timeline-command.ts";

/** A table no command or flag of the CLI is in: what a script says of it comes from it alone. */
const FAKE_TABLE: CompletionTable = {
  program: "zzz-tool",
  commands: new Map([
    ["zzz-fake", { flags: ["--zzz-flag", "--zzz-other"] }],
    ["zzz-bare", {}],
  ]),
  globalFlags: ["--zzz-global"],
  help: ["zzz-help", "--zzz-help"],
};

/** The words of a table, each once: its commands, their flags, the global flags and the help words. */
function wordsOf(table: CompletionTable): string[] {
  const flags = [...table.commands.values()].flatMap((command) => command.flags ?? []);
  return [...new Set([...table.commands.keys(), ...flags, ...table.globalFlags, ...table.help])];
}

/** The line of a script that states what follows a command; it fails the test when there is none. */
function armOf(script: string, command: string): string {
  const arm = script.split("\n").find((line) => line.trimStart().startsWith(`${command}) `));
  assert.ok(arm, `no line for ${command}`);
  return arm;
}

/** Whether a script has the word as one of its own, not as a part of a longer one. */
function hasWord(script: string, word: string): boolean {
  return script.split(/[\s'()]+/).includes(word);
}

test("the command table lists every command and flag the CLI parses", () => {
  const { commands, globalFlags } = COMMAND_TABLE;

  assert.ok(commands.size >= 13);
  for (const command of ["start", "doctor", "verify-log", "memory", "quarantine", "completion"]) {
    assert.ok(commands.has(command), command);
  }
  assert.deepEqual(commands.get("start")?.flags, [DRY_RUN_FLAG]);
  assert.deepEqual(commands.get("status")?.flags, [JSON_FLAG]);
  // The flags a command with operands parses itself are in the table too.
  assert.deepEqual(commands.get("dashboard")?.flags, [PORT_FLAG]);
  assert.deepEqual(commands.get("timeline")?.flags, [OUT_FLAG]);
  assert.deepEqual(
    [...(commands.get("memory")?.flags ?? [])].sort(),
    [DRY_RUN_FLAG, JSON_FLAG, OLDER_THAN_FLAG, TAG_FLAG].sort(),
  );
  assert.deepEqual(commands.get("quarantine")?.flags, [REASON_FLAG]);
  assert.deepEqual(globalFlags, [CONFIG_FLAG]);
});

test("the script of every shell has every command and flag of the command table", () => {
  assert.deepEqual(SHELL_NAMES, ["bash", "zsh"]);
  const words = wordsOf(COMMAND_TABLE);
  assert.ok(words.length > COMMAND_TABLE.commands.size);

  for (const shell of SHELL_NAMES) {
    const script = completionScript(shell, COMMAND_TABLE);
    for (const word of words) assert.ok(hasWord(script, word), `${shell}: ${word}`);
    // Each command has its own flags and the global ones on its line.
    for (const [name, command] of COMMAND_TABLE.commands) {
      const arm = armOf(script, name);
      for (const flag of [...(command.flags ?? []), ...COMMAND_TABLE.globalFlags]) {
        assert.ok(hasWord(arm, flag), `${shell}: ${name} ${flag}`);
      }
    }
  }
});

test("a script is written from the table it is given, and from nothing else", () => {
  for (const shell of SHELL_NAMES) {
    const script = completionScript(shell, FAKE_TABLE);

    for (const word of wordsOf(FAKE_TABLE)) assert.ok(hasWord(script, word), `${shell}: ${word}`);
    assert.equal(
      armOf(script, "zzz-fake").trim(),
      "zzz-fake) flags='--zzz-flag --zzz-other --zzz-global' ;;",
    );
    // A command without a flag of its own still takes the global ones.
    assert.equal(armOf(script, "zzz-bare").trim(), "zzz-bare) flags='--zzz-global' ;;");
    // Before a command: the commands and the help word, and the flags apart from them.
    assert.ok(
      script.includes("candidates='zzz-fake zzz-bare zzz-help' flags='--zzz-help --zzz-global'"),
    );
    for (const word of wordsOf(COMMAND_TABLE)) {
      assert.equal(hasWord(script, word), false, `${shell}: ${word}`);
    }
  }
});

test("the bash script registers its function with complete, the zsh script with compdef", () => {
  const bash = completionScript("bash", COMMAND_TABLE);
  const zsh = completionScript("zsh", COMMAND_TABLE);

  assert.equal(COMMAND_TABLE.program, "nightshift");
  assert.match(bash, /^# Completes nightshift in bash\. /);
  assert.match(bash, /^_nightshift\(\) \{$/m);
  assert.match(bash, /\ncomplete -F _nightshift -o default nightshift\n$/);
  assert.ok(bash.includes("COMP_WORDS[COMP_CWORD]"));
  assert.ok(bash.includes("COMPREPLY=("));
  assert.equal(bash.includes("compdef"), false);

  assert.match(zsh, /^# Completes nightshift in zsh\. /);
  assert.match(zsh, /^_nightshift\(\) \{$/m);
  assert.match(zsh, /\ncompdef _nightshift nightshift\n$/);
  assert.ok(zsh.includes("words[CURRENT]"));
  assert.ok(zsh.includes("compadd -- "));
  assert.equal(zsh.includes("COMP_WORDS"), false);

  // The name of the function holds only what a shell takes in one; the program keeps its own.
  assert.match(
    completionScript("bash", FAKE_TABLE),
    /\ncomplete -F _zzz_tool -o default zzz-tool\n$/,
  );
  assert.match(completionScript("zsh", FAKE_TABLE), /\ncompdef _zzz_tool zzz-tool\n$/);
});

test("the same table gives the same script, one that ends with one newline", () => {
  for (const shell of SHELL_NAMES) {
    const script = completionScript(shell, COMMAND_TABLE);

    assert.equal(completionScript(shell, COMMAND_TABLE), script);
    assert.ok(script.endsWith("\n"));
    assert.equal(script.endsWith("\n\n"), false);
    assert.equal(script.includes("\n\n"), false);
  }
  assert.notEqual(completionScript("bash", COMMAND_TABLE), completionScript("zsh", COMMAND_TABLE));
});

test("bash and zsh are the shells, and nothing else is", () => {
  assert.equal(isShell("bash"), true);
  assert.equal(isShell("zsh"), true);
  for (const name of ["fish", "", "Bash", "constructor", "toString", undefined]) {
    assert.equal(isShell(name), false, String(name));
  }
});

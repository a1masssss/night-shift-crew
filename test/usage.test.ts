import assert from "node:assert/strict";
import { test } from "node:test";
import {
  closestCommand,
  commandUsage,
  editDistance,
  programUsage,
  SUGGESTION_DISTANCE,
  type UsageTable,
  unknownCommand,
} from "../src/usage.ts";

/** A table no command or flag of the CLI is in: what a usage says of it comes from it alone. */
const FAKE_TABLE: UsageTable = {
  invocation: "zzz run --",
  commands: new Map([
    [
      "zzz-fake",
      {
        summary: "do the fake thing",
        synopsis: ["zzz-fake [--zzz-flag <n>]", "zzz-fake again [--zzz-plain]"],
        options: [
          { name: "--zzz-flag", value: "<n>", description: "how many", default: "3" },
          { name: "--zzz-plain", description: "plainly" },
        ],
        example: "zzz-fake --zzz-flag 4",
      },
    ],
    [
      "zzz-bare",
      { summary: "do nothing", synopsis: ["zzz-bare"], options: [], example: "zzz-bare" },
    ],
  ]),
  globalOptions: [
    { name: "--zzz-global", value: "<path>", description: "the file", default: "./zzz.json" },
  ],
  help: ["--zzz-help", "zzz-help"],
};

const FAKE_USAGE = [
  "Usage: zzz run -- <command> [--zzz-global <path>]",
  "",
  "Commands:",
  "  zzz-fake  do the fake thing",
  "  zzz-bare  do nothing",
  "",
  "Options:",
  "  --zzz-global <path>  the file (default: ./zzz.json)",
  "",
  'Run "zzz run -- zzz-help <command>" for the flags and an example of a command.',
].join("\n");

test("the usage of the program lists every command with its summary and the global flag with its default", () => {
  assert.equal(programUsage(FAKE_TABLE), FAKE_USAGE);
  // The same table gives the same text, and no word of it is the usage's own program.
  assert.equal(programUsage(FAKE_TABLE), programUsage(FAKE_TABLE));
  assert.equal(FAKE_USAGE.includes("nightshift"), false);
});

test("the usage of the program names the usage of a command only with a help word that is not a flag", () => {
  const flagsOnly = programUsage({ ...FAKE_TABLE, help: ["--zzz-help", "-z"] });
  const bare = programUsage({
    invocation: "zzz",
    commands: new Map(),
    globalOptions: [],
    help: [],
  });

  assert.equal(flagsOnly, FAKE_USAGE.split("\n").slice(0, -2).join("\n"));
  // A table without a command or a flag still has its headings, and nothing under them.
  assert.equal(bare, ["Usage: zzz <command>", "", "Commands:", "", "Options:"].join("\n"));
});

test("the usage of a command has its synopsis, its flags with their defaults and its one example", () => {
  assert.equal(
    commandUsage("zzz-fake", FAKE_TABLE),
    [
      "Usage: zzz run -- zzz-fake [--zzz-flag <n>]",
      "       zzz run -- zzz-fake again [--zzz-plain]",
      "",
      "do the fake thing",
      "",
      "Options:",
      // A flag with a default states it; one without states none.
      "  --zzz-flag <n>       how many (default: 3)",
      "  --zzz-plain          plainly",
      "  --zzz-global <path>  the file (default: ./zzz.json)",
      "",
      "Example:",
      "  zzz run -- zzz-fake --zzz-flag 4",
    ].join("\n"),
  );
});

test("a command without a flag of its own still lists the ones every command takes", () => {
  const text = commandUsage("zzz-bare", FAKE_TABLE);

  assert.equal(
    text,
    [
      "Usage: zzz run -- zzz-bare",
      "",
      "do nothing",
      "",
      "Options:",
      "  --zzz-global <path>  the file (default: ./zzz.json)",
      "",
      "Example:",
      "  zzz run -- zzz-bare",
    ].join("\n"),
  );
  assert.equal(text?.split("\n").filter((line) => line === "Example:").length, 1);
});

test("a name the table does not have has no usage", () => {
  assert.equal(commandUsage("zzz-none", FAKE_TABLE), undefined);
  assert.equal(commandUsage("", FAKE_TABLE), undefined);
  // A help word is not a command.
  assert.equal(commandUsage("zzz-help", FAKE_TABLE), undefined);
});

test("the edit distance counts the letters to add, to drop or to change", () => {
  assert.equal(editDistance("doctor", "doctor"), 0);
  assert.equal(editDistance("docter", "doctor"), 1);
  assert.equal(editDistance("doctr", "doctor"), 1);
  assert.equal(editDistance("doctorr", "doctor"), 1);
  assert.equal(editDistance("kitten", "sitting"), 3);
  assert.equal(editDistance("sitting", "kitten"), 3);
  // Two letters that changed places are two changes.
  assert.equal(editDistance("dcotor", "doctor"), 2);
  assert.equal(editDistance("", "abc"), 3);
  assert.equal(editDistance("abc", ""), 3);
  assert.equal(editDistance("", ""), 0);
});

test("the closest command is the one at the smallest distance, the first of the table among equals", () => {
  const reversed = { ...FAKE_TABLE, commands: new Map([...FAKE_TABLE.commands].reverse()) };

  assert.equal(closestCommand("zzz-fakes", FAKE_TABLE), "zzz-fake");
  assert.equal(closestCommand("zzz-bar", FAKE_TABLE), "zzz-bare");
  // The smaller distance wins over the order of the table.
  assert.equal(closestCommand("zzz-bare", FAKE_TABLE), "zzz-bare");
  // One letter from each: the order of the table decides.
  assert.equal(closestCommand("zzz-bake", FAKE_TABLE), "zzz-fake");
  assert.equal(closestCommand("zzz-bake", reversed), "zzz-bare");
});

test("no command is suggested for a word further than two letters from every one", () => {
  assert.equal(SUGGESTION_DISTANCE, 2);
  assert.equal(editDistance("zzz-fa", "zzz-fake"), 2);
  assert.equal(closestCommand("zzz-fa", FAKE_TABLE), "zzz-fake");
  assert.equal(editDistance("zzz-f", "zzz-fake"), 3);
  assert.equal(closestCommand("zzz-f", FAKE_TABLE), undefined);
  assert.equal(closestCommand("xyzzy", FAKE_TABLE), undefined);
  assert.equal(closestCommand("zzz-fake", { ...FAKE_TABLE, commands: new Map() }), undefined);
});

test("a word that is not a command is answered with the word, the closest command and the usage", () => {
  assert.equal(
    unknownCommand("zzz-fakes", FAKE_TABLE),
    `unknown command: zzz-fakes\nDid you mean "zzz-fake"?\n${FAKE_USAGE}`,
  );
  // Without a command close to it there is no line that suggests one.
  assert.equal(unknownCommand("xyzzy", FAKE_TABLE), `unknown command: xyzzy\n${FAKE_USAGE}`);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const TEMPLATE = ".github/ISSUE_TEMPLATE/night-shift-task.yml";

/** The text of a file, by its path from the repository root. */
function repoFile(path: string): string {
  return readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
}

/** The form's fields in order: each `- type:` entry of `body`, read without a YAML parser. */
function fields(): { type: string; id: string | undefined; required: boolean }[] {
  const [, ...blocks] = repoFile(TEMPLATE).split(/^ {2}- type: /m);
  return blocks.map((block) => ({
    type: block.slice(0, block.indexOf("\n")).trim(),
    id: /^ {4}id: (\S+)$/m.exec(block)?.[1],
    required: /^ {6}required: true$/m.test(block),
  }));
}

test("the template is a named form that applies the night-shift label", () => {
  const text = repoFile(TEMPLATE);

  assert.match(text, /^name: \S.*$/m);
  assert.match(text, /^description: \S.*$/m);
  assert.match(text, /^labels: \["night-shift"\]$/m);
  assert.match(text, /^body:$/m);
});

test("the template asks for the change, its acceptance criteria and what is out of scope", () => {
  assert.deepEqual(
    fields().map(({ type, id }) => [type, id]),
    [
      ["textarea", "what-to-change"],
      ["textarea", "acceptance-criteria"],
      ["textarea", "out-of-scope"],
    ],
  );
});

test("only the out-of-scope notes may be left empty", () => {
  assert.deepEqual(
    fields().map(({ required }) => required),
    [true, true, false],
  );
});

test("the README points at the template and the label it applies", () => {
  const sentence = repoFile("README.md")
    .split("\n")
    .find((line) => line.includes(TEMPLATE));

  assert.match(sentence ?? "", /`night-shift` label/);
});

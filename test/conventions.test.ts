import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ConventionMemory,
  conventionLesson,
  conventionsPrompt,
  MAX_CONVENTION_CHARS,
  normaliseConvention,
  parseConventions,
  recordConventions,
} from "../src/conventions.ts";
import type { Lesson } from "../src/memory.ts";

const CHANGE = {
  title: "Handle the empty list",
  summary: "Returned early for an empty list and added a test beside the others.",
};
const NAMING = "Name a test file after the module it covers.";
const FAKES = "Tests replace the outside world with fakes.";
const SMALL = "Keep functions small and single-purpose.";

type Kept = Awaited<ReturnType<ConventionMemory["lessons"]>>[number];

/** A memory in a list: `seed` is what it held before, `stored` what was written to it since. */
function fakeMemory(seed: readonly Kept[] = [], fail: { read?: boolean; write?: boolean } = {}) {
  const stored: Lesson[] = [];
  const memory: ConventionMemory = {
    lessons: async () => {
      if (fail.read) throw new Error("the memory file is locked");
      const written = stored.map(({ tags, key }) => ({ tags: [...tags], metadata: { key } }));
      return [...seed, ...written];
    },
    remember: async (lesson) => {
      if (fail.write) throw new Error("the disk is full");
      stored.push(lesson);
      return true;
    },
  };
  return { memory, stored };
}

/** A model that gives `reply` to every prompt, or throws it, and keeps what it was asked. */
function fakeModel(reply: string | Error) {
  const prompts: string[] = [];
  const ask = async (prompt: string) => {
    prompts.push(prompt);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { ask, prompts };
}

/** Records the conventions of `CHANGE` from one reply; returns the contents that were stored. */
async function record(reply: string | Error, store = fakeMemory()) {
  const { ask, prompts } = fakeModel(reply);
  await recordConventions({ ask, memory: store.memory }, CHANGE);
  return { prompts, stored: store.stored, contents: store.stored.map((lesson) => lesson.content) };
}

function replyOf(...entries: unknown[]): string {
  return JSON.stringify(entries);
}

test("the prompt carries the title of the item and the summary of the change", () => {
  const prompt = conventionsPrompt(CHANGE);

  assert.match(prompt, /^Merged work item: Handle the empty list\n/);
  assert.ok(prompt.includes(`in the Coder's words:\n${CHANGE.summary}\n`), prompt);
  assert.match(prompt, /a JSON array of zero to 2 strings and nothing else/);
  assert.match(prompt, /at most 160 characters/);
  assert.match(prompt, /Leave out file paths, issue numbers/);
});

test("two conventions of a merged item are stored, each tagged convention", async () => {
  const { prompts, stored } = await record(replyOf(NAMING, FAKES));

  assert.deepEqual(prompts, [conventionsPrompt(CHANGE)]);
  assert.deepEqual(stored, [
    {
      key: "convention:name a test file after the module it covers",
      content: `Repo convention: ${NAMING}`,
      tags: ["lesson", "convention"],
      importance: 0.5,
    },
    {
      key: "convention:tests replace the outside world with fakes",
      content: `Repo convention: ${FAKES}`,
      tags: ["lesson", "convention"],
      importance: 0.5,
    },
  ]);
});

test("of three conventions only the first two are stored", async () => {
  const { contents } = await record(replyOf(NAMING, FAKES, SMALL));

  assert.deepEqual(contents, [`Repo convention: ${NAMING}`, `Repo convention: ${FAKES}`]);
});

test("a convention the memory holds in another wording is not stored again", async () => {
  const kept = conventionLesson(NAMING);
  const store = fakeMemory([
    { tags: [...kept.tags], metadata: { key: kept.key } },
    // Neither a record without a key nor a lesson of another kind is a known convention.
    { tags: ["lesson", "convention"] },
    { tags: ["lesson", "fixed"], metadata: { key: conventionLesson(FAKES).key } },
  ]);

  const { contents } = await record(
    replyOf("  name a  TEST file after\nthe module it covers", FAKES, SMALL),
    store,
  );

  assert.deepEqual(contents, [`Repo convention: ${FAKES}`, `Repo convention: ${SMALL}`]);
});

test("a convention said twice in one reply is stored once", async () => {
  const { contents } = await record(replyOf(FAKES, FAKES.toUpperCase().replace(".", ""), SMALL));

  assert.deepEqual(contents, [`Repo convention: ${FAKES}`, `Repo convention: ${SMALL}`]);
});

test("a convention is stored once however often the item is recorded", async () => {
  const store = fakeMemory();

  await record(replyOf(FAKES), store);
  await record(replyOf(FAKES), store);

  assert.equal(store.stored.length, 1);
});

test("an empty array stores nothing", async () => {
  const { prompts, stored } = await record("[]");

  assert.equal(prompts.length, 1);
  assert.deepEqual(stored, []);
});

test("an entry that is empty or over 160 characters is dropped, not cut", async () => {
  const longest = `${"a".repeat(MAX_CONVENTION_CHARS - 1)}.`;
  const tooLong = "b".repeat(MAX_CONVENTION_CHARS + 1);

  const { contents } = await record(replyOf("", "  \n ", ".", tooLong, ` ${longest} `));

  assert.deepEqual(contents, [`Repo convention: ${longest}`]);
});

test("a model that throws stores nothing and the call resolves", async () => {
  const { prompts, stored } = await record(new Error("the model is down"));

  assert.equal(prompts.length, 1);
  assert.deepEqual(stored, []);
});

test("a reply that is not a JSON array of strings stores nothing", async () => {
  for (const reply of ["Here are two conventions.", '{"conventions":[]}', replyOf(FAKES, 7), ""]) {
    const { prompts, stored } = await record(reply);

    assert.equal(prompts.length, 1, reply);
    assert.deepEqual(stored, [], reply);
  }
});

test("a reply in a code fence is read as the array inside it", async () => {
  const fenced = await record(`\`\`\`json\n${replyOf(FAKES)}\n\`\`\`\n`);
  const bare = await record(`\`\`\`\n${replyOf(SMALL)}\n\`\`\``);

  assert.deepEqual(fenced.contents, [`Repo convention: ${FAKES}`]);
  assert.deepEqual(bare.contents, [`Repo convention: ${SMALL}`]);
  assert.throws(() => parseConventions("```json\nnot an array\n```"), SyntaxError);
  assert.throws(() => parseConventions("[1]"), /not a JSON array of strings/);
});

test("a memory that cannot be read stores nothing and the call resolves", async () => {
  const { prompts, stored } = await record(replyOf(FAKES), fakeMemory([], { read: true }));

  assert.equal(prompts.length, 1);
  assert.deepEqual(stored, []);
});

test("a memory that cannot be written to does not make the call throw", async () => {
  const { prompts, stored } = await record(replyOf(FAKES, SMALL), fakeMemory([], { write: true }));

  assert.equal(prompts.length, 1);
  assert.deepEqual(stored, []);
});

test("two wordings of a convention differ only in case, spacing or a last full stop", () => {
  assert.equal(normaliseConvention("  Use  Node's\ttest runner. "), "use node's test runner");
  assert.equal(normaliseConvention("use node's test runner"), "use node's test runner");
  // A full stop inside the text is part of it.
  assert.equal(normaliseConvention("Import from ./x.ts files"), "import from ./x.ts files");
});

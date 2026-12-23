import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { EXIT_CODES } from "../src/exit-codes.ts";
import { MEMORY_FILE } from "../src/memory.ts";
import {
  type LessonStore,
  MEMORY_USAGE,
  runMemoryCommand,
  UNDATED,
} from "../src/memory-command.ts";
import { type LessonSeed, memoryWith, tempDir } from "./helpers.ts";

/** The time every test prunes at. Thirty days before it is 2026-11-23T12:00:00.000Z. */
const NOW = "2026-12-23T12:00:00.000Z";

const OLD: LessonSeed = {
  at: "2026-10-01T08:00:00.000Z",
  content: "Coverage on new code must reach 80 percent.\nWhat was reported:\nnew_coverage is 61.5",
  tags: ["fixed", "gate"],
};
/** One millisecond older than thirty days. */
const JUST_OVER: LessonSeed = {
  at: "2026-11-23T11:59:59.999Z",
  content: "Run the formatter after a dependency bump.\r\nHow it was fixed:\r\nnpm run format",
  tags: ["fixed", "check"],
};
/** Exactly thirty days old. */
const BOUNDARY: LessonSeed = {
  at: "2026-11-23T12:00:00.000Z",
  content: "Name a test file after the module it covers.",
  tags: ["convention"],
};
const RECENT: LessonSeed = {
  at: "2026-12-20T09:30:00.000Z",
  content: "The scan check gave no verdict in time.",
  tags: ["unresolved", "gate"],
};

const OLD_LINE = "2026-10-01  Coverage on new code must reach 80 percent.";
const JUST_OVER_LINE = "2026-11-23  Run the formatter after a dependency bump.";

/** A memory in a fresh temporary directory, the seeds written out of order of their dates. */
async function store(t: TestContext, seeds: readonly LessonSeed[]) {
  const dir = join(tempDir(t), "memory");
  const memory = await memoryWith(t, dir, seeds);
  const ids = (await memory.lessons()).map((lesson) => lesson.id);
  /** What the store holds, as the lessons and as the bytes of its file. */
  const contents = async () => ({
    lessons: await memory.lessons(),
    file: readFileSync(join(dir, MEMORY_FILE), "utf8"),
  });
  return { memory, ids, contents };
}

/** Runs `memory` on a store at the fixed time and keeps what it printed. */
async function run(memory: LessonStore, args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = await runMemoryCommand({
    args,
    memory,
    now: () => new Date(NOW),
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
  });
  return { exitCode, out, err };
}

test("list prints one line per lesson, oldest first, with the first line of its text", async (t) => {
  const { memory, ids } = await store(t, [RECENT, OLD, BOUNDARY, JUST_OVER]);

  assert.deepEqual(await run(memory, ["list"]), {
    exitCode: EXIT_CODES.OK,
    out: [
      `${ids[0]}  2026-10-01  lesson,fixed,gate  Coverage on new code must reach 80 percent.`,
      `${ids[1]}  2026-11-23  lesson,fixed,check  Run the formatter after a dependency bump.`,
      `${ids[2]}  2026-11-23  lesson,convention  Name a test file after the module it covers.`,
      `${ids[3]}  2026-12-20  lesson,unresolved,gate  The scan check gave no verdict in time.`,
    ],
    err: [],
  });
  assert.equal(new Set(ids).size, 4);
});

test("list --tag keeps the lessons that carry exactly that tag", async (t) => {
  const { memory, ids } = await store(t, [OLD, JUST_OVER, BOUNDARY, RECENT]);

  const gate = await run(memory, ["list", "--tag", "gate"]);
  assert.equal(gate.exitCode, EXIT_CODES.OK);
  assert.deepEqual(
    gate.out.map((line) => line.split("  ")[0]),
    [ids[0], ids[3]],
  );
  // A part of a tag is not the tag, and a tag no lesson carries lists nothing.
  for (const tag of ["gat", "flaky-check"]) {
    assert.deepEqual(await run(memory, ["list", "--tag", tag]), {
      exitCode: EXIT_CODES.OK,
      out: [],
      err: [],
    });
  }
});

test("list --json prints one array with the id, the stored date, the tags and the first line", async (t) => {
  const { memory, ids } = await store(t, [OLD, RECENT]);

  const all = await run(memory, ["list", "--json"]);
  assert.equal(all.exitCode, EXIT_CODES.OK);
  assert.equal(all.out.length, 1);
  assert.deepEqual(JSON.parse(String(all.out[0])), [
    {
      id: ids[0],
      date: OLD.at,
      tags: ["lesson", "fixed", "gate"],
      firstLine: "Coverage on new code must reach 80 percent.",
    },
    {
      id: ids[1],
      date: RECENT.at,
      tags: ["lesson", "unresolved", "gate"],
      firstLine: "The scan check gave no verdict in time.",
    },
  ]);
  assert.deepEqual(all.err, []);

  const tagged = await run(memory, ["list", "--json", "--tag", "unresolved"]);
  assert.deepEqual(
    JSON.parse(String(tagged.out[0])).map((row: { id: string }) => row.id),
    [ids[1]],
  );
  assert.deepEqual((await run(memory, ["list", "--tag", "none", "--json"])).out, ["[]"]);
});

test("an empty store lists nothing as text and [] as JSON", async (t) => {
  const { memory } = await store(t, []);

  assert.deepEqual(await run(memory, ["list"]), { exitCode: EXIT_CODES.OK, out: [], err: [] });
  assert.deepEqual(await run(memory, ["list", "--json"]), {
    exitCode: EXIT_CODES.OK,
    out: ["[]"],
    err: [],
  });
});

test("prune removes the lessons older than the cutoff and keeps the one exactly on it", async (t) => {
  const { memory, ids } = await store(t, [OLD, JUST_OVER, BOUNDARY, RECENT]);

  assert.deepEqual(await run(memory, ["prune", "--older-than", "30"]), {
    exitCode: EXIT_CODES.OK,
    out: [
      `Removed  ${ids[0]}  ${OLD_LINE}`,
      `Removed  ${ids[1]}  ${JUST_OVER_LINE}`,
      "Removed 2 lessons older than 30 days.",
    ],
    err: [],
  });
  assert.deepEqual(
    (await memory.lessons()).map((lesson) => lesson.id),
    [ids[2], ids[3]],
  );
});

test("prune --dry-run names the same lessons and leaves the store as it was", async (t) => {
  const { memory, ids, contents } = await store(t, [OLD, JUST_OVER, BOUNDARY, RECENT]);
  const before = await contents();

  assert.deepEqual(await run(memory, ["prune", "--dry-run", "--older-than", "30"]), {
    exitCode: EXIT_CODES.OK,
    out: [
      `Would remove  ${ids[0]}  ${OLD_LINE}`,
      `Would remove  ${ids[1]}  ${JUST_OVER_LINE}`,
      "Dry run: would remove 2 lessons older than 30 days; nothing was removed.",
    ],
    err: [],
  });
  assert.deepEqual(await contents(), before);
});

test("prune with no lesson old enough removes nothing and counts zero", async (t) => {
  const { memory, contents } = await store(t, [OLD, RECENT]);
  const before = await contents();

  assert.deepEqual(await run(memory, ["prune", "--older-than", "365"]), {
    exitCode: EXIT_CODES.OK,
    out: ["Removed 0 lessons older than 365 days."],
    err: [],
  });
  assert.deepEqual(await contents(), before);
});

test("the count of a prune is in the singular for one lesson and one day", async (t) => {
  const { memory, ids } = await store(t, [OLD]);

  assert.deepEqual((await run(memory, ["prune", "--older-than", "1"])).out, [
    `Removed  ${ids[0]}  ${OLD_LINE}`,
    "Removed 1 lesson older than 1 day.",
  ]);
  assert.deepEqual(await memory.lessons(), []);
});

test("a lesson whose date cannot be read is listed as undated and never pruned", async (t) => {
  const { memory, ids } = await store(t, [OLD, JUST_OVER]);
  const undated: LessonStore = {
    lessons: async () =>
      (await memory.lessons()).map((lesson) =>
        lesson.id === ids[0] ? { ...lesson, createdAt: "last autumn" } : lesson,
      ),
    forget: (id) => memory.forget(id),
  };

  const listed = await run(undated, ["list"]);
  assert.match(String(listed.out[0]), new RegExp(`^${ids[0]} {2}${UNDATED} {2}lesson,fixed,gate `));
  assert.deepEqual((await run(undated, ["list", "--json"])).out.map(dateOfFirst), ["last autumn"]);
  assert.deepEqual((await run(undated, ["prune", "--older-than", "1"])).out, [
    `Removed  ${ids[1]}  ${JUST_OVER_LINE}`,
    "Removed 1 lesson older than 1 day.",
  ]);
  assert.deepEqual(
    (await memory.lessons()).map((lesson) => lesson.id),
    [ids[0]],
  );
});

/** The `date` of the first lesson in the output of `list --json`. */
function dateOfFirst(json: string): unknown {
  return JSON.parse(json)[0].date;
}

test("a lesson the store did not remove is not reported as removed", async (t) => {
  const { memory } = await store(t, [OLD]);
  const gone: LessonStore = { lessons: () => memory.lessons(), forget: async () => false };

  assert.deepEqual(await run(gone, ["prune", "--older-than", "30"]), {
    exitCode: EXIT_CODES.OK,
    out: ["Removed 0 lessons older than 30 days."],
    err: [],
  });
});

test("a bad --older-than, an unknown flag and an unknown subcommand print the usage and remove nothing", async (t) => {
  const { memory, contents } = await store(t, [OLD, RECENT]);
  const before = await contents();
  const bad = [
    ["prune"],
    ["prune", "--dry-run"],
    ["prune", "--older-than"],
    ["prune", "--older-than", "0"],
    ["prune", "--older-than", "-3"],
    ["prune", "--older-than", "abc"],
    ["prune", "--older-than", "1.5"],
    ["prune", "--older-than", "99999999999999999999"],
    ["prune", "--older-than", "1", "--older-than", "1"],
    ["prune", "--older-than", "1", "--tag", "gate"],
    ["prune", "1"],
    [],
    ["forget"],
    ["constructor"],
    ["list", "--tag"],
    ["list", "--json", "--json"],
    ["list", "--dry-run"],
    ["list", "gate"],
  ];

  for (const args of bad) {
    assert.deepEqual(
      await run(memory, args),
      { exitCode: EXIT_CODES.USAGE, out: [], err: [MEMORY_USAGE] },
      args.join(" "),
    );
  }
  assert.deepEqual(await contents(), before);
  assert.match(
    MEMORY_USAGE,
    /memory list \[--tag <t>\] \[--json\]\n.*memory prune --older-than <days> \[--dry-run\]$/,
  );
});

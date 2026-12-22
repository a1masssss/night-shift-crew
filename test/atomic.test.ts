import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { writeFileAtomic } from "../src/atomic.ts";
import { tempDir } from "./helpers.ts";

test("an atomic write makes the directory and leaves no temporary file", (t) => {
  const dir = join(tempDir(t), "state", "deep");
  const path = join(dir, "run.json");

  writeFileAtomic(path, "first");
  writeFileAtomic(path, "second");

  assert.equal(readFileSync(path, "utf8"), "second");
  assert.deepEqual(readdirSync(dir), ["run.json"]);
});

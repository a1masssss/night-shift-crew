import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** The one module that may read the environment of the process. */
const ENV_MODULE = "env.ts";

/** The environment of the process, with a dot or in brackets; a comment counts as well. */
const READS_ENVIRONMENT = /process\s*(\.|\[\s*['"])env\b/;

/** Every TypeScript file under `src/`, relative to it. */
function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .sort((a, b) => a.localeCompare(b));
}

test("src/env.ts is the only module under src/ that reads the environment of the process", () => {
  const files = sourceFiles();
  const others = files.filter((file) => file !== ENV_MODULE);

  const offenders = others.filter((file) =>
    READS_ENVIRONMENT.test(readFileSync(join(SRC, file), "utf8")),
  );

  // A wrong path would find nothing, and then prove nothing.
  assert.ok(others.length > 0, `no TypeScript file found under ${SRC}`);
  assert.ok(files.includes(ENV_MODULE), `${ENV_MODULE} is not under ${SRC}`);
  assert.ok(
    others.some((file) => file.includes(sep)),
    "the directories of src/ were not walked",
  );
  assert.deepEqual(
    offenders.map((file) => relative(join(SRC, ".."), join(SRC, file))),
    [],
    "read the environment through src/env.ts instead",
  );
  assert.match(readFileSync(join(SRC, ENV_MODULE), "utf8"), READS_ENVIRONMENT);
});

test("the pattern finds each way of naming the environment of the process", () => {
  const reads = [
    "process.env.HOME",
    "process .env",
    "process\n  .env",
    'process["env"]',
    "process[ 'env' ]",
    "// as in `process.env`",
  ];
  for (const text of reads) assert.match(text, READS_ENVIRONMENT);
  for (const text of ["process.environment", "processEnv()", "process.exit(1)", "ctx.env"]) {
    assert.doesNotMatch(text, READS_ENVIRONMENT);
  }
});

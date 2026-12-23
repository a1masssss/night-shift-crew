# Adding a Scout work source

A work source is one place the Scout collects work items from: SonarQube, GitHub issues, a coverage report. Each source is one file under `src/scout/`. This page shows how to write, register and test one, with the `TODO` and `FIXME` source (`src/scout/todo.ts`) as the worked example.

## The source interface

A source implements `WorkSource`, declared in `src/scout/source.ts`:

```ts
/** One place Scout collects work items from. */
export interface WorkSource {
  /** The source's name in the configuration, and the `source` of every item it yields. */
  readonly name: SourceName;
  /**
   * The work items there are right now. An item's id is the same on every scan, so the same
   * piece of work is never queued twice.
   */
  collect(): Promise<BacklogItem[]>;
}
```

| Member | Meaning |
| --- | --- |
| `name` | One of the names in `SOURCE_NAMES` (`src/config.ts`). It is what the `sources` setting lists, and the `source` of every item the source yields. |
| `collect()` | Scans the target repository and resolves with the items there are right now. It takes no argument and only reads. |

What `collect()` yields is a list of `BacklogItem`, declared in `src/item.ts`:

| Field | Meaning |
| --- | --- |
| `id` | Stable across scans, see [Stable item ids](#stable-item-ids). Never empty. |
| `source` | The name of the source. |
| `title` | One line that says what to do. `oneLine` in `src/scout/source.ts` puts a text on one line and cuts it to `TITLE_CHARS` (120) characters. |
| `detail` | What the Planner needs to write a brief: where the work is and what to do about it. `place` in `src/scout/source.ts` writes a file and line as `src/list.ts:12`. |
| `priority` | A number, lower runs first, see [Priority](#priority). |

A value that fails `isBacklogItem` (`src/item.ts`), such as an item with an empty `id`, is left out of the backlog.

The TODO source is a function that takes what it needs as options and returns a `WorkSource`:

```ts
export interface TodoSourceOptions {
  /** The target repository's checkout. */
  readonly repoPath: string;
  /** Runs `git grep`. */
  readonly run: RunCommand;
  /** The most items of one scan, the most urgent marker first. @default 50 */
  readonly limit?: number;
}

/** The marker comments in the files git tracks. */
export function todoSource(options: TodoSourceOptions): WorkSource {
  return {
    name: "todo",
    collect: async () => {
      const found = await options.run("git", TODO_GREP_ARGS, {
        cwd: resolve(options.repoPath),
        timeoutMs: GREP_TIMEOUT_MS,
      });
      // Git exits with 1 when nothing matches.
      if (found.exitCode !== 0 && found.exitCode !== 1) {
        throw new Error(`git grep failed with exit code ${found.exitCode}: ${outputTail(found)}`);
      }
      return todoItems(parseGrep(found.stdout))
        .sort((a, b) => a.priority - b.priority)
        .slice(0, options.limit ?? DEFAULT_TODO_LIMIT);
    },
  };
}
```

Three things in it hold for every source:

- **Everything outside the process is an option.** The source never runs a program, opens a file or calls an API on its own: it is given `run` (a `RunCommand` from `src/worktree.ts`). That is what lets a test pass a fake.
- **Nothing to do is an empty list; a scan that could not be made is an error.** `git grep` exits with 1 when nothing matches, and that is `[]`. Any other failure throws. The Scout runs each source as a read-only Omega tool (`sourceTool` in `src/scout/scout.ts`), turns a throw into an entry of the backlog's `failures`, and still scans the other sources. A source that returned `[]` for a failed scan would hide the failure.
- **A scan is bounded.** The source keeps at most `DEFAULT_TODO_LIMIT` (50) items, the most urgent first. The Scout gives each source `DEFAULT_SOURCE_TIMEOUT_MS` (5 minutes).

## Stable item ids

The same piece of work must have the same id on every scan, on every night. The crew uses the id as the item's identity everywhere:

- `pendingItems` in `src/supervisor.ts` drops every item whose id is in the ledger (`.nightshift/ledger.jsonl`), and an item in the ledger is never run again, whatever its outcome.
- `readScan` in `src/scout/scout.ts` keeps each id once. When two items share an id, the one of the earlier source stays.
- The checkpoint of an item in flight is `.nightshift/checkpoints/<item-id>.json`, and its branch is `night/` plus `itemSlug(id)` (`src/item.ts`).

So an id that changes between scans queues finished work again, as a second pull request. An id that is reused for different work means that work is never taken. Build the id from what identifies the work and from nothing that moves: no timestamp, no position in a list, no line number.

The TODO source builds its ids in `todoId`:

```ts
/**
 * The id of a comment: a hash of its file, its marker, its text and which of the equal comments
 * of that file it is. The line number is no part of it, so the comment keeps its id when the
 * code above it grows or shrinks.
 */
function todoId(comment: TodoComment, occurrence: number): string {
  const key = [comment.file, comment.marker, comment.text, occurrence].join("\n");
  return `todo-${createHash("sha256").update(key).digest("hex").slice(0, HASH_CHARS)}`;
}
```

- The id is `todo-` and the first 12 characters (`HASH_CHARS`) of a SHA-256 hash.
- The hash covers the file, the marker (`TODO` or `FIXME`) and the text of the comment. A comment that moves to another line keeps its id. A comment whose text is edited, or whose file is renamed, is a new item.
- Two equal comments in one file would hash alike, so `todoItems` counts them in the order git found them and passes the count as `occurrence`.

The other sources follow the same rules with simpler keys: `sonar-issue-${issue.key}`, `coverage-${coverage.file}`, and `dependency-${name}-${update.target}`, where the target version is part of the id because the next release is new work.

Two conventions the existing sources share:

- **Start the id with the source's own prefix**, as in `todo-`. Ids are compared across sources, so a prefix keeps two sources from yielding the same id by accident.
- **Prefer an id that is safe as it is.** `itemSlug` uses an id of lower-case letters, digits, `_` and `-`, at most 64 characters and not starting with `_` or `-`, unchanged in the branch name. Any other id becomes its words plus a hash of the whole id.

## Priority

`priority` is a number, and **lower is more urgent**: 0 runs before 1.

- `readScan` in `src/scout/scout.ts` sorts the whole backlog with `a.priority - b.priority`. The sort is stable, so items of one priority stay in the order of their sources, which is the order of `SOURCE_NAMES`, and within a source in the order `collect()` returned them.
- The supervisor rescans before each item and takes the first item of `pendingItems`: the most urgent one that is not in the ledger.
- `npm run nightshift -- scout` and `start --dry-run` print each item's priority, and the Planner's prompt names it.

Priority only orders the backlog. Nothing is skipped for a high number, and the value is not checked against a range.

The TODO source ranks by marker:

```ts
/** Something is broken before something is unfinished. */
const MARKER_PRIORITY: Record<TodoMarker, number> = { FIXME: 3, TODO: 4 };
```

It also sorts its own items by priority before it cuts them to its limit, so the cut drops the least urgent ones.

Pick a value by where the new work belongs among what the sources yield today:

| Priority | Items |
| --- | --- |
| 0 | SonarQube issues of severity `BLOCKER` or `CRITICAL`, hotspots of probability `HIGH` |
| 1 | SonarQube `MAJOR` issues and `MEDIUM` hotspots, GitHub issues labelled `night-shift`, failed CI runs |
| 2 | SonarQube `MINOR` issues and `LOW` hotspots |
| 3 | SonarQube `INFO` issues, files with low coverage, `FIXME` comments, test files with skipped or todo tests |
| 4 | `TODO` comments, outdated dependencies, files that are too long, files with functions that have too many parameters |
| 5 | Files with exported symbols that have no doc comment |

## Registering a source in the config

`nightshift.config.json` only enables sources: its `sources` setting accepts the names in `SOURCE_NAMES` and nothing else. A source cannot be registered from the config file alone. It is registered in code, in the places below, as the TODO source is today.

1. **Name it, in `src/config.ts`.** Add the name to `SOURCE_NAMES`. `SourceName` is derived from that list, and `parseSources` rejects any name that is not in it. The position in the list matters: sources are scanned in that order, whatever order the config file lists them in, and it breaks ties between items of one priority.
2. **Write it, in `src/scout/<name>.ts`.** One file per source, exporting a function that returns a `WorkSource`, like `todoSource`.
3. **Build it, in `src/scout/scout.ts`.** Add an entry to `SOURCE_BUILDERS`, which makes each source from a `ScoutSetup`:

   ```ts
   todo: (setup) => todoSource({ repoPath: setup.config.target.path, run: setup.run }),
   ```

   `SOURCE_BUILDERS` is a `Record<SourceName, ...>`, so `npm run typecheck` fails until every name has a builder. A `ScoutSetup` carries the configuration, the `githubToken` and `sonarqubeToken` secrets, `run` for programs, and optional `fetch`, `sleep`, `readText` and `files` that tests replace.
4. **Name its credential, in `src/cli.ts`, if it has one.** `SOURCE_SECRETS` maps a source to the secret it reads with, so that `scout` asks only for the credentials of the enabled sources. The TODO source reads no API and has no entry. The secrets and their environment variables are in `SECRET_ENV` (`src/env.ts`, the one module that reads the environment): `githubToken` comes from `GITHUB_TOKEN` and `sonarqubeToken` from `SONARQUBE_TOKEN`. A source never reads the environment itself.
5. **Enable it, in `nightshift.config.json`.** Without a `sources` setting every source is on. The file in this repository lists its sources, so add the name there:

   ```json
   "sources": ["sonar", "github-issues", "github-ci", "coverage", "todo", "skipped-tests", "dependencies", "long-files", "undocumented-exports", "too-many-parameters"]
   ```

6. **Update what lists the sources.** The `sources` row of the configuration table and the Scout paragraph in `README.md`, the list under "Work sources (Scout)" in `docs/SPEC.md`, and the tests that spell the names out: `test/config.test.ts` expects the problem message that lists every name, and `test/scout/scout.test.ts` scans every source of a configuration against one fake target.

## Testing a source with a fake

Tests use no network, no wall clock and no real model. The test of a source lives at `test/scout/<name>.test.ts`; the TODO source's is `test/scout/todo.test.ts`. Its pattern has three parts.

**A fake for what the source is given.** The source takes `run` as an option, so the test passes one that records its calls and answers with a canned result:

```ts
function fakeGit(result: Partial<CommandResult>) {
  const calls: unknown[] = [];
  const run = async (command: string, args: readonly string[], options: object) => {
    calls.push([command, args, options]);
    return { exitCode: 0, stdout: "", stderr: "", ...result };
  };
  return { run, calls };
}
```

**The pure parts, tested directly.** Reading the program's output and making items need no fake at all: `todoComment`, `parseGrep`, `todoItem` and `todoItems` are exported and tested on plain strings. The stability of the ids is one of those tests, "an id survives a moved line and tells equal comments apart": it moves two comments to other lines and asserts their ids are unchanged, and that four different comments have four ids.

**The source, end to end on the fake.** The test builds the source with the fake, calls `collect()`, and asserts both what came back and what the source asked for:

```ts
test("the source asks git for the markers in tracked files", async () => {
  const { run, calls } = fakeGit({
    stdout: [
      row("src/a.ts", 3, "// TODO: tidy up"),
      row("src/b.ts", 4, "// FIXME: off by one"),
      row("src/c.ts", 5, "// TODO: rename"),
    ].join("\n"),
  });
  const source = todoSource({ repoPath: "/repo", run });

  const items = await source.collect();

  assert.equal(source.name, "todo");
  assert.deepEqual(
    items.map((item) => item.title),
    ["FIXME in src/b.ts: off by one", "TODO in src/a.ts: tidy up", "TODO in src/c.ts: rename"],
  );
  assert.ok(items.every(isBacklogItem));
  assert.deepEqual(calls, [["git", TODO_GREP_ARGS, { cwd: resolve("/repo"), timeoutMs: 60_000 }]]);
  assert.deepEqual(TODO_GREP_ARGS, ["grep", "-z", "-n", "-I", "-w", "-e", "TODO", "-e", "FIXME"]);
});
```

A new source's test should cover the same cases:

- The name, and that every item passes `isBacklogItem`.
- The order of the items, the most urgent first, and the limit ("the most urgent comments are kept when there are more than the limit").
- Nothing to do, and a scan that fails: "no match is no work, and a git that fails is an error" gives the fake exit code 1 and expects `[]`, then exit code 128 and expects `collect()` to reject with the reason.
- That an id is the same when what does not identify the work changes.

Fakes for the other kinds of input are already there: `fakeFetch` in `test/helpers.ts` answers HTTP requests by route, and the coverage source takes a `readText` in place of the file system. The skipped-tests source (`src/scout/skipped-tests.ts`) takes a `files` (a `RepoFiles` from `src/scout/repo-files.ts`, whose `filesBelow` walks the checkout) that lists directories and reads files; its test lays the fixtures of `test/fixtures/skipped-tests/` out in a temporary directory. Those fixtures end in `.txt`, so that neither `node --test` nor the source itself, on a scan of this repository, takes them for test files. For how the Scout treats a whole source, `fakeSource` in `test/scout/scout.test.ts` is a `WorkSource` that yields the items it is given or throws.

Run one test file, then everything:

```sh
node --test test/scout/todo.test.ts
npm run check
```

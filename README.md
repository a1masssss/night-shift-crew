# Night Shift Crew

A crew of AI agents that works through a repository's routine backlog overnight, with nobody watching. By morning every finished task is a merged pull request that passed the tests and the SonarQube quality gate, and a morning report says what was done, what failed and what needs a human.

Built for the WeMakeDevs Night Shift hackathon (Dec 17–23, 2026). The full specification is in [docs/SPEC.md](docs/SPEC.md).

Two tools carry the work:

- **Omega** (`@future-agi/omega-core` 1.9.0) runs the crew: agents, tool steps, the durable task workflow, CLI subagents and memory.
- **Tirion** writes every code change. No other component edits target code.

Nothing merges until SonarQube passes it.

## The hackathon run

The unattended run of this submission is run `night-20261222T214349Z`. Its run log is [runs/night-20261222T214349Z.jsonl](runs/night-20261222T214349Z.jsonl) and its morning report is [reports/2026-12-23.md](reports/2026-12-23.md). The target repository was this one: the crew worked through the backlog of its own code.

Every number in this table is counted from the run log.

| | The unattended window | The whole log |
| --- | --- | --- |
| From | `run.resumed` at 2026-12-22T22:12:59Z | `run.started` at 2026-12-22T21:43:49Z |
| To | `run.finished` at 2026-12-23T07:01:00Z | the same line |
| Items merged | 55 | 57 |
| Items failed | 2 | 2 |
| Items left for a human | 0 | 0 |
| `heartbeat` lines | 527 | 543 |
| `run.resumed` lines | 1, the one that opens the window | 3 |
| `human.input.requested` lines | 0 | 0 |

- **Unattended for 8 hours 48 minutes.** From the `run.resumed` at 22:12:59Z to the `run.finished` at 07:01:00Z the supervisor ran under systemd as one process that nobody touched. The log has no `run.resumed` after 22:12:59Z, and the 527 heartbeats of the window are never more than 61 seconds apart. The journal of systemd on the server, which is not in the repository, says the same: the unit started at 22:12:56Z, was never restarted and exited at 07:01:01Z.
- **No human input was requested.** There is no `human.input.requested` line in the whole log, and the report's headline has `Human input requested: 0`.
- **Two items failed, both in the window.** In the words of the report, `github-issue-69` could not be pushed, and `github-issue-70` was still not green at the gate after 2 revise rounds. No item was left for a human.
- **Open SonarQube issues went from 3 to 0** between the two `quality.measured` lines of the log.

### Before the unattended window

The same log holds 29 minutes that were not unattended. The operator started the run by hand at 21:43:49Z, killed the process with `kill -9` twice on purpose to check the pull-the-plug recovery, and restarted it once more to move it under systemd. Each restart is a `run.resumed` line:

| `run.resumed` | What the operator did | What the log shows |
| --- | --- | --- |
| 22:04:04Z | First `kill -9`. | The last line before it is a heartbeat at 21:52:49Z, in the `code` step of the second item. The process stayed down for 11 minutes, while build step 7 ran (21:53:28Z to 22:03:29Z in [docs/build-log/build.log](docs/build-log/build.log)). This restart did not resume the item from a checkpoint: its `item.started` has `resumed: false` and its `plan` step ran a second time. No pull request had been opened for it. |
| 22:06:09Z | Second `kill -9`. | The last line before it is a heartbeat at 22:05:04Z, again in the `code` step of that item. Its `item.started` has `resumed: true`: `code` ran again, `plan` did not, and the item merged as pull request 16 at 22:10:15Z. |
| 22:12:59Z | Stopped the process and started it as the systemd unit. | The last line before it is the `step.started` of `verify` of the third item, at 22:12:45Z. Its `item.started` has `resumed: true`: `verify` ran again, the finished `plan` and `code` did not, and the item merged as pull request 27 at 22:14:42Z. |

Two of the 57 merged items were merged before the window opened: pull request 1 at 21:49:42Z, before the first kill, and pull request 16.

### The issues filed during the run

At about 23:37Z, during the run, the operator filed 40 more GitHub issues labelled `night-shift` into the backlog, without touching the running process. The log brackets it: the `backlog.scanned` line at 23:35:15Z counts 13 items and the next one, at 23:40:04Z, counts 52, with one item finished in between. The crew picked the new issues up by itself on its next scans. When the run reached its end time 10 items were still pending, by the last scan at 06:59:57Z.

Who wrote this repository, and which AI tools were used for what, is in [How it was built](#how-it-was-built) and [Other AI tools used](#other-ai-tools-used).

## How a night goes

| Role | Runs as | Job |
| --- | --- | --- |
| Scout | Omega tools, no model | Collects work items from the target repository into the backlog. |
| Planner | Omega agent | Writes a task brief with acceptance criteria, recalling the lessons of earlier nights. |
| Coder | Tirion, as an Omega CLI subagent | Implements the brief in a git worktree on branch `night/<item-id>`. |
| Gatekeeper | Omega tools plus agent | Runs the local checks, opens the pull request, waits for the SonarQube gate, merges or sends the findings back. |
| Reporter | Omega agent | Writes the morning report. |

The Scout reads ten sources, each with a stable item id so nothing is queued twice: open SonarQube issues and security hotspots, GitHub issues labelled `night-shift`, GitHub Actions workflows whose latest run on the default branch failed, files with low test coverage (`coverage/lcov.info`), `TODO` and `FIXME` comments, test files with tests marked skip or todo, outdated dependencies (patch and minor only), TypeScript files under `src/` with more than `limits.longFileLines` lines, TypeScript files under `src/` whose exported functions, classes, interfaces or type aliases have no doc comment, and TypeScript files under `src/` with functions or methods declared with more than `limits.maxFunctionParameters` parameters. To file a task for the crew, open an issue with the form in `.github/ISSUE_TEMPLATE/night-shift-task.yml`: it asks for what to change, the acceptance criteria and what is out of scope, and applies the `night-shift` label.

[docs/ADDING_A_SOURCE.md](docs/ADDING_A_SOURCE.md) explains how to write, register and test a new source.

Each backlog item runs through one Omega workflow:

```
plan → code → verify → open_pr → gate → merge → record
          ↑       └────────┬────────┘
          └──── revise ←───┘   (a failed Tirion run, failed checks or a red gate)
```

`verify` runs `npm run check` in the worktree. `gate` polls the SonarQube quality gate and the GitHub checks of the pull request, and takes a verdict only once GitHub shows the commit that was pushed as the head of the pull request: right after a push it can still name the commit before, whose checks and analysis say nothing about the new one. Anything that is not green goes through `revise`, which hands the failure back to Tirion in the same session. After 3 revise rounds the pull request is closed, the item is labelled `needs-human` and the reason is recorded. An item that came from a GitHub issue also gets one comment on that issue, with the reason, the revise rounds, the closed pull request and the last findings (at most 1500 characters); the hidden marker `<!-- nightshift:given-up -->` keeps a restart from writing it twice.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) follows one item through this workflow as a sequence diagram, with every checkpoint write and what a `kill -9` leaves behind.

Each worktree gets its own dependencies (`npm ci --ignore-scripts`, as in CI) when it has a `package-lock.json`, so the Coder finds `node_modules` where it looks and an item that changes a dependency is checked against that change. When an item reaches the ledger, merged or given up, its worktree and its local `night/...` branch are removed, by force and for that item alone; the pull request stays. The cleanup is safe to repeat after a kill, and what it cannot remove is logged as `worktree.cleanup.failed` without changing how the item ended. The remote `night/...` branch of an item that was merged or given up is then deleted through the GitHub API, as the last thing done for the item; a branch that is already gone counts as deleted, and one that cannot be deleted is logged as `worktree.cleanup.failed` and left for `cleanup-branches`.

The supervisor loops over the backlog until the configured end time, then runs the Reporter.

## Pulling the plug

The supervisor can be killed at any moment with `kill -9`. Started again, it carries on from where it stopped without redoing finished work.

- **Checkpoints.** Omega does not persist workflow checkpoints, so every `workflow.checkpointed` event is written atomically to `.nightshift/checkpoints/<item-id>.json`, and an item in flight is resumed with `runner.resume(...)`.
- **Ledger.** `.nightshift/ledger.jsonl` is append-only, one line per finished item. An item in the ledger is never run again.
- **Idempotent side effects.** The step that was running when the process died runs again, so every external effect is keyed by the item: branch name, worktree path, pull request lookup by branch, a merge check before the merge, one lesson per item.
- **Tirion sessions.** The session id of each Tirion run is in the checkpoint state; a resumed `code` step continues it with `--resume <id>`.
- **Service.** A systemd unit with `Restart=always` starts the supervisor again after a crash.

A kill-and-resume test (`test/kill-resume.test.ts`) kills a workflow mid-step in a child process and asserts that finished steps are not repeated and that the ledger has exactly one entry per item.

### Pull-the-plug test

To try it on a real shift, start one, kill it while an item is in flight, and start it again. The credentials and the configuration are the ones of the [Quick start](#quick-start).

```sh
set -a; . ./.env; set +a
npm run nightshift -- start &            # start a shift
npm run nightshift -- status             # repeat until it names a current item and a step
pkill -9 -f "node src/cli.ts start"      # pull the plug while that item is in flight
npm run nightshift -- start              # start again
```

Then look in the run log, `runs/<run-id>.jsonl`; `status` prints the run id. `<item-id>` is the item that was in flight.

```sh
log=runs/<run-id>.jsonl
grep -c '"event":"run.resumed"' "$log"                           # one per restart
grep '"event":"item.started"' "$log" | grep '"resumed":true'     # the item in flight, taken up again
grep '"item":"<item-id>"' "$log" | grep '"event":"step\.'         # its steps, in order
grep -o '"item":"[^"]*"' .nightshift/ledger.jsonl | sort | uniq -d   # prints nothing
```

- **`run.resumed`** is the first line the second process writes, in the same log: the run goes on, it does not start over.
- **`item.started` with `resumed: true`** follows it, for the item that was in flight. An item killed during `plan`, before its first checkpoint, has `resumed: false` and plans again.
- **Finished steps are not repeated.** After the `run.resumed` the item has a `step.started` for the step that was running when the process died, which has two `step.started` lines and one `step.finished`, and for the steps after it. The steps that had a `step.finished` before the kill do not start again. A revise round does run `code`, `verify`, `open_pr` and `gate` again; that is the workflow, not the restart.
- **One ledger entry per item.** `.nightshift/ledger.jsonl` has one line for the item once it is finished, and no item twice.

The run log of the hackathon run has two such restarts to read, at 22:06:09Z and 22:12:59Z; see [Before the unattended window](#before-the-unattended-window).

`test/kill-resume.test.ts` does the same without a real service, for a kill in each step of the workflow: a child process runs one item on the fakes and kills itself with SIGKILL mid-step, a second one finishes the item, and the test asserts that no finished step ran again and that the ledger has exactly one entry. `node --test test/kill-resume.test.ts` runs it alone.

## Quick start

You need Node.js 22.18 or newer, git, the `tirion` command on the `PATH`, a GitHub token that can open and merge pull requests on the target repository, a SonarQube Cloud project with a token, and an Anthropic API key.

```sh
npm install
cp .env.example .env        # fill in the three credentials, then: chmod 600 .env
$EDITOR nightshift.config.json
```

TypeScript runs directly with Node's type stripping; there is no build step.

```sh
set -a; . ./.env; set +a
npm run nightshift -- doctor    # check the machine before a shift
npm run nightshift -- config    # print the settings in effect and which credentials are set (--json: as one JSON object)
npm run nightshift -- scout     # print the backlog and exit
npm run nightshift -- start     # run the supervisor until the end time
npm run nightshift -- start --dry-run   # print the items start would take, in order, and exit
npm run nightshift -- status    # current item, step, counts, last heartbeat
npm run nightshift -- report    # write the morning report now
npm run nightshift -- history   # list the past runs, one line each (--json: as one JSON array)
npm run nightshift -- verify-log runs/<run-id>.jsonl   # check every line of a run log against the schema
npm run nightshift -- dashboard --port 8080   # serve the run status as a page on 127.0.0.1
npm run nightshift -- timeline runs/<run-id>.jsonl --out timeline.html   # write a run log as one HTML timeline page
npm run nightshift -- memory list   # list the lessons the crew keeps (--tag <t>: one tag; --json: as one JSON array)
npm run nightshift -- memory prune --older-than 90   # remove the lessons older than 90 days (--dry-run: only print them)
npm run nightshift -- quarantine add github-issue-73 --reason "waits for a decision"   # keep an item away from the crew
npm run nightshift -- quarantine list   # print the quarantined items (quarantine remove <item-id>: take one off the list)
npm run nightshift -- cleanup-branches --dry-run   # print the remote night/ branches it would delete (without the flag: delete them)
npm run --silent nightshift -- completion bash   # print the completion script of bash, or of zsh
```

`status`, `history` and `dashboard` read only what is on disk and need no credential. `scout` asks only for the credentials of the enabled sources, and `cleanup-branches` for `GITHUB_TOKEN` alone. `start` and `report` need all three.

Every command takes `--config <path>` to read another configuration file than `nightshift.config.json` in the working directory, and the `NIGHTSHIFT_CONFIG` environment variable names one too; the flag wins over the variable. A relative path of either is resolved against the working directory, and a named file that does not exist is an error, not a fallback to the default. A relative `target.path` is resolved against the directory of the configuration file; `.nightshift/`, `runs/` and `reports/` stay in the working directory.

```sh
npm run nightshift -- doctor --config /etc/nightshift/widgets.json
NIGHTSHIFT_CONFIG=configs/widgets.json npm run nightshift -- start
```

`start --dry-run` scans the backlog once and prints one numbered line for each item `start` would take, in the order it would take them, with the item's source and priority. It needs the same credentials as `start`, but it only reads: no model, no Tirion, no pull request, and nothing written to the ledger or a run log.

`doctor` changes nothing. It checks the Node.js version, that `git` and `tirion` are on the `PATH`, that the three credentials are set, that the GitHub token can read the target repository, that the SonarQube token can read the project, and that the target checkout is a clean git repository. It prints one line per check, `ok` or the reason, never a credential, and exits with 1 when a check fails.

`config` prints the configuration in effect and changes nothing: one line per setting of `nightshift.config.json` with the defaults applied, `key = value (file)` or `key = value (default)`, in alphabetical order of the dotted keys, then one line per credential, `NAME: present` or `NAME: missing`, for the three credentials and `NOTIFY_WEBHOOK_URL`. A setting is marked `file` when the file has its key, also when it is set to its default. A value from the environment is never printed. An invalid configuration exits with 78: every problem is printed on standard error, one per line, and no setting. `config --json` prints one JSON object in both cases, with the keys `valid`, `problems`, `values` and `credentials`. It needs no credential and calls no service.

`history` reads every `runs/*.jsonl` and prints one line per run, in the order of the file names: the run id, the times of its first and last log line, the hours between them, the restarts, and the items merged, failed and left for a human. `history --json` prints the same as one JSON array. A last line cut short by a kill is left out; any other line that is not JSON is an error that names the file and the line, and the command exits with 1.

`verify-log <file>` checks every line of a run log against the schema in `src/runlog-schema.ts`: the event is a known one, its required fields are there, and they and the fields of its `detail` have the right types. It prints the first 10 bad lines as `line <n>: <reason>`, then how many there are in all, and exits with 1; it also exits with 1 when the file cannot be read, and with 2, printing the usage, when the file is not named. Fields the schema does not name are allowed. It only reads and needs no credential.

`timeline <run-log> --out <file.html>` writes a run log as one self-contained HTML page: inline CSS, no script, and nothing loaded from the network. Each item of the log is a row, in the order the items first appear, with one coloured segment for every run of its `plan`, `code`, `verify`, `gate` and `merge` steps, placed on a time axis all rows share; a revise round adds its segments to the same row. A step that was started and never finished is drawn dashed: it ends at the last log line before the restart that cut it, or at the last line of the log. Every `run.resumed` is a red line across the rows. Times are in UTC, and the same log always gives the same page. It reads the log alone, needs no credential, and overwrites the file `--out` names; it writes nothing and exits with 2, printing the usage, when the log or `--out` is not named, and with 1 when the log cannot be read.

`memory list` prints the lessons under `.nightshift/memory/`, oldest first, one line each: the id, the day the lesson was written, its tags and the first line of its text. `--tag <t>` keeps the lessons with exactly that tag, and `--json` prints one JSON array with the keys `id`, `date`, `tags` and `firstLine`. `memory prune --older-than <days>` removes the lessons written more than that many days ago and prints each one and the count; a lesson exactly that old, or one whose date cannot be read, is kept. `--dry-run` prints the same lessons and removes nothing. Both need no credential and exit with 2, printing the usage, when the subcommand or a flag is wrong.

`quarantine add <item-id> --reason <text>` puts an item on the list of the ones the crew must not take, `quarantine remove <item-id>` takes it off, and `quarantine list` prints the list, one line per item with its id, a tab and its reason, or `No quarantined items.`. The list is `.nightshift/quarantine.json`; see [Keeping an item away from the crew](#keeping-an-item-away-from-the-crew). The three need no credential and no configuration. They exit with 1 and leave the file as it was when the line is wrong (the usage is printed), when the item is already on the list or is not on it, and when the file cannot be read.

`cleanup-branches` deletes the remote `night/` branches that stayed behind on the target repository: the ones that have a pull request and none that is open, merged or closed alike. A branch with an open pull request is kept, since GitHub closes a pull request whose branch is deleted, and so is a branch without a pull request. It prints one line per branch, in the order of the names: `deleted`, `already gone`, `kept` with the reason, or `failed` with the reason. `--dry-run` only reads and prints `would delete` for each branch it would delete. It needs `GITHUB_TOKEN` and no running supervisor, touches nothing local, and exits with 1 only when a delete failed or the branches could not be read.

`completion bash` and `completion zsh` print a completion script for that shell and do nothing else: nothing is installed, and no credential, configuration or network is needed. Both scripts are written from the command table the CLI parses with, so they have every command and every flag. They complete a command named `nightshift`, so give `npm run` that name with a shell function, then source the script; `--silent` keeps the banner of `npm run` out of it:

```sh
nightshift() { npm run --silent nightshift -- "$@"; }
source <(npm run --silent nightshift -- completion bash)   # bash
source <(npm run --silent nightshift -- completion zsh)    # zsh, after compinit
```

`nightshift <Tab>` then offers the commands, and `nightshift start --<Tab>` the flags of `start` and `--config`. A flag is offered to a word that starts with `-`; a value of a flag and any other argument are left to the shell's completion of files. Without a shell, or with one that is not `bash` or `zsh`, the command prints its usage on standard error and exits with 2.

### Status for other tools

`status --json` prints the status as one JSON object on one line, in place of the text. Pass `--silent` to npm so that the object is all there is on standard output:

```sh
npm run --silent nightshift -- status --json
```

```json
{"runId":"night-20261222T200000Z","endTime":"2026-12-23T07:00:00.000Z","currentItem":"todo-2","currentStep":"code","counts":{"merged":1,"failed":0,"needs-human":1},"lastHeartbeat":"2026-12-22T20:05:00.000Z"}
```

Every key is always there. The exit code is the one `status` has without the flag.

| Field | Meaning |
| --- | --- |
| `runId` | Id of the run on disk; `null` when there was never a run. |
| `endTime` | When the run ends, ISO 8601 UTC; `null` without a run or when the stored value is not a time. |
| `currentItem` | Id of the item in flight; `null` between items and once the run is over. |
| `currentStep` | The step that item last started; `null` when no item is in flight or it has started no step. |
| `counts` | Items finished since the run started, by outcome: `merged`, `failed` and `needs-human`, each a number, all `0` without a run. |
| `lastHeartbeat` | Time of the last heartbeat in the run log, ISO 8601 UTC; `null` before the first one or when the stored value is not a time. |

### Dashboard

`dashboard --port <n>` serves the status of the run as one web page, until Ctrl+C or SIGTERM:

```sh
npm run nightshift -- dashboard --port 8080
# Dashboard: http://127.0.0.1:8080/ (read-only; Ctrl+C stops it)
```

- **`--port` is required**, a whole number from 1 to 65535; there is no default. Without it, or with anything else after the command, the usage is printed, no server starts and the exit code is 2. A port that is taken is an error with exit code 1.
- **Localhost only.** The server listens on `127.0.0.1` and there is no flag to change that. To look from another machine, forward the port: `ssh -L 8080:127.0.0.1:8080 <host>`.
- **Read-only.** It reads `.nightshift/run.json`, the run log under `runs/` and `.nightshift/ledger.jsonl` afresh at every request and never writes: no state, no lock, no log line. It needs no credential, no configuration and no running supervisor, and can run beside one. It is plain `node:http`, with no dependency.

There are two routes, both for `GET` alone. Any other path is a 404 and any other method a 405.

| Route | Answer |
| --- | --- |
| `GET /` | The page, `text/html`: one file with its script and style inline. It fetches `/api/status` every 5 seconds and shows the run, the item and the step, the counts, the events and the ledger. |
| `GET /api/status` | The status, `application/json`, with the six keys below. |

| Key | Meaning |
| --- | --- |
| `run` | The run in progress as `.nightshift/run.json` has it (`runId`, `startedAt`, `endAt`, `restarts`); `null` when there was never a run or the last one is finished. |
| `item` | Id of the item in flight; `null` between items and without a run in progress. |
| `step` | The step that item last started; `null` when no item is in flight or it has started no step. |
| `counts` | The entries of the ledger by outcome: `merged`, `failed` and `needs-human`, each a number, all `0` for an empty ledger. |
| `events` | The last 50 lines of the run's log, oldest first; `[]` without a run in progress. |
| `ledger` | Every entry of the ledger, oldest first; `[]` when there is none. |

Every key is always there, and before the first run the answer is still a 200. A file that cannot be read is a 500 that does not say why.

### What Tirion may run

Tirion runs with `--prompt-permission-mode fail-on-ask`: a command that needs approval is refused, and the run ends as a failed attempt that uses a revise round. On the crew's first night that cost an item two rounds, one for an inline `node -e` and one for `npm ci` in a worktree without `node_modules`. The Coder's prompt now names both, and the worktree comes with its dependencies.

A command that reaches the network is refused the same way, and `--allow-network` does not change that under `fail-on-ask`. An item of the `dependencies` source needs `npm install`, so it only succeeds when a rule in Tirion's own User or Local settings allows it:

```toml
[permissions]
allow = ["NetCommand(npm install *)"]
```

Without that rule such an item ends as `needs-human` after its revise rounds. Leave `dependencies` out of `sources` to skip them.

### Configuration

Non-secret settings are in `nightshift.config.json`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `target.repo` | required | The GitHub repository the crew works on, as `owner/name`. |
| `target.path` | `.` | Path of its local checkout. |
| `sonar.projectKey` | required | The SonarQube project. |
| `sonar.organization` | none | The SonarQube Cloud organization. |
| `sonar.region` | `eu` | `eu` or `us`. |
| `endTime` | `07:00` | Local time of day the supervisor stops at. |
| `limits.reviseRounds` | 3 | Revise rounds before an item is left for a human. |
| `limits.itemMinutes` | 90 | Minutes of work on one item before it is left for a human with the reason `time budget exceeded`. Counted from the finished steps in the run log, so a restart does not reset it and the time the process was down is not counted. |
| `limits.tirionTimeoutMinutes` | 30 | Time limit of one Tirion run. |
| `limits.tirionRetries` | 3 | Retries of a Tirion run that lost its provider connection (exit code 75). |
| `limits.shiftTirionRuns` | 200 | Tirion runs of a whole shift, retries and revise rounds included. They are counted in the run log (`tirion.started`), so a restart does not reset the count. Once it reaches the limit no new item starts: the item in flight finishes, `budget.exhausted` is logged once and the run ends with the morning report. |
| `limits.gateTimeoutMinutes` | 30 | How long the gate step waits for a verdict. |
| `limits.gatePollSeconds` | 30 | Time between two readings of the gate. |
| `limits.changedLinesCoverage` | 80 | Percent of the lines a pull request changes that its tests must run, the second condition of the gate after the SonarQube quality gate and the GitHub checks. It is measured from `coverage/lcov.info` in the item's worktree and `git diff --unified=0 origin/main...HEAD`, on the changed lines the report instruments. A miss is a revise round whose findings name the uncovered lines of each file. Any number from 0 to 100; `0` turns the condition off. |
| `limits.maxSupersteps` | 128 | Superstep budget of one item's workflow run. |
| `limits.idleSleepSeconds` | 300 | Sleep before a rescan when the backlog is empty. It doubles after each further empty scan, up to `limits.idleSleepMaxSeconds`, and is back at this value once a scan finds an item. |
| `limits.idleSleepMaxSeconds` | 1800 | The most the sleep before a rescan grows to while the backlog stays empty. A value below `limits.idleSleepSeconds` leaves the sleep flat at `limits.idleSleepSeconds`. |
| `limits.lastStartMinutes` | 20 | Minutes before the end time from which no new item starts, since one started that late is drained and its work wasted. The item in flight finishes, `run.winding_down` is logged once and the supervisor idles until the end time. `0` turns the window off. |
| `limits.findingsMaxChars` | 12000 | Characters of the check output or the gate findings that a revise round puts in Tirion's prompt. Longer findings keep their first and last halves around a line that says how many characters were cut, and the full text goes to `.nightshift/tirion/<item-id>/round-<n>-findings.txt`, which that line names. |
| `limits.longFileLines` | 300 | Lines a TypeScript file under `src/` may have. The `long-files` source yields an item that asks to split a longer file along its responsibilities without changing behaviour. |
| `limits.maxFunctionParameters` | 4 | Parameters a function or a method in a TypeScript file under `src/` may be declared with. The `too-many-parameters` source yields one item per file that asks to group the parameters of those with more into an options object, with every call site updated. |
| `sources` | all | Any of `sonar`, `github-issues`, `github-ci`, `coverage`, `todo`, `skipped-tests`, `dependencies`, `long-files`, `undocumented-exports`, `too-many-parameters`. |
| `sourceWeights` | none | Optional. A number for each source, added to the priority of its items before the backlog is ordered. |
| `sourceLimits` | none | Optional. The most items of a source one shift may take, by the name of the source, such as `{ "github-issues": 3 }`. A whole number of 0 or more; `0` takes nothing from the source, and a source that is left out has no limit. The items taken are counted in the run log (`item.started`, each item once), so a restart does not reset the count. A source at its limit is skipped for the rest of the shift, `source.limit_reached` is logged once for it, and the other sources are served as before. |

The Scout gives every item a priority and takes the lowest number first; items of one priority stay in the order of `sources`. `sourceWeights` moves whole sources in that order: a negative weight moves a source's items earlier, a positive one later. A weight is any finite number, fractions included, and its key is one of the source names above; a source that is left out has the weight 0, and anything else is rejected when the configuration is loaded. Here GitHub issues, of priority 1, run before everything else, and `TODO` comments (priority 4) and `FIXME` comments (priority 3) run after the outdated dependencies (priority 4):

```json
{
  "sourceWeights": {
    "github-issues": -2,
    "todo": 1.5
  }
}
```

Secrets come from the environment only and are listed in [.env.example](.env.example):

| Variable | Used for |
| --- | --- |
| `ANTHROPIC_API_KEY` | The model of the Omega agents and of Tirion. |
| `GITHUB_TOKEN` | Pull requests, merges and pushes on the target repository, deleting the crew's `night/` branches there, and reading its issues and workflow runs. |
| `SONARQUBE_TOKEN` | Issues, hotspots, measures and the quality gate. |
| `OMEGA_MODEL` | Optional. Model of the Omega agents; the default is an `anthropic:` model. |
| `REPORT_ISSUE` | Optional. `1` also posts the morning report as a GitHub issue. |
| `NOTIFY_WEBHOOK_URL` | Optional. A Slack-compatible webhook the run posts short messages to. Treat it as a secret. |

With `NOTIFY_WEBHOOK_URL` set, the supervisor posts `{"text": "..."}` to the webhook when a run starts, each time an item is left for a human (its id, its title and the reason), and when the run ends, with the items merged, failed and left for a human and the path of the report. Each message is sent once, with a 5-second time limit and no retry. A post that fails is logged as `notify.failed` in the run log, without the URL, and never changes how the run ends.

### Running it every night

`deploy/nightshift.service` and `deploy/nightshift.timer` run the supervisor as a systemd user unit: the timer starts a shift every evening at 22:00, the service restarts the supervisor after a crash, and a stop lets the step in flight finish. The install steps are at the top of [deploy/nightshift.service](deploy/nightshift.service).

## Operations

### Pausing the crew

To hold the crew without stopping the supervisor, create the pause file in the crew's checkout, the directory `start` runs in. Remove it to carry on; no restart is needed.

```sh
touch .nightshift/PAUSE    # pause
rm .nightshift/PAUSE       # resume
```

- **The item in flight finishes first**, through its merge and its ledger entry. No other item starts while the file is there.
- **The file is checked between items only**, just before an item starts: the first item of a run and an item resumed after a restart included. A file created and removed while one item is in flight changes nothing, and neither does one that is there while the backlog is empty.
- **Only its existence counts.** The content is ignored, and the supervisor never creates or deletes the file. `.nightshift/` is git-ignored, so the file does not make the checkout dirty.
- **The hold is in the run log**: `run.paused` once when it begins and `run.unpaused` once when the file is gone, with the `heartbeat` every 60 seconds in between. The supervisor looks for the file every 5 seconds, and scans the backlog again before it takes the next item.
- **The end time and a stop still apply.** A hold that ends at the end time or on SIGTERM logs no `run.unpaused`, and a supervisor started again with the file still there logs a new `run.paused`.

### Keeping an item away from the crew

To keep the crew off a work item, such as an issue that waits for a decision, put it on the quarantine list of the crew's checkout by its id, the one `scout` and `start --dry-run` print:

```sh
npm run nightshift -- quarantine add github-issue-73 --reason "waits for a decision"
npm run nightshift -- quarantine list
npm run nightshift -- quarantine remove github-issue-73
```

- **The list is `.nightshift/quarantine.json`**: a JSON array of `{ "id": "...", "reason": "..." }`, sorted by id and replaced in one step at every change. No file means no quarantined item. `.nightshift/` is git-ignored, so the list is not committed.
- **The id is matched exactly.** No pattern, and upper and lower case differ.
- **The supervisor reads the list when a run starts**, not during it: an item added while a shift is running is skipped from the next run on.
- **A quarantined item is never taken.** It gets no ledger entry and counts as neither done nor failed; an item that was in flight when it was quarantined keeps its checkpoint and goes on once it is off the list. `start --dry-run` leaves the quarantined items out too.
- **The morning report names what was skipped**, in a `Skipped` section with the reason of each item, when a quarantined item was in the backlog of the night.
- **A list that cannot be read stops the start.** `start` exits with 1 and names the file before it takes the lock or an item: the crew does not guess which items it must leave alone. Fix or delete the file and start again.

### One supervisor per checkout

Two supervisors on one checkout would write the same ledger, so `start` takes a lock first: `.nightshift/supervisor.lock`, which holds its pid and its start time.

```json
{"pid":4242,"startedAt":"2026-12-22T22:00:00.000Z"}
```

- **A second `start` beside a live supervisor exits with code 75.** It names the holder's pid, its start time and the lock file on standard error, and changes nothing: not the lock, not the run, not the ledger. Under the systemd unit it is started again every 10 seconds and gets through once the holder is gone.
- **A lock left by a dead supervisor is taken over.** After a crash or a `kill -9` the next start finds no process with that pid, rewrites the lock and logs `lock.recovered` in the run log, with the pid and the start time the file had.
- **Only the pid counts.** The start time is recorded and reported, not compared with the system, so a pid the system gave to another process counts as alive and the start is refused. If no supervisor is running, delete the file.
- **A lock file that cannot be read is not taken over.** The start exits with code 75 and names the file: make sure no supervisor is running, delete it by hand and start again.
- **A clean exit removes the lock**: the end time, or a stop on SIGTERM. `start --dry-run`, `status`, `report`, `scout`, `doctor`, `config`, `history`, `verify-log`, `dashboard`, `timeline`, `memory`, `quarantine`, `cleanup-branches` and `completion` do not take it. `.nightshift/` is git-ignored, so the lock does not make the checkout dirty.

### Exit codes

Every command ends with one of these codes. They are defined once, in `src/exit-codes.ts`.

| Code | Name | Meaning |
| --- | --- | --- |
| 0 | `OK` | The command did what it was asked. For `start` that includes a shift that reached its end time and one that was asked to stop by SIGTERM or SIGINT and finished its step in flight. |
| 1 | `FAILURE` | The command ran and failed: a scout source that failed, a `doctor` check that failed, a run log that is corrupt or cannot be read, a port that is taken, a quarantine list that cannot be read, any failure of `quarantine` (a line that is wrong included), or any error without a code of its own. |
| 2 | `USAGE` | An unknown command, or arguments that are missing or wrong. The usage is printed on standard error and nothing is done. |
| 78 | `CONFIG` | The configuration file is missing or invalid, or a credential the command needs is missing or cannot be used. A restart cannot fix that. |
| 75 | `LOCK_HELD` | `start` alone: another supervisor holds the lock of the checkout, or the lock file cannot be read. Nothing was touched. |
| 130 | `INTERRUPTED` | A second SIGINT or SIGTERM ended `start` or `dashboard` at once, before the first had been carried out. |

- **`doctor` reports, so it exits with 0 or 1 only.** A missing credential or an unusable configuration is a failed check there, with code 1, not 78.
- **The systemd unit reads them.** It starts the supervisor again after every code but 0 and 78, so a `start` that found the lock held (75) is tried again and one without its configuration is not.
- **The first stop signal is not an error.** The command ends as it should and exits with the code it would have had, 0 for a shift that stopped; only a second signal cuts it short with 130.

## What a night leaves behind

**Run log.** `runs/<run-id>.jsonl`, append-only, one JSON object per line:

```json
{ "ts": "2026-12-22T22:00:00.000Z", "run": "night-20261222T220000Z", "event": "step.started", "item": "todo-1", "role": "coder", "detail": { "step": "code" } }
```

It is the proof of an unattended run: a `heartbeat` every 60 seconds shows the process was alive, `run.resumed` marks every restart, and there is no `human.input.requested`. The supervisor commits and pushes the log every 30 minutes and at the end of the run.

**Morning report.** `reports/<date>.md`, dated by the morning the run ends, committed and pushed like the log:

- Headline: items merged, failed and left for a human; hours worked; restarts survived.
- Per merged item: title, pull request, what changed, the gate result.
- Needs a human, and failed: each item with the reason and the last error.
- Skipped, only when a quarantined item was in the backlog of the night: each such item with its reason.
- Flaky checks, only when the shift saw any: each local check or GitHub check that failed and then passed on the same commit, with where it ran, the commit and the item.
- Quality trend: open SonarQube issues and coverage at the start and at the end of the shift.
- Step durations: the median and the p95 duration of each step of the shift, without the time the process was down, with `slow` beside a step whose p95 is more than three times its median.
- What the crew would do next.

Every number, link and list in the report comes from the ledger, the run log and SonarQube. The Reporter agent writes only the short account of the night and the "what next" section, from those same facts; when the model cannot be reached the report is written without its words. With `REPORT_ISSUE=1` the report is also posted as an issue labelled `night-shift-report`, one per run.

**Morning report as JSON.** `reports/<date>.json`, written beside the Markdown file every time, from the same facts, for dashboards and other programs. A report written again replaces it. The file is written in the crew's checkout; the Markdown file is the one the Reporter commits and pushes.

```json
{
  "schemaVersion": 1,
  "date": "2026-12-23",
  "headline": {
    "merged": 1,
    "failed": 1,
    "leftForAHuman": 0,
    "hoursWorked": 8.5,
    "timeOnItemsMs": 2227500,
    "tirionUsageRuns": 3,
    "tirionUsageInputTokens": 2050,
    "tirionUsageOutputTokens": 405,
    "tirionUsageResultFilesUnreadable": 0,
    "restartsSurvived": 1,
    "humanInputRequested": 0
  },
  "items": [
    {
      "id": "sonar-1",
      "title": "Remove the unused variable",
      "outcome": "merged",
      "pr": "https://github.com/acme/app/pull/7",
      "durationMs": 1680000,
      "reason": null
    },
    {
      "id": "dep-1",
      "title": "dep-1",
      "outcome": "failed",
      "pr": null,
      "durationMs": 547500,
      "reason": "The gate step failed"
    }
  ]
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | integer | Version of this shape, `1` today. It goes up when a key is renamed, removed or changes its meaning, and stays when a key is added: check it before reading the rest. Never `null`. |
| `date` | string | The `<date>` of the file name, `YYYY-MM-DD`: the morning the run ends. Never `null`. |
| `headline` | object | One number for each number of the Markdown headline. No key is ever `null`. |
| `headline.merged`, `headline.failed`, `headline.leftForAHuman` | integer | Items that ended with that outcome. |
| `headline.hoursWorked` | number | Hours a process of the run was alive, to one decimal. |
| `headline.timeOnItemsMs` | integer | Sum of the `durationMs` of the items, in milliseconds. |
| `headline.tirionUsageRuns`, `headline.tirionUsageInputTokens`, `headline.tirionUsageOutputTokens` | integer | Tirion runs of the shift and their tokens, summed over the items. |
| `headline.tirionUsageResultFilesUnreadable` | integer | Result files that could not be read and are missing from those sums. |
| `headline.restartsSurvived` | integer | `run.resumed` events in the run log. |
| `headline.humanInputRequested` | integer | `human.input.requested` events; an unattended run has `0`. |
| `items` | array | The items that finished in the run, in the order of the Markdown: merged, left for a human, failed. `[]` when there were none, never `null`. |
| `items[].id` | string | The item's id. Never `null`. |
| `items[].title` | string | The item's heading in the Markdown: its title, or its id when it has none. Never `null`. |
| `items[].outcome` | string | `merged`, `failed` or `needs-human`, as in the ledger. Never `null`. |
| `items[].pr` | string or `null` | URL of the pull request. `null` when none was opened. |
| `items[].durationMs` | integer or `null` | Milliseconds from `item.started` to `item.finished`, without the time the process was down. `null` when the run log saw no finish of the item. |
| `items[].reason` | string or `null` | Why the item failed or was left for a human, on one line. `null` for a merged item and when no reason was recorded. |

Every key is always present, in the order above, and the same facts give the same bytes: two spaces of indent and a newline at the end.

**State.** `.nightshift/` is git-ignored and holds what a restart needs:

```
.nightshift/
  run.json              the run the supervisor is on
  PAUSE                 yours to create and remove: while it is there, no item starts
  quarantine.json       the items the crew must not take, each with its reason; written by quarantine
  supervisor.lock       the pid and the start time of the running supervisor; gone after a clean exit
  ledger.jsonl          one line per finished item
  checkpoints/          the latest workflow checkpoint of each item in flight
  tirion/<item-id>/     the Planner's brief (brief.md), and the result file and session export of each Tirion run
  memory/               the lessons the crew keeps across nights
  worktrees/            one git worktree per item in flight, inside the target checkout
```

## Memory

The crew keeps lessons across nights in an Omega `FileMemoryStore` under `.nightshift/memory/`. When an item needed a revision, its `record` step keeps what failed and how it was fixed; when an item is left for a human, what failed last. A gate that gave no verdict in time is tagged `flaky-check`, and so is the lesson of a check that failed and then passed on the same commit, which names the check. After a merge the Gatekeeper agent is asked once for the repo conventions the change followed; at most two per item are kept, tagged `convention`, and one the memory already holds is not kept again.

The Planner agent carries an Omega memory policy. Before it writes a brief, the runtime searches the store with the work item's text and adds the matching lessons to the agent's context, at most five. The Planner only reads the memory, and recalling costs no model call.

The store is encrypted at rest by Omega's default, with a key file beside it. Deleting `.nightshift/memory/` makes the crew forget.

## How it was built

The project was written by Tirion, Sonar's coding agent, running headless with `tirion --prompt`: one run per step of the build order in [docs/SPEC.md](docs/SPEC.md), on the model `claude-fable-5-2`. [docs/build-log/](docs/build-log/) holds the evidence, copied from the operator's `~/builds` directory:

| File | What it is |
| --- | --- |
| [build.sh](docs/build-log/build.sh) | The driver script: it writes the prompt of a step, runs `tirion --prompt` on it and logs the exit code. |
| `step<n>.prompt.md` | The prompt of step `n`, as it was sent. |
| `step<n>.result.json` | Tirion's result file of step `n`: its own summary of the step in `final_text`, and the token usage in `usage`. |
| [build.log](docs/build-log/build.log) | The timing log: when each step started and ended, and its exit code. |

Each step took one attempt and ended with exit code 0. The times are from `build.log`, the tokens from `usage.session` of each result file; most of the input tokens were read from the prompt cache.

| Step | Started (UTC) | Ended (UTC) | Input tokens | Output tokens |
| --- | --- | --- | ---: | ---: |
| 1 | 2026-12-22 20:00:30 | 20:12:57 | 3,294,167 | 61,987 |
| 2 | 2026-12-22 20:12:57 | 20:35:29 | 8,234,661 | 123,182 |
| 3 | 2026-12-22 20:35:29 | 20:52:35 | 4,039,098 | 104,985 |
| 4 | 2026-12-22 20:52:35 | 21:04:57 | 3,610,545 | 63,974 |
| 5 | 2026-12-22 21:04:57 | 21:24:11 | 6,908,540 | 111,150 |
| 6 | 2026-12-22 21:24:11 | 21:42:20 | 8,783,298 | 103,710 |
| 7 | 2026-12-22 21:53:28 | 22:03:29 | 3,098,640 | 44,110 |
| 8 | 2026-12-23 12:15:46 | 12:22:17 | 2,759,457 | 26,905 |
| All | | | 40,728,406 | 640,003 |

- **Steps 7 and 8 had no step to implement.** The build order in `docs/SPEC.md` has six steps. For steps 7 and 8 the driver script sent the same generic prompt, "Implement step 7" and "Implement step 8", and Tirion chose the hardening work itself from the evidence of the live run. Step 7 gave each worktree its own dependencies and named the refused commands in the Coder's prompt, after two Tirion runs of the run's second item had failed on a permission. Step 8, the morning after the night, made the gate wait for the commit that was pushed, the defect that had cost `github-issue-70`. Both summaries say so in their first lines.
- **The model.** The result files record 316 model requests: 308 on `claude-fable-5-2`, and one in each step on `claude-haiku-5-5`, which Tirion makes itself in its `memory_extraction` lane.
- **During the night every code change was again written by Tirion**, started by the Omega crew as a CLI subagent. The run log has a `tirion.started` line for each of those runs, 71 in all.

## Other AI tools used

- **Claude Code (Anthropic)** was used by the operator for planning, where it wrote [docs/SPEC.md](docs/SPEC.md) and [AGENTS.md](AGENTS.md); for setting up the server, the SonarQube Cloud project and the tokens; for starting and watching the headless Tirion runs; and for filing the backlog issues. It did not write the code in `src/` or `test/`.
- **The Omega agents** (Planner, Gatekeeper reviewer, Reporter) call `claude-fable-5-2` through the Anthropic API. The model is set with `OMEGA_MODEL` in the environment of the server, which is not in the repository; without it the code's default is `anthropic:claude-sonnet-5-5`.

## Development

```sh
npm run check     # lint (Biome), typecheck (tsc --noEmit) and tests (node --test)
npm run format    # apply Biome's formatting and safe fixes
```

Tests use no network, no wall clock and no real model: git, GitHub, SonarQube, Tirion and the model are fakes under `test/`. Coverage is written to `coverage/lcov.info` and read by SonarQube. GitHub Actions runs `npm run check` and the SonarQube scan on every pull request and every push to `main`.

```
src/
  supervisor.ts        loop, signals, end time
  pause.ts             the pause file and the hold between items
  dryrun.ts            what `start --dry-run` lists
  workflow.ts          the task workflow
  steps.ts             what each step of the workflow does
  checkpoint.ts        atomic checkpoint saver and loader
  ledger.ts            append-only ledger
  runlog.ts            JSONL run log and heartbeat
  memory.ts            the lessons kept across nights
  conventions.ts       the repo conventions a merged item followed, kept as lessons
  report.ts            the facts, the Markdown and the JSON of the morning report
  reporter.ts          gathers the facts, writes, commits and posts the report
  roles/               planner, gatekeeper and reporter agent specs
  scout/               one file per work source
  tirion.ts            Tirion subagent profile and result parsing
  tirion-usage.ts      Tirion runs and tokens of an item, from its result files
  gatekeeper.ts        push, pull request, gate, merge
  sonar.ts             SonarQube REST client
  github.ts            GitHub REST client
  crew.ts              the crew wired on the real services
  config.ts
  exit-codes.ts        every exit code of the commands, and the code of an error
  cli.ts
test/                  mirrors src/
deploy/                systemd service and timer
runs/  reports/  docs/
```

## License

MIT. See [LICENSE](LICENSE).

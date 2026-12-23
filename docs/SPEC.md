# Night Shift Crew: specification

## What it is

A crew of agents that works through a repository's routine backlog overnight, with nobody watching. By morning every finished task is a merged pull request that passed tests and the SonarQube quality gate, and there is a morning report saying what was done, what failed and what needs a human.

Two tools carry the work:

- **Omega** runs the crew: roles, handoffs, durable workflows, memory.
- **Tirion** writes every code change. No other component edits target code.

Nothing merges until SonarQube passes it.

## Roles

| Role | Runs as | Job |
| --- | --- | --- |
| Scout | Omega tools, no model | Collects work items from the target repo into the backlog. |
| Planner | Omega agent | Picks the next item and writes a task brief with acceptance criteria. |
| Coder | Tirion, as an Omega CLI subagent | Implements the brief on a branch. |
| Gatekeeper | Omega tools plus agent | Runs local checks, opens the PR, waits for the SonarQube gate, merges or sends findings back. |
| Reporter | Omega agent | Writes the morning report. |

## Work sources (Scout)

Each source yields items `{ id, source, title, detail, priority }` with a stable `id`, so the same item is never queued twice.

1. SonarQube open issues and security hotspots on the target project (REST API).
2. GitHub issues labelled `night-shift`.
3. GitHub Actions workflows whose latest run on the default branch failed, with the failing jobs. The id is the workflow and the head commit.
4. Files with low test coverage, from `coverage/lcov.info`.
5. `TODO` and `FIXME` comments.
6. Tests marked skip or todo (`test.skip`, `it.skip`, `test.todo`, and `test` or `it` with `{ skip: true }`) in the test files (`*.test.*` and `*.spec.*`), one item per file that lists the test names. `node_modules` and the crew's worktrees directory are not scanned. The id is the file's path.
7. Outdated dependencies (`npm outdated --json`), patch and minor only.
8. Files that are too long: the TypeScript files (`*.ts`, not `*.d.ts`) below `src/` with more than `limits.longFileLines` lines (default 300; every line counts, a file of exactly that many lines is not one), one item per file that asks to split it along its responsibilities without changing behaviour. The id is the file's path.
9. Exported symbols without a doc comment: in the TypeScript files (`*.ts`, not `*.d.ts`) below `src/`, the exported functions, classes, interfaces and type aliases that start a line and have no `/** ... */` comment ending on the nearest non-blank line above them, one item per file that lists them by kind, name and line and asks for comments that accurately describe the code, with no change of behaviour. `export const`, enums, re-exports and default exports without a name are not reported, and an overloaded function counts once, at its first signature. The files are read as text, with no parser. The id is the file's path, so a file keeps its item while its exports change. These items run after those of every other source.
10. Functions with too many parameters: in the TypeScript files (`*.ts`, not `*.d.ts`) below `src/`, the function declarations, the method declarations of classes and the arrow functions or function expressions that initialise a variable, when they have a body and more than `limits.maxFunctionParameters` parameters (default 4; a function of exactly that many is not one), one item per file that lists them by name, line and parameter count, states the threshold and asks to group the parameters into an options object with every call site updated, so that behaviour is unchanged. A rest parameter and a destructured parameter count as one each and a `this` pseudo-parameter as none. Constructors, signatures without a body (overloads, abstract methods, members of interfaces and types) and inline callbacks are not counted. The files are parsed with the TypeScript compiler (`createSourceFile`). The id is the file's path, so a file keeps its item while its functions change.

Sources are pluggable: one file per source under `src/scout/`, a common interface, each unit-tested with a fake.

## Task workflow

One Omega workflow per backlog item (`defineWorkflow`, run by `AgentWorkflowRunner`):

1. `plan`: Planner writes the brief. Its prompt is the item and, when the ledger has any, the titles and the changed files of up to three merged items whose titles share a word with the item's. A word is a run of letters and digits of four characters or more, compared in lower case. The items with the most shared words come first, and of two with as many the one merged last. The item's own entry and an entry without changed files are left out, and every file of an entry is listed. The brief is saved as the Planner returned it, UTF-8 with nothing added, to `.nightshift/tirion/<item-id>/brief.md`; a brief written in revise round `<n>` goes to `brief-round-<n>.md` beside it. The Planner writes one brief per item, before the first round, so `brief.md` is the file a run leaves today. The file is replaced in one step: a `plan` repeated after a restart writes it again and does not fail on the one that is there. A brief that cannot be written changes nothing for the item.
2. `code`: Tirion implements it in a git worktree on branch `night/<item-id>`.
3. `verify`: run `npm run check` in the worktree. On failure go back to `code` with the output.
4. `open_pr`: push the branch, open a PR against `main`. Idempotent: reuse an existing PR for the branch. A PR that this step opens gets the labels `night-shift` and `source:<source>`, `<source>` being the item's source as it is, such as `source:github-issues`; a label the repository lacks is created first and one it has is left as it is, and a reused PR is not labelled again. Labels that cannot be added are logged as `pr.summary.failed`, with the labels named in the error, and change nothing for the item. The PR carries one summary comment: the backlog item (source, id, title), how many revise rounds have run, and the Planner's acceptance criteria as an unchecked checklist. It is written when the PR opens and the same comment is updated on every later pass; it is found by the hidden marker `<!-- nightshift:pr-summary -->` among the PR's comments, so a restart does not add a second one. A comment that cannot be written is logged as `pr.summary.failed` and changes nothing for the item. The body of a PR for an item of the `github-issues` source has `Closes #<n>`, `<n>` being the number of its issue, so GitHub closes the issue when the PR merges.
5. `gate`: poll the SonarQube quality gate for the PR and the GitHub checks, up to a timeout. The verdict is one on the commit that was pushed: the Gatekeeper reads the head of the item's worktree (`git rev-parse HEAD`) once as the step starts, and while GitHub names another commit as the head of the PR, as it can for some seconds after a push, a reading is no verdict, whatever the checks and the analysis of that other commit say, and the gate reads again. A PR that never shows the pushed commit runs into the timeout like any gate without a verdict, with `still waiting for GitHub to show <sha> as the head of the pull request` as what it waited for. A worktree whose head cannot be read fails the step and counts no round. Then the second condition: the tests must run the lines the branch changed (see Changed-lines coverage below).
6. `merge` if green. Otherwise `revise`: hand the Sonar findings to Tirion and return to `verify`. At most 3 revise rounds; after that close the PR, label the item `needs-human` and record why. The feedback in a revise prompt is at most `limits.findingsMaxChars` characters (default 12000, one character being one string unit). Longer feedback keeps its first `ceil(limit / 2)` and its last `floor(limit / 2)` characters, with the line `[... <N> characters cut; full text: <path> ...]` between them, where `<N>` is the number of characters cut and `<path>` is `.nightshift/tirion/<item-id>/round-<round>-findings.txt`, the file the full text is written to. Feedback at or under the limit goes in whole and no file is written. After the merge of an item of the `github-issues` source the Gatekeeper reads the state of its issue once, without waiting: an issue that is still open is closed and then gets one comment that links the PR, and a closed one is left as it is. Nothing is kept of this locally, so the step runs again after a restart, also for a PR that was merged before it, and changes nothing more; a run killed between the close and the comment leaves a closed issue without the comment. A call that fails is logged as `pr.summary.failed`, with the issue named in the error, and the item stays merged.
7. `record`: append the outcome to the ledger. The entry of a merged item has `changedFiles`: the paths `git diff --name-only <base>...<branch>` prints for its branch, relative to the root of the repository. When git fails the entry is written without the field and the item stays merged.

Conflicts with `main`: a branch that conflicts with `main` never gets a verdict of the gate, so `open_pr` and `merge` both start by rebasing the item's branch onto the latest `origin/main` in its worktree (`src/rebase.ts`). `main` is fetched from `origin` into `origin/main` first, the way the base is fetched as an item starts. A branch that is on top of `origin/main` goes on as it is. On a conflict the rebase is aborted, which leaves the branch at the commit it was at and the worktree clean; nothing is pushed, opened or merged, and the item goes to `revise` with the files in conflict (`git diff --name-only --diff-filter=U`, sorted) for the Coder to rebase and resolve. That is a revise round like any other: it counts against the same limit, and past it the item is given up the same way. A fetch that fails, and a rebase that fails for another reason than a conflict, fail the step and count no round. Before `open_pr` the push of that step sends the rebased branch. Before `merge` a branch the rebase moved is pushed with `--force-with-lease`, over the commit that was pushed before and no other, and the gate is waited for again in the same step: green merges, anything else goes to `revise` with the findings. No commit is merged that the gate has not analysed.

Changed-lines coverage: besides the SonarQube quality gate and the GitHub checks, the `gate` step asks that the tests run at least `limits.changedLinesCoverage` percent (default 80; any number from 0 to 100, a fraction included) of the lines the pull request changes (`src/changed-coverage.ts`). It runs no test. It reads `coverage/lcov.info` in the item's worktree, the report `verify` left there, and the output of `git diff --unified=0 origin/main...HEAD` run in that worktree; `origin/main` is not fetched for it. The changed lines are the lines the diff adds or modifies, on its new side: a removed line counts for nothing. Only the changed lines that have a `DA` row in the report are measured, so a file the report does not have (a test, a document, a configuration file) and a line it does not instrument change nothing, and a diff with no measurable line passes at 100 percent. The files of the report are matched to those of the diff by their path in the repository, with `/` between its parts: the path of the worktree and a leading `./` are dropped from an `SF` row, and a file the report has twice is one file whose lines keep their highest count. The condition passes when the measured share is at or above the limit, compared on the counts with no rounding. A report that is missing or cannot be read fails it, with the one finding that says so; a `git diff` that fails fails the step and counts no round. The condition is asked once the Gatekeeper has its verdict, whatever that is, and never in place of it. A condition that passes changes nothing of the gate's result. One that is missed makes the result red, a revise round like any other: its line is added to the summary of the gate, and its findings follow the gate's own in the same round, a headline with the actual and the required percent and one line per file, `<path>: uncovered changed lines 12-14, 20`, the files sorted by path (`localeCompare`), the lines ascending and consecutive ones as a range, the first 20 files listed and the others counted. A limit of 0 turns the condition off: nothing is read and git is not asked. The report is the one of the local checks, so lines that a rebase in `open_pr` or `merge` moved are measured where the report has them.

An item also has a time budget, `limits.itemMinutes` (default 90). Its active time is the sum of the durations of its finished steps in the run log (`durationMs` of each `step.finished`), over every round. The time between steps, the time the process was down and a step that was started and never finished count for nothing, so the time is the same after a restart. Before `plan`, `code` and `gate` start, and in `revise`, an item whose active time is greater than the budget is given up the way it is after the last revise round, with the reason `time budget exceeded`. A step that is running is never stopped, so an item can pass its budget by the step in flight and the short steps up to the next check.

## Supervisor loop

`src/supervisor.ts` is the long-running process:

- Loop: refresh the backlog, take the next item that is not in the ledger, run its workflow, repeat. When the backlog is empty, sleep and rescan.
- Idle back-off: a scan is empty when it has no item to start, which includes a scan that failed and one whose items are all in the ledger. The sleep after the first empty scan is `limits.idleSleepSeconds` (default 300), and it doubles after each further empty scan in a row, up to `limits.idleSleepMaxSeconds` (default 1800, 30 minutes; a positive whole number): with 60 and 1800 the sleeps are 60, 120, 240, 480, 960, 1800, 1800 seconds. The sleep is never shorter than `limits.idleSleepSeconds`, so a maximum below it leaves the sleep flat at `limits.idleSleepSeconds`. A scan that finds an item to start puts the sleep back to `limits.idleSleepSeconds`. The count of empty scans is kept in memory and nowhere else, so a restart begins at `limits.idleSleepSeconds` again. No sleep goes past the end time. During the sleep the heartbeats carry `nextScanAt`, the time the sleep ends. The other sleeps of the loop, in the last start minutes and after failures in a row, stay at `limits.idleSleepSeconds` and carry no `nextScanAt`.
- Quarantine list: `.nightshift/quarantine.json` (`src/quarantine.ts`) names the items the crew must not take. It is one JSON array of `{ "id": string, "reason": string }`, with no other field, kept sorted by `id` (`localeCompare`) by the `quarantine` command, which replaces it in one step (a temporary file beside it, then a rename). A missing file is an empty list, and the file is never committed: `.nightshift/` is git-ignored. An item is matched by its exact id, such as `github-issue-73`: no pattern, and upper and lower case differ.
  - The supervisor reads the list once, as a run starts and before `run.started` or `run.resumed` is logged, and never again during the run: a change of the list is seen by the next run.
  - A quarantined item is left out of every scan before an item is chosen, so it is never handed to the crew, has no ledger entry and counts as neither done nor failed. The `backlog.scanned` line of a scan names the quarantined items it left out in the optional `detail.skipped`, each as `{ "id", "reason" }` and in the order of the backlog; `detail.pending` does not count them, so a scan with nothing else to start is an empty one. Only an item of that scan that is not in the ledger is named: one that is finished, or that no source found, is not. A line without a quarantined item has no `skipped`, as in a log written before the list existed.
  - An item a restart finds in flight that is on the list is not resumed: its checkpoint stays, and it goes on from there in the first run that starts after it is off the list.
  - A list that is there and cannot be used (not JSON, not an array, or an entry that is not an object with a string `id` and a string `reason`) is never taken for an empty one: `start` reads it before it takes the lock, exits with 1 and names the file and the fault, with no lock, no run, no log line and no item taken, and `start --dry-run` fails the same way. A supervisor whose list becomes unreadable before a later run of the same process ends there in the same way.
  - `start --dry-run` leaves the quarantined items out of what it prints.
- Stops at a configured end time, then runs the Reporter.
- Handles SIGTERM by finishing the current step's checkpoint and exiting.
- Run budget: a shift has `limits.shiftTirionRuns` Tirion runs (default 200; a positive whole number, with no value that means unlimited). A Tirion run is one `tirion.started` in the run log of the run: a first attempt, a revise round and a retry after a lost connection count alike, and so does a run that failed or was killed. The count is read from the run log before each scan for a new item and nowhere else, and nothing is kept in memory, so a restart neither resets it nor adds to it. When the count has reached the limit, no new item is taken, the supervisor logs `budget.exhausted` and the run ends the way it does at the end time: the Reporter, `run.finished`, the log pushed, exit code 0. The item in flight is never stopped, also when its revise rounds take the count past the limit, and an item a restart finds in flight is finished before the budget is looked at. `budget.exhausted` is logged once per run: a process that finds it in the log does not write it again and goes to the report all the same.
- Last start: within the last `limits.lastStartMinutes` minutes before the end time (default 20; a whole number of 0 or more, and 0 turns the window off) no new item is taken, since an item started that late is drained at the end time and its work is wasted. The window begins at exactly that many minutes before the end time, and it is looked at where a new item would be taken: before each scan, after the run budget, and never during an item. Inside it the supervisor logs `run.winding_down`, scans nothing and sleeps `limits.idleSleepSeconds` at a time until the end time, where the run ends as it always does: the Reporter, `run.finished`, the log pushed, exit code 0. The item in flight when the window begins is never stopped: it finishes, or is drained at the end time as before, and no other follows it. An item a restart finds in flight is taken up again before the window is looked at. `run.winding_down` is logged once per run: a process that finds it in the log does not write it again. The window is measured against the end time of the run and nothing else, so the setting has no effect where there is no end time.
- Source limits: `sourceLimits` in the configuration (see Configuration) gives a source the most items one shift may take of it (`src/source-limits.ts`). An item is taken when its workflow starts: one `item.started` in the run log, whatever becomes of the item, merged, failed or left for a human. The shift is the run, as for the run budget: the items of a source are the distinct item ids of the `item.started` lines of the run that name the source in `detail.source`, so an item that was started twice, as after a restart, is one item. The count is read from the run log in each scan, before an item is chosen, and nowhere else, and nothing is kept in memory, so a restart neither resets it nor adds to it.
  - Once a source has had as many items taken as its limit, its items are left out of every scan before an item is chosen, like the quarantined ones: `detail.pending` of `backlog.scanned` does not count them, and a scan with nothing else to start is an empty one. The other sources are served as before, in the order of the backlog, and the run goes on to its end time. A limit of 0 takes nothing from the source.
  - The first scan that leaves an item of the source out logs `source.limit_reached`, after its `backlog.scanned`, once per source and run: a process that finds the line of the source in the log does not write it again. A source at its limit that no scan finds an item of gets no line.
  - An item the run has taken before is not held back, since it adds no item to the count: an item a restart finds in flight is finished whatever the limit of its source, and so is one that lost its checkpoint and that the next scan finds again.
  - A source without an entry has no limit, a name that is the source of no item limits nothing, and without `sourceLimits` nothing is left out and nothing is logged.
- Remote branches: when an item has reached the ledger as `merged` or as `needs-human`, the supervisor deletes its remote branch `night/<item-id>` (`src/branches.ts`), so the branches do not pile up on GitHub. It is the last thing done for the item, after the ledger entry, `item.finished`, the webhook message and the comment on the issue, and both outcomes go through the same call; the branch of a `failed` item stays. The delete is one `DELETE /repos/{owner}/{repo}/git/refs/heads/{branch}` through the GitHub client, with each part of the branch name encoded and the slashes between them kept, sent once and never again. A 2xx means deleted; a 404 or a 422, GitHub's answers for a reference that is not there, means already gone, which is a success too: the branch of an item that never pushed one, or one GitHub deleted itself after the merge. Neither is logged. Any other status, a request that throws and one that runs out of time are logged as a warning, `worktree.cleanup.failed` with the item and an error that names the branch and the reason, and change nothing for the item, the run or its exit code; `cleanup-branches` deletes such a branch later, and so it does one a kill left behind between the ledger entry and the delete. An item is given up with its pull request closed already, so the delete closes nothing there; GitHub does close an open pull request when its head branch is deleted, which is why `cleanup-branches` keeps a branch with an open one. A closed pull request stays, with its commits, and GitHub can restore its branch from it.
- Pause file: while `.nightshift/PAUSE` exists, no item starts. The file is looked for just before an item starts, never during one and not when there is no item to start, so the item in flight finishes. The supervisor logs `run.paused` once, looks again every 5 seconds while the heartbeats go on, logs `run.unpaused` once when the file is gone, and scans the backlog again. Only the existence of the file counts, and the supervisor never creates or deletes it. The end time and SIGTERM end a hold without a `run.unpaused`.
- Lock file: one supervisor per checkout, since two would corrupt the ledger. `start` creates `.nightshift/supervisor.lock`, `{"pid": <number>, "startedAt": "<ISO 8601 UTC>"}`, with an exclusive write before it touches the run or the ledger. When the file is there and the process of its pid is alive, the start prints the pid, the start time and the path of the lock to standard error, changes nothing and exits with code 75; a file that cannot be read as a lock is treated the same way, and the message says to delete it by hand. When that process is dead, or the pid is the supervisor's own, the lock is taken over and `lock.recovered` is logged once, after `run.started` or `run.resumed`, with the pid and the start time the file had. Liveness is decided by the pid alone (signal 0: only `ESRCH` is dead). The lock is removed when the supervisor ends as it should, at the end time or on SIGTERM, and only while it still holds this pid; a killed supervisor leaves it for the next start to take over. `start --dry-run` and the other commands do not take the lock.

## Durability (the pull-the-plug test)

The process can be killed at any moment with `kill -9` and, when started again, carries on from where it stopped without redoing finished work.

- **Checkpoints:** an `onEvent` saver writes every `workflow.checkpointed` event atomically (`.tmp` then rename) to `.nightshift/checkpoints/<item-id>.json`. On start, an in-flight item is resumed with `runner.resume(...)` from its checkpoint.
- **Ledger:** `.nightshift/ledger.jsonl`, append-only, one line per finished item. An item in the ledger is never run again. A line written before a field existed, such as `changedFiles`, still loads.
- **Idempotent side effects:** the step that was running when the process died runs again on resume, so every external effect is keyed by item id: branch name, worktree path, PR lookup by branch, merge check before merge.
- **Tirion sessions:** the session id of each Tirion run is stored in the checkpoint state, and a resumed `code` step continues that session with `--resume <id>` instead of starting over.
- **Service:** a systemd unit with `Restart=always` starts the supervisor again after a crash.

State lives in `.nightshift/` (git-ignored).

## Tirion as the worker

- Invoked through Omega's CLI subagent support (`createShellSubagentProfile` and `SubagentSupervisor` with a file session store), never by a bare `child_process` call.
- Command shape: `tirion --prompt - --cd <worktree> --format result-json --result-file <path> --prompt-permission-mode fail-on-ask --timeout <seconds>`, plus `--resume <id>` when continuing.
- Subagent `timeoutMs` is set explicitly (default 30 minutes); Omega's default of 2 minutes is too short.
- The model credential is passed to the child explicitly (`secretEnv`), since Omega strips the environment.
- Exit code 75 (provider connection lost) is retried up to 3 times with backoff. Any other non-zero exit is a failed attempt and counts against the revise limit.
- Each run's result file and session export are kept under `.nightshift/tirion/<item-id>/` as evidence, beside the Planner's brief (`brief.md`) and the full findings of a revise round that were too long for its prompt (`round-<round>-findings.txt`).

## Run log

`runs/<run-id>.jsonl`, append-only, one JSON object per line:

`{ "ts": "<ISO 8601 UTC>", "run": "<run-id>", "event": "...", "item": "...", "role": "...", "detail": {...} }`

Events include `run.started`, `run.resumed`, `heartbeat` (every 60 seconds), `item.started`, `step.started`, `step.finished`, `tirion.started`, `tirion.finished`, `pr.opened`, `gate.passed`, `gate.failed`, `pr.merged`, `item.finished`, `human.input.requested`, `run.finished`.

A `step.finished` carries the step, its status and `durationMs`, the time the step ran. The time budget of an item is measured on these durations. The `step.finished` of the `plan` step also carries `brief`, the first 500 characters of the brief (one character being one string unit), and, when the brief's file could not be written, `briefError` with the reason. Both are optional in the schema: the other steps and the lines of an older log have neither.

A `heartbeat` has `beat`, its number in the process, and the item and the step in flight when there are any. During the sleep before a rescan of an empty backlog its `detail` also has `nextScanAt`, the time that sleep ends as an ISO 8601 UTC timestamp: the clock when the sleep began plus the sleep chosen, and never later than the end time. A sleep that lasts to the end time, or into the last start minutes, is followed by no scan.

The `step.finished` of the `verify` step carries `passed`, what the local checks said, and `sha`, the commit they ran on: the head of the worktree when `git status --porcelain` named no file, changed or untracked, just before the checks started. A worktree with changes has no `sha`, and neither has one git could not read. A `gate.passed` and a `gate.failed` carry `sha`, the commit the verdict was measured on (the one SonarQube analysed, or else the one commit the check runs name), and `checks`, the GitHub checks of that reading, each with its `name`, its `state` (`passed`, `failed` or `pending`) and its own `sha`: the `head_sha` of the check run, or the `sha` of the combined status for a commit status, and never the head of the local branch. All of these are optional in the schema: the lines of an older log have none.

A `check.flaky` is the supervisor's (`src/flaky.ts`): a local check or a GitHub check failed and then passed on the same commit while the crew worked on one item. Its `detail` has `check`, the name of the check (`verify` for the local checks, the name of the check run or the context of the commit status on GitHub), `source`, `local` or `github`, and `sha`, the commit both results name.

- Each time the workflow run of an item returns, finished, drained or thrown, the supervisor reads the `verify` and gate lines of that item in the run log, in order. A fail and a later pass of the same check, from the same source and on the same `sha`, is a flaky check. A result without a `sha`, a check that is pending or whose state is not known, a pass before a fail, two commits, and a local check against a GitHub check of the same name are none. Checks that share a name and a commit in one reading of the gate count as one result, failed when one of them failed.
- One `check.flaky` is logged for each item, check, source and commit: a check the log holds a line of is not logged again, so a restart writes no second one. Results are matched within one item and one run log, never across nights.
- Before the line is written the lesson of the check is kept in the memory (see Memory). A memory that fails is logged as `notify.failed` with the kind `flaky-lesson` and changes nothing for the item, the run or its exit code; the `check.flaky` is written all the same.
- The crew only observes: no check is run again for this, and no verdict of `verify` or of the gate changes.

A `budget.exhausted` is the supervisor's, once per run, when the Tirion runs of the shift are used up. Its `detail` has `runs`, the `tirion.started` lines in the log at that moment, and `limit`, the `limits.shiftTirionRuns` it was measured against.

A `run.winding_down` is the supervisor's, once per run, when the last minutes before the end time begin and no new item is taken any more. Its `detail` has `lastStartMinutes`, the `limits.lastStartMinutes` the window was measured with. A run with that limit at 0 has none.

A `source.limit_reached` is the supervisor's, once per source and run, when a scan first leaves an item out because its source has had the items `sourceLimits` allows it in one shift. Its `detail` has `source`, the name of the source, `limit`, the entry of the source in `sourceLimits`, and `taken`, the distinct items of the source the run had taken at that moment. A run without `sourceLimits` has none.

The log is the proof of an unattended run: heartbeats show the process was alive, `run.resumed` marks every restart, and there are no `human.input` answers. The supervisor commits and pushes the log file at the end of the run and every 30 minutes during it.

## Morning report

`reports/<date>.md`, written by the Reporter from the ledger and the run log:

- Headline: items merged, failed, left for a human; hours worked; time on items; Tirion usage of the shift; restarts survived.
- Restarts, directly below the headline and only when the run had any: one line for each `run.resumed`, oldest first, with the time of the last log line before it, the time of the `run.resumed`, the gap between the two, and the item and step in flight. An item is `none` between items, and a step is `unknown` when the log has none for the item. All of it is derived from the run log.
- Per merged item: title, PR link, time taken, Tirion usage, what changed, Sonar gate result.
- Needs a human: each item with the time taken, the Tirion usage, the reason and the last error.
- Time taken is the wall time from `item.started` to `item.finished` in the run log, without the time the process was down between a kill and its `run.resumed`.
- Tirion usage is the number of Tirion runs and their input and output tokens, summed over the result files under `.nightshift/tirion/<item-id>/` (`usage.turn` of each `*.result.json`). The usage of the shift is the sum over the items in the report. A result file that is missing its tokens or cannot be read is left out of the sums and noted on the line.
- Flaky checks, after the items and only when the run log has a `check.flaky`: one line for each, with the name of the check, where it ran (`local` or `github`), the first seven characters of the commit and the item. A line is listed once, and the lines are in the order of their text (`localeCompare`). The list is not part of `reports/<date>.json`.
- Skipped, after the failed items and only when a scan of the shift left a quarantined item out: one line for each such item, its id and its reason, from the `skipped` of the `backlog.scanned` lines of the run log. An item is listed once, with the reason of the last scan that named it, and the lines are in the order of the ids (`localeCompare`). An item that finished in the run all the same, taken off the list before a restart, is in its own section and not here. A skipped item is in no count of the headline and is not among the items that wait for the next shift, so "What the crew would do next" does not name it. A shift that skipped nothing has no such section, and the list is not part of `reports/<date>.json`.
- Quality trend: Sonar issue count and coverage at start and end of the shift.
- Step durations (`src/step-durations.ts`): a table with one row per step name of the shift's run log, in the order the names first appear in it, with the columns Step, Runs, Median, p95 and Slow. A run is one `step.started` of an item and the next `step.finished` of that item with the same step, whatever its status; step names are grouped as the log has them. Its duration is the time between the two lines without the time the process was down in between: the log has no line for a kill, so the downtime runs from the last line before a `run.resumed` to that `run.resumed`. A step that never finished is no run, and neither is one that a kill cut off and the restart started again: only the run that finished is measured, from its own start. The median is the middle duration, or the mean of the two middle ones; the p95 is the duration at the nearest rank, position `ceil(0.95 × n)` counted from 1 in the sorted durations, so a step with one run has the same median and p95. The last column has the word `slow` when the p95 is more than three times the median, compared in milliseconds, and is empty otherwise: exactly three times is not slow. A step name without a finished run has no row, and a shift without any has the line `No step finished.` in place of the table. The table uses the run log of the shift alone, and is not part of `reports/<date>.json`.
- What the crew would do next.

The report is committed to the repo and, if `REPORT_ISSUE=1`, posted as a GitHub issue.

Beside it the Reporter writes `reports/<date>.json` from the same facts, for dashboards: `schemaVersion`, `date`, the headline numbers, and each item with its id, title, outcome, PR, `durationMs` and reason. A value there is none of is `null`, and no key is ever left out. The shape is documented in the README.

## Notifications

When `NOTIFY_WEBHOOK_URL` is set, the supervisor posts a short message to that Slack-compatible webhook, `{"text": "..."}` as JSON:

- when a run starts (`run.started`; a process that resumes a run does not post it again), with the run id and the end time;
- each time an item reaches the ledger as `needs-human`, with its id, its title and the reason;
- when the run ends, after the Reporter and before `run.finished`, with the items merged, failed and left for a human since the run started, as `status` and the report count them, and the path of the report in the crew's checkout (`reports/<date>.md`). A run that is stopped posts no end message.

Each message is one POST with a 5-second time limit, sent once and never retried. A post that throws, runs out of time or is not answered with a 2xx is logged as `notify.failed`, with the kind of the message (`start`, `given-up` or `end`) and the error or the status, and changes nothing for the run or its exit code. The URL is a secret: it is never written to the log, and where an error names it the log has `[webhook]` in its place. With the variable unset or blank nothing is posted and nothing is logged.

An item of the `github-issues` source that reaches the ledger as `needs-human` also gets one comment on its issue (`src/issue-comment.ts`), with or without a webhook. The supervisor writes it after the webhook message, when the workflow has closed the pull request. The comment has the hidden marker `<!-- nightshift:given-up -->` on its first line, then the reason, the revise rounds used, the URL of the closed pull request and the last check or gate findings, all as the ledger entry holds them (`reason`, `reviseRounds`, `pr`, `lastError`). An item that never had a pull request gets the line `No pull request was opened.` in place of the URL. The findings are in a fenced code block whose fence is longer than any run of backticks in them, so nothing in them pings a user or is rendered. Findings of more than 1500 characters (one character being one string unit) are cut to their first 1500 and followed by the line `Findings truncated: the first 1500 of <N> characters are shown.`, `<N>` being their length; shorter ones go in whole, and an item without findings gets the line `No check or gate findings were recorded.` and no block. Before it writes, the supervisor reads the comments of the issue, 100 a page until a page is not full (30 pages at most): when one of them has the marker nothing is written and nothing is edited, so a restart adds no second comment and an issue has one such comment over all nights. Nothing else of the issue is changed, an item of any other source causes no call, and the comment has no setting of its own: it uses `GITHUB_TOKEN` and `target.repo`. The list and the post are sent through the GitHub client like every other call, the post once and never again. A call that throws, runs out of time or is not answered with a 2xx is logged as `notify.failed` with the kind `issue-comment` and an error that names the issue and the item, and changes nothing for the item, the run or its exit code; when the comments cannot be read nothing is posted, since a missing comment is better than a second one.

## Memory

The crew keeps lessons across nights in an Omega `FileMemoryStore` under `.nightshift/memory/`: what failed the gate before and how it was fixed, repo conventions, flaky checks. The Planner recalls them when writing a brief.

Repo conventions are recorded after a merge: the Gatekeeper agent is asked once for the general conventions the merged change followed, such as naming or test layout, and at most two per item are kept, each one line of at most 160 characters, tagged `convention`. A convention the memory already holds, compared without case, spacing and a last full stop, is not kept again. When the model or the memory fails, or the answer is not a JSON array of strings, nothing is kept and the item stays merged.

A flaky check (`check.flaky` in the run log) is kept as a lesson tagged `flaky-check`, beside `lesson` and its source: its text names the check, where it ran, the commit it failed and then passed on, and the item the crew was working on. Its key is the source, the name and the commit, so the memory holds one lesson for a check on a commit however often it is seen.

## Configuration

`nightshift.config.json` for non-secret settings (target repo, Sonar project key and region, end time, limits, enabled sources). Secrets by environment only, listed in `.env.example`:

- `ANTHROPIC_API_KEY` (model for Omega agents and for Tirion)
- `GITHUB_TOKEN` (PRs and merges on the target repo)
- `SONARQUBE_TOKEN`

Model for Omega agents: `OMEGA_MODEL`, default an `anthropic:` model.

`sourceLimits` is an optional key of `nightshift.config.json`: an object that gives, for the name of a source, the most items of that source one shift may take, such as `{ "github-issues": 3 }` (see Supervisor loop). A limit is a whole number of 0 or more, and 0 means the source takes nothing. A source that is left out has no limit, and without the key no source has one. A name that is no source is accepted and limits nothing. A `sourceLimits` that is not an object, and a limit that is negative, a fraction or not a number, make the configuration invalid like any other bad setting, with a problem that names `sourceLimits` or `sourceLimits.<name>`.

The configuration file is found in this order, and the first that names one wins:

1. `--config <path>`, a flag every command takes.
2. `NIGHTSHIFT_CONFIG`, an optional environment variable that is not a secret. Unset, empty or only blank space, it names no file.
3. `nightshift.config.json` in the working directory.

A relative path of the flag or of the variable is resolved against the working directory. A file named by the flag or the variable that does not exist is an error that names its path, with a non-zero exit code: the default file is never read in its place.

A relative `target.path` is resolved against the directory of the configuration file that was loaded, and an absolute one is used as it is. With the default file that directory is the working directory. Only `target.path` follows the configuration file: `.nightshift/`, `runs/` and `reports/` stay in the working directory.

Optional: `NOTIFY_WEBHOOK_URL`, the webhook of the notifications. It is not one of the credentials `doctor` checks.

## CLI

`npm run nightshift -- <command> [--config <path>]`:

Every command takes `--config <path>`, before or after its name and beside its own flags; see Configuration for the file it names. It is parsed once, before the command is chosen, so a command that reads no configuration takes it too and does not open the file. Only the form with a space is the flag. `--config` without a path after it (the end of the line, a blank argument or another flag) or given twice prints the usage on standard error and exits with 2. A command that reads the configuration exits with 78 for a named file that does not exist; for `doctor` it is a failed check, like any unusable configuration.

- `start`: run the supervisor until the end time. With `--dry-run`: scan the backlog, print the items it would take in order, each with its source and priority, and exit 0 without calling the model or Tirion and without writing the ledger or a run log.
- `status`: current item, step, counts, last heartbeat. With `--json`: one JSON object with the run id, end time, current item and step, counts by outcome and last heartbeat time.
- `report`: write the morning report now.
- `scout`: print the backlog and exit.
- `doctor`: check the machine before a shift without changing anything: Node.js version, `git` and `tirion` on the `PATH`, the three credentials, read access to the GitHub repository and the SonarQube project, and a clean target checkout. One line per check, non-zero exit when one fails.
- `config [--json]`: print the configuration in effect, the settings of `nightshift.config.json` with the defaults applied, and which credentials are set. It reads the file and the environment and nothing else: no network, no file written, no credential needed.
  - A setting is named by its dotted key, such as `limits.reviseRounds`, and the settings are in alphabetical order. Each is marked `file` when the file has its key, also with the value of the default, and `default` otherwise. A list such as `sources` is one setting. `sonar.organization`, `sourceWeights` and `sourceLimits` have no default and are printed only when the file has them.
  - The credentials are `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, `SONARQUBE_TOKEN` and `NOTIFY_WEBHOOK_URL`, each `present` when the variable is set to more than blank space and `missing` otherwise. A value from the environment is never printed, and a missing credential is not a problem of the configuration.
  - Text: one line per setting on standard output, `key = value (file|default)`, a value that is not text as JSON, then one line per credential, `NAME: present|missing`. An invalid configuration prints no setting: one problem per line on standard error, and the credential lines on standard output.
  - `--json`: one JSON object on standard output and nothing else, valid or not: `{ "valid": boolean, "problems": string[], "values": { "<key>": { "value": …, "source": "file" | "default" } }, "credentials": { "<NAME>": "present" | "missing" } }`. `values` is `{}` when the configuration is invalid.
  - Exit 0 for a valid configuration. Exit 78 for an invalid one, by the rules every other command loads it with, a missing file and a file that is not JSON included; every problem is listed, not only the first.
- `history`: list the past runs from every `runs/*.jsonl`, in the order of the file names: one line per run with the run id, the times of its first and last log line, hours alive, restarts, and items merged, failed and left for a human. With `--json`: one JSON array with the keys `runId`, `startedAt`, `endedAt`, `hoursAlive`, `restarts`, `merged`, `failed`, `needsHuman`. A last line cut short by a kill is left out; any other line that is not JSON is an error naming the file and the line, and exit 1.
- `verify-log <file>`: check every line of a run log against the schema of its events (`src/runlog-schema.ts`: name, required fields, shape of `detail`). A line is bad when it is blank, not a JSON object, of an unknown event, or has a field that is missing or of the wrong type; fields the schema does not name are allowed, and so is the one newline that ends the file. Prints the first 10 bad lines as `line <n>: <reason>` and the total, and exits 1; exit 1 too when the file cannot be read, and exit 2, with the usage on standard error, when the file is not named.
- `dashboard --port <n>`: serve the status of the run with `node:http` on `127.0.0.1` until SIGTERM or SIGINT, reading what is on disk at every request and never writing. `GET /` is one HTML page, script and style inline, that fetches `GET /api/status` every 5 seconds; that route is one JSON object with the keys `run`, `item`, `step`, `counts` (the ledger by outcome), `events` (the last 50 lines of the run's log) and `ledger`. Without a run in progress `run`, `item` and `step` are `null` and `events` is empty. Any other path is a 404, any other method a 405. The port is required, 1 to 65535; without one the usage is printed, no server starts and the exit code is 2.
- `timeline <run-log> --out <file.html>`: write a run log as one self-contained HTML page, with all CSS in one inline style block, no script and nothing loaded from the network. One row per item, in the order the items first appear, labelled with its id and title. A row has one coloured segment for each run of the `plan`, `code`, `verify`, `gate` and `merge` steps, from its `step.started` to its `step.finished`, placed in proportion on one time axis from the first line of the log to the last; the other steps are not shown. A step without a `step.finished` ends at the last line before the `run.resumed` that follows it, or at the last line of the log, and is marked as not finished. Each `run.resumed` is a marker at its time. Everything is derived from the run log, times are in UTC and the page states no time of its own, so the same log gives the same bytes. A line that is not JSON is left out, as the crew reads its log. A log without an item gives a page that says so, exit 0. The file `--out` names is overwritten. Nothing is written when the log or `--out` is not named, which is exit 2 with the usage on standard error, or when the log cannot be read, which is exit 1.
- `memory list [--tag <t>] [--json]` and `memory prune --older-than <days> [--dry-run]`: list the lessons under `.nightshift/memory/`, or remove the old ones. They need no credential and no configuration.
  - `list` prints one line per lesson, oldest first: its id, the day it was written (`YYYY-MM-DD`, UTC; `undated` when the stored date cannot be read), its tags joined by commas, and the first line of its text, whole. `--tag` keeps the lessons that carry exactly that tag. `--json` prints one JSON array in place of the lines, each lesson with the keys `id`, `date` (as stored), `tags` and `firstLine`; `[]` when there is none. Without a lesson the text output is empty.
  - `prune` removes the lessons written more than `<days>` times 24 hours ago and prints `Removed`, the id, the day and the first line of each, then how many there were. A lesson exactly that old is kept, and so is one whose date cannot be read. `--older-than` is required and is a whole number above zero. With `--dry-run` the same lessons are printed as `Would remove`, the last line says it was a dry run, and nothing is removed.
  - Exit 0 when the command ran, also with nothing to list or to prune. Exit 2, with the usage on standard error and nothing removed, for a missing or unknown subcommand, a flag that is not the subcommand's or is given twice, and a missing or bad `--older-than`.
- `quarantine add <item-id> --reason <text>`, `quarantine remove <item-id>` and `quarantine list`: change or print the quarantine list, `.nightshift/quarantine.json` in the checkout (see Supervisor loop). They need no credential, no configuration, no running supervisor and no lock.
  - `add` puts the item on the list with its reason, creating the file and `.nightshift/` when they are missing, and prints `Quarantined <item-id>.`. The reason is kept on one line: each run of white space in it becomes one space. An item that is already on the list is an error and keeps its reason.
  - `remove` takes the item off the list and prints `Removed <item-id> from the quarantine list.`. An item that is not on the list is an error. Removing the last entry leaves an empty array.
  - `list` prints one line per entry on standard output, the id, a tab and the reason, in the order of the ids; for an empty or a missing list the one line is `No quarantined items.`. It only reads.
  - Exit 0 when the command did what it was asked, `list` of an empty list included. Exit 1, with the file as it was, for everything else: the usage on standard error for a missing or unknown subcommand, a missing or blank item id, more than one id, a missing or blank `--reason` for `add`, `--reason` for `remove` or `list`, `--reason` twice and any other flag; one line that says why for an item that is already on the list, one that is not on it, and a list that cannot be read, which is never overwritten.
- `cleanup-branches [--dry-run]`: delete the remote branches of the crew that stayed behind on the target repository, and print one line per branch. It needs `GITHUB_TOKEN` and the configuration, no other credential, no running supervisor and no lock, and it touches no local branch, no worktree and no file.
  - Only a branch whose name starts with exactly `night/` is looked at. It is deleted when it has at least one pull request from that branch of the repository itself and every one of them is closed; a merged pull request is closed. A branch with an open pull request is kept, since GitHub would close that pull request, and so is a branch without any pull request, which may be work in flight.
  - The branches are listed 100 a page until a page is not full (30 pages at most), and so are the pull requests of each branch, in every state. Everything is read before anything is deleted: when a list cannot be read the command fails with exit 1 and has deleted nothing.
  - Each delete is the one of the supervisor (`deleteRemoteBranch`): sent once, and a 404 or a 422 is a branch that is already gone. A delete that failed does not stop the ones after it.
  - One line per branch on standard output, in the order of the names (`localeCompare`): `<branch>: deleted`, `<branch>: already gone`, `<branch>: kept (open pull request #<n>)`, `<branch>: kept (no pull request)` or `<branch>: failed (<reason>)`. Without a branch of the crew the one line is `No remote branch starts with night/.`.
  - With `--dry-run` only the lists are read, no delete is sent, and a branch that would be deleted is printed as `<branch>: would delete`.
  - Exit 0 unless a delete failed, also with nothing to delete; exit 1 when at least one delete failed.
- `completion bash|zsh`: print the completion script of that shell on standard output, and nothing else, then exit 0. It only prints: nothing is installed and no file is written, and it needs no credential, no configuration and no network.
  - Both scripts are written from the command table the CLI chooses a command with (`COMMAND_TABLE` in `src/cli.ts`), so a command or a flag added there is in both. They complete a command named `nightshift`: the commands in the first position, then the flags of the command that was named and `--config`. A flag is offered to a word that starts with `-`; a value of a flag and any other argument are left to the shell's completion of files.
  - Each script is one to source. bash: `source <(npm run --silent nightshift -- completion bash)`. zsh, after `compinit`: `source <(npm run --silent nightshift -- completion zsh)`. `--silent` keeps the banner of `npm run` out of the script.
  - Exit 2, with the usage on standard error and nothing on standard output, without a shell, with one that is not `bash` or `zsh`, or with anything after it.
- `help`, `--help` or `-h` in place of a command: print the usage of the program on standard output and exit 0: every command with its summary, and `--config` with its default.
  - `help <command>`, and `--help` or `-h` anywhere after the name of a command, print the usage of that command on standard output and exit 0, and nothing of the command runs: its synopsis, its summary, its flags and `--config`, each with its description and with its default when it has one, and one example. Both forms print the same text.
  - Every usage is written by `src/usage.ts` from the command table (`COMMAND_TABLE` in `src/cli.ts`), the one the completion scripts are written from, so a command or a flag added there is in the usage too.
  - A word that is not a command, also after `help` or before `--help`, exits with 2 and prints on standard error `unknown command: <word>`, then `Did you mean "<command>"?` when a command is within an edit distance of 2 of the word (the nearest one, and the first of the table among equals), then the usage of the program. A line without a command, and a command with arguments it does not take, print the usage of the program on standard error and exit with 2.

## Repository layout

```
src/
  supervisor.ts        loop, signals, end time
  budget.ts            the Tirion runs of a shift, counted in the run log, against their limit
  source-limits.ts     the items a shift took of each source, counted in the run log, against sourceLimits
  pause.ts             the pause file and the hold between items
  quarantine.ts        the list of the items the crew must not take, and the quarantine command
  supervisor-lock.ts   the lock file that keeps a second supervisor off the checkout
  workflow.ts          the task workflow
  rebase.ts            the rebase of an item's branch onto the latest origin/main
  changed-coverage.ts  the coverage of the lines a branch changed, the second condition of the gate
  checkpoint.ts        atomic checkpoint saver and loader
  ledger.ts            append-only ledger
  similar-items.ts     the merged items with a title like a new item's, for the Planner
  runlog.ts            JSONL run log and heartbeat
  runlog-schema.ts     the events of the run log and the check of one line
  flaky.ts             the checks that failed and then passed on the same commit, from the run log
  notify.ts            the messages posted to the notification webhook
  issue-comment.ts     the comment on the GitHub issue of an item left for a human
  branches.ts          the delete of an item's remote branch, and cleanup-branches
  roles/               planner, gatekeeper, reporter agent specs
  scout/               one file per work source
  tirion.ts            Tirion subagent profile and result parsing
  sonar.ts             SonarQube REST client
  github.ts            PR open, checks, merge
  config.ts
  cli.ts
test/                  mirrors src/
deploy/nightshift.service
runs/  reports/  docs/
```

## Quality bar

- Every module is unit-tested with fakes for git, GitHub, SonarQube, Tirion and the model. A kill-and-resume test kills a workflow mid-step and asserts that finished steps are not repeated and the ledger has exactly one entry per item.
- `npm run check` is green; coverage is reported to SonarQube; the quality gate passes on `main`.
- GitHub Actions workflow runs `npm run check` on every PR and push to `main`.

## Build order

1. Project skeleton, tooling, CI, config, run log, ledger, checkpoint saver, with tests.
2. Tirion subagent wrapper and the task workflow, with the kill-and-resume test.
3. GitHub and SonarQube clients, Gatekeeper.
4. Scout sources.
5. Supervisor, CLI, systemd unit.
6. Reporter, memory, README.

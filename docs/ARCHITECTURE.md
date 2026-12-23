# Night Shift Crew: architecture of one task

This page follows one backlog item from the moment the supervisor takes it to its line in the ledger. It describes the code in `src/workflow.ts` and `src/supervisor.ts`, and names the functions so that each claim can be checked. What the crew is for is in [SPEC.md](SPEC.md).

## One item, start to ledger

The diagram shows an item that has no checkpoint and is not in the ledger. The label of the loop and those of the `opt` and `alt` blocks are the conditions on the workflow edges in `defineTaskWorkflow` and the round check in `reviseStep`.

```mermaid
sequenceDiagram
    participant S as Supervisor
    participant W as Task workflow
    participant P as Planner
    participant C as Coder (Tirion)
    participant G as Gatekeeper
    participant K as Checkpoint store
    participant L as Ledger

    S->>L: has(item id) for each scanned item
    L-->>S: false, the item is pending
    S->>W: runItem(item, drain)
    W->>L: get(item id)
    L-->>W: no entry
    W->>K: load(item id)
    K-->>W: no checkpoint, start at plan
    W->>P: plan
    P-->>W: brief
    W->>K: save checkpoint, next is code
    loop Revise loop, until gate returns green or revise returns exhausted (round above reviseRounds)
        W->>C: code, with the brief or the revise feedback
        C-->>W: ok, sessionId, summary
        W->>K: save checkpoint, next is verify or revise
        opt code returned ok
            W->>G: verify
            G-->>W: passed, output
            W->>K: save checkpoint, next is open_pr or revise
        end
        opt verify passed
            W->>G: open_pr
            G-->>W: pull request number and url
            W->>K: save checkpoint, next is gate
            W->>G: gate
            G-->>W: green, summary, findings
            W->>K: save checkpoint, next is merge or revise
        end
        opt code not ok, verify not passed or gate not green
            W->>G: revise
            alt round at most reviseRounds
                G-->>W: round, cause, feedback, exhausted false
                W->>K: save checkpoint, next is code
            else round above reviseRounds
                Note over G: giveUp closes the pull request and labels the item needs-human
                G-->>W: round, cause, feedback, reason, exhausted true
                W->>K: save checkpoint, next is record
            end
        end
    end
    opt gate returned green
        W->>G: merge
        G-->>W: merged, or the reason it was not
        W->>K: save checkpoint, next is record
    end
    W->>L: record, appends merged, needs-human or failed
    L-->>W: entry
    W->>K: save checkpoint, no next step
    W->>K: save checkpoint, phase finished
    W->>K: remove(item id)
    W-->>S: finished, with the ledger entry
```

### Who is who

| Participant | In the code |
| --- | --- |
| Supervisor | `Supervisor` in `src/supervisor.ts`. `#next` scans the backlog and `pendingItems` drops every item the ledger has; `#runOne` calls `runItem`, which runs `runTask`. |
| Task workflow | `runTask` in `src/workflow.ts`, which runs the graph of `defineTaskWorkflow` (`TASK_WORKFLOW_ID`, steps `TASK_STEPS`) on Omega's `AgentWorkflowRunner`. |
| Planner | The `plan` step, the only `agentStep`. Every other step is a `toolStep` whose body is in `src/steps.ts`. |
| Coder (Tirion) | The `code` step, `codeStep`: `deps.workspace.prepare`, then `deps.coder.run`. |
| Gatekeeper | The steps `STEP_ROLES` gives to `gatekeeper`: `verify` (`verifyStep`, which calls `deps.workspace.check`), `open_pr`, `gate`, `merge` and `revise`. |
| Checkpoint store | `CheckpointStore` in `src/checkpoint.ts`: one file per item in flight, `.nightshift/checkpoints/<item-id>.json`. |
| Ledger | `Ledger` in `src/ledger.ts`: `.nightshift/ledger.jsonl`, one line per finished item. |

### The revise loop

Three fallback edges lead to `revise`: from `code` when `ok` is not true, from `verify` when `passed` is not true, and from `gate` when `green` is not true. `reviseStep` adds one to the round of its previous output and names the cause (`tirion`, `check` or `gate`) with that step's feedback.

- **Round at most `deps.reviseRounds`** (`limits.reviseRounds`, 3 in `DEFAULT_LIMITS` of `src/config.ts`): it returns `exhausted: false`, and the loop edge `workflowLoopEdge("revise", "code", ...)` sends the item back to `code` with the feedback. `codeStep` continues the Tirion session of the last finished run (`sessionId`, passed as `resume`). Feedback longer than `limits.findingsMaxChars` is cut for the prompt by `findingsForPrompt` in `src/findings-cap.ts`, which keeps the full text in `.nightshift/tirion/<item-id>/round-<round>-findings.txt`.
- **Round above the limit**: it calls `giveUp`, which calls `deps.gatekeeper.giveUp` to close the pull request when there is one and label the item `needs-human`, and returns `exhausted: true` with the reason `Not green after <n> revise rounds: <cause>`. The edge to `record` has that condition, and `recordStep` writes the outcome `needs-human` with the reason, the last feedback as `lastError` and `reviseRounds` capped at the limit.

The loop ends one of two ways: `gate` returns `green: true` and the item goes to `merge`, or `revise` returns `exhausted: true`. With the default limit `code` runs at most four times. The loop edge also carries `until: exhausted` and `maxPasses: deps.reviseRounds + 1`.

### The time budget

An item has `limits.itemMinutes` of work (90 in `DEFAULT_LIMITS`). `stepLogger` in `src/workflow.ts` writes each `step.finished` with `durationMs`, the time between the start and the end Omega recorded for the step (`stepDuration`). `activeMinutes` in `src/duration.ts` sums those durations for one item. It never reads the time between two lines, so the time between steps and the time the process was down count for nothing, and a step that was started and never finished, or a line without a duration, counts as zero.

`overBudget` in `src/steps.ts` reads the run log anew and is true when that sum is greater than the budget. It is asked in four places, each before work starts:

- **`runTask`, before `plan`**, for an item without a checkpoint: `leaveOutOfTime` gives the item up and writes its ledger entry, and no step runs.
- **`codeStep` and `gateStep`**: the step returns `ok: false` or `green: false` without calling Tirion or the Gatekeeper, and the fallback edge takes the item to `revise`.
- **`reviseStep`**: it calls the same `giveUp` as after the last round, with the reason `time budget exceeded`, and returns `exhausted: true`. It counts no new round and names no cause, so `recordStep` keeps no lesson for the item.

A step that is running is never stopped, and `verify`, `open_pr` and `merge` are not checked: an item can pass its budget by the step in flight and the short steps up to the next check, and a pull request whose gate is green is still merged.

### Where checkpoints are written

One place writes checkpoints. `openSession` in `src/workflow.ts` passes `options.checkpoints.saver(item.id, input)` to the runner as `onEvent`, and the saver runs before the step logger. It writes the file on every `workflow.checkpointed` event of the run. Omega 1.9.0 emits one after each step that finished, with the steps to run next in `nextNodeIds`, and one more with the phase `finished` after the last step. So there is no checkpoint before `plan` has finished, and each `save checkpoint` arrow in the diagram is one of these events. `test/kill-resume.test.ts` asserts that a kill during `plan` leaves no checkpoint and a kill during any later step leaves one.

`src/supervisor.ts` writes no checkpoint. It lists them (`checkpoints.items()`), reads the item out of one (`checkpoints.load(id)?.input`) and removes them. A checkpoint is removed in four places: `finish`, once the item has its ledger entry; the start of `runTask`, when the ledger already has the item; `#inFlight`, for a checkpoint of an item in the ledger or one that cannot be read; and `#crashed`.

### Where the ledger is written

`recordStep` appends the entry of every item that reaches `record`: `merged`, `needs-human`, or `failed` when `merge` did not merge. Two paths that the diagram leaves out write a `failed` entry without `record`: `recordFailure` in `runTask`, when a step threw or the run hit a limit such as `maxSupersteps`, and `#crashed` in the supervisor, when `runItem` itself threw. `leaveOutOfTime` writes a `needs-human` entry for an item whose time is up before `plan`. `Ledger.record` writes nothing for an item that already has an entry.

A third path writes no entry: when the supervisor's drain signal fires (the end time or a stop request), the step in flight finishes, its checkpoint stays, `runTask` returns `interrupted` and the next start resumes the item.

## What happens on `kill -9` and restart

A killed process flushes nothing, so the next one has what was on disk: the ledger, the checkpoint files and the run log. What it finds depends on when the kill came.

- **During `plan`.** The item has no checkpoint and no ledger entry. A later scan (`#next`) returns it again and `runTask` starts it at `plan`, with `resumed: false`.
- **During any later step.** The checkpoint holds the outputs of the finished steps and names the killed step in `nextNodeIds`. `writeFileAtomic` writes a `.tmp` file and renames it over the old one, so the file is the previous checkpoint or the new one, never half of one.
- **After the ledger append, before `finish` removed the checkpoint.** The item is done. `#inFlight` sees `ledger.has(id)`, deletes the checkpoint and does not run the item. Its worktree and branch can stay behind: `release` is called only from `runTask`, which does not run for this item.

On restart `Supervisor.run` logs `run.resumed` when its `resumed` option is set, then calls `#resumeInFlight` before it takes new work:

1. `checkpoints.items()` lists the ids that have a checkpoint file.
2. `#inFlight(id)` rebuilds the item from the workflow input saved with the checkpoint. A file that cannot be read, or whose input is not that item, is deleted, and the item starts again at `plan` when a scan finds it.
3. `#runOne` calls `runTask`, which loads the checkpoint, logs `item.started` with `resumed: true` and calls `runner.resume(...)` in `resume`.

**Resumed and redone.** Finished steps do not run again: their outputs come from the checkpoint. The step that was in flight runs again from its start, because the runner is opened with `journal: false`, and every step is written to be safe to repeat. A repeated `code` step passes the `sessionId` of the last finished `code` step, when there is one, as `resume`. A checkpoint of an older graph (`WorkflowGraphChangedError`) or one with the phase `finished` cannot be continued, and the item runs again from `plan`.

**Lost.** The output of the step in flight, which was never checkpointed, and its `step.finished` line in the run log. The supervisor's counters (`#items`, `#failures`, `#publishedAt`) start again, so `run.finished` counts only the items of the last process.

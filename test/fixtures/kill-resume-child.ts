/**
 * Runs the workflow of one item on fakes whose state is on disk, and kills its own process with
 * SIGKILL in the middle of a step: after the step's side effect, before its checkpoint.
 *
 * Usage: node kill-resume-child.ts <state dir> <step>:<occurrence>|none [<world script JSON>]
 */
import { join } from "node:path";
import { Ledger, type LedgerEntry, type LedgerRecord } from "../../src/ledger.ts";
import { runTask } from "../../src/workflow.ts";
import { taskFixture, type WorldHook } from "../fakes.ts";
import { fakeClock } from "../helpers.ts";

const [dir, killAt = "none", script = "{}"] = process.argv.slice(2);
if (!dir) throw new Error("A state directory is required");
const [killStep, killOccurrence = "1"] = killAt.split(":");

const hook: WorldHook = (step, phase, occurrence) => {
  if (step !== killStep || phase !== "effect" || occurrence !== Number(killOccurrence)) return;
  process.kill(process.pid, "SIGKILL");
  throw new Error("The process survived SIGKILL");
};

/** The real ledger, with a chance to die right after the entry is on disk. */
class KillableLedger extends Ledger {
  override record(record: LedgerRecord): LedgerEntry {
    const entry = super.record(record);
    hook("record", "effect", 1);
    return entry;
  }
}

const ledger = new KillableLedger({ path: join(dir, "ledger.jsonl"), now: fakeClock() });
const fixture = taskFixture(dir, { script: JSON.parse(script), hook, ledger });
const result = await runTask(fixture.options);
process.stdout.write(JSON.stringify(result));

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BacklogItem } from "../src/item.ts";
import type { RunLogEntry } from "../src/runlog.ts";
import {
  applySourceLimits,
  atLimit,
  limitLogged,
  takenCount,
  takenItems,
} from "../src/source-limits.ts";

const RUN = "night-test";
const OTHER_RUN = "night-earlier";
const TS = "2026-12-22T20:00:00.000Z";

/** The `item.started` of an item of a source, as the workflow writes it. */
function started(id: string, source: string, run = RUN): RunLogEntry {
  return {
    ts: TS,
    run,
    event: "item.started",
    item: id,
    role: "supervisor",
    detail: { source, title: `Do ${id}`, resumed: false },
  };
}

/** The `source.limit_reached` of a source, as the supervisor writes it. */
function reached(source: string, run = RUN): RunLogEntry {
  return {
    ts: TS,
    run,
    event: "source.limit_reached",
    role: "supervisor",
    detail: { source, limit: 1, taken: 1 },
  };
}

function item(id: string, source: string): BacklogItem {
  return { id, source, title: `Do ${id}`, detail: "", priority: 2 };
}

/** The count of each source that has taken an item, as a plain object. */
function countsOf(entries: readonly RunLogEntry[], run = RUN): Record<string, number> {
  const taken = takenItems(entries, run);
  return Object.fromEntries([...taken.keys()].map((source) => [source, takenCount(taken, source)]));
}

test("an empty log has taken nothing from any source", () => {
  assert.deepEqual(countsOf([]), {});
  assert.equal(takenCount(takenItems([], RUN), "todo"), 0);
});

test("the items taken are counted by the source of each", () => {
  const entries = [started("a", "todo"), started("b", "sonar"), started("c", "todo")];

  assert.deepEqual(countsOf(entries), { todo: 2, sonar: 1 });
  assert.equal(takenCount(takenItems(entries, RUN), "coverage"), 0);
});

test("the items of another shift are not counted", () => {
  const entries = [started("a", "todo", OTHER_RUN), started("b", "todo"), started("c", "todo")];

  assert.deepEqual(countsOf(entries), { todo: 2 });
  assert.deepEqual(countsOf(entries, OTHER_RUN), { todo: 1 });
  assert.deepEqual(countsOf(entries, "night-none"), {});
});

test("an item that was started twice, as after a restart, counts once", () => {
  const resumed: RunLogEntry = {
    ...started("a", "todo"),
    detail: { source: "todo", title: "Do a", resumed: true },
  };

  assert.deepEqual(countsOf([started("a", "todo"), resumed, started("b", "todo")]), { todo: 2 });
});

test("only an item.started that names its item and its source is an item taken", () => {
  const finished: RunLogEntry = { ...started("a", "todo"), event: "item.finished" };
  const { item: _item, ...withoutItem } = started("b", "todo");
  const { detail: _detail, ...withoutDetail } = started("c", "todo");
  const badSource: RunLogEntry = { ...started("d", "todo"), detail: { source: 7 } };

  assert.deepEqual(countsOf([finished, withoutItem, withoutDetail, badSource]), {});
  assert.deepEqual(countsOf([finished, started("e", "todo"), withoutDetail]), { todo: 1 });
});

test("a source that sourceLimits does not name is never at its limit", () => {
  const taken = takenItems([started("a", "todo"), started("b", "todo")], RUN);

  assert.equal(atLimit({}, taken, "todo"), false);
  assert.equal(atLimit({ sonar: 1 }, taken, "todo"), false);
  // A name every object has is no entry of the limits.
  assert.equal(atLimit({ todo: 5 }, taken, "toString"), false);
  assert.equal(atLimit({ todo: 5 }, taken, "constructor"), false);
});

test("a source is at its limit once that many items are taken, and not one below", () => {
  const limits = { todo: 3 };
  const two = [started("a", "todo"), started("b", "todo")];
  const three = [...two, started("c", "todo")];
  const four = [...three, started("d", "todo")];

  assert.equal(atLimit(limits, takenItems([], RUN), "todo"), false);
  assert.equal(atLimit(limits, takenItems(two, RUN), "todo"), false);
  assert.equal(atLimit(limits, takenItems(three, RUN), "todo"), true);
  assert.equal(atLimit(limits, takenItems(four, RUN), "todo"), true);
  // The items of another source and of another shift do not bring it there.
  const others = [...two, started("x", "sonar"), started("y", "todo", OTHER_RUN)];
  assert.equal(atLimit(limits, takenItems(others, RUN), "todo"), false);
});

test("a limit of 0 is reached before the first item", () => {
  assert.equal(atLimit({ todo: 0 }, takenItems([], RUN), "todo"), true);
  assert.equal(atLimit({ todo: 0 }, takenItems([], RUN), "sonar"), false);
});

test("the limit counts as logged only when the shift holds source.limit_reached for the source", () => {
  const entries = [started("a", "todo"), reached("todo")];

  assert.equal(limitLogged([], RUN, "todo"), false);
  assert.equal(limitLogged([started("a", "todo")], RUN, "todo"), false);
  assert.equal(limitLogged(entries, RUN, "todo"), true);
  assert.equal(limitLogged(entries, RUN, "sonar"), false);
  assert.equal(limitLogged([reached("todo", OTHER_RUN)], RUN, "todo"), false);
  assert.equal(limitLogged([reached("sonar"), reached("todo")], RUN, "todo"), true);
});

test("without limits every item stays, in its order, and no source is named", () => {
  const items = [item("b", "todo"), item("a", "sonar"), item("c", "todo")];

  assert.deepEqual(applySourceLimits(items, {}, [started("x", "todo")], RUN), {
    open: items,
    reached: [],
  });
  assert.deepEqual(applySourceLimits([], { todo: 0 }, [], RUN), { open: [], reached: [] });
});

test("the items of a source at its limit are left out, and the other sources are served", () => {
  const items = [item("b", "todo"), item("s", "sonar"), item("c", "todo"), item("d", "coverage")];
  const entries = [started("a", "todo"), started("r", "sonar")];

  assert.deepEqual(applySourceLimits(items, { todo: 1, sonar: 2 }, entries, RUN), {
    open: [item("s", "sonar"), item("d", "coverage")],
    // Once for the source, however many of its items the scan holds.
    reached: [{ source: "todo", limit: 1, taken: 1 }],
  });
});

test("a source below its limit keeps all its items: the next scan counts again", () => {
  const items = [item("b", "todo"), item("c", "todo"), item("d", "todo")];

  assert.deepEqual(applySourceLimits(items, { todo: 2 }, [started("a", "todo")], RUN), {
    open: items,
    reached: [],
  });
});

test("every source at its limit is named, in the order of its first item", () => {
  const items = [item("t", "todo"), item("s", "sonar"), item("u", "todo"), item("c", "coverage")];
  const entries = [started("a", "sonar"), started("b", "sonar")];

  assert.deepEqual(applySourceLimits(items, { sonar: 2, todo: 0, coverage: 0 }, entries, RUN), {
    open: [],
    reached: [
      { source: "todo", limit: 0, taken: 0 },
      { source: "sonar", limit: 2, taken: 2 },
      { source: "coverage", limit: 0, taken: 0 },
    ],
  });
});

test("a source whose limit is in the log of the shift is left out and not named again", () => {
  const items = [item("b", "todo"), item("s", "sonar")];
  const limits = { todo: 1, sonar: 0 };
  const entries = [started("a", "todo"), reached("todo")];

  assert.deepEqual(applySourceLimits(items, limits, entries, RUN), {
    open: [],
    reached: [{ source: "sonar", limit: 0, taken: 0 }],
  });
  // The line of another shift is not the line of this one.
  const earlier = [started("a", "todo"), reached("todo", OTHER_RUN), reached("sonar")];
  assert.deepEqual(applySourceLimits(items, limits, earlier, RUN), {
    open: [],
    reached: [{ source: "todo", limit: 1, taken: 1 }],
  });
});

test("a source at its limit with no item in the scan is not named", () => {
  const entries = [started("a", "todo")];

  assert.deepEqual(applySourceLimits([item("s", "sonar")], { todo: 1 }, entries, RUN), {
    open: [item("s", "sonar")],
    reached: [],
  });
});

test("an item the shift has taken before is not held back: it adds nothing to the count", () => {
  const items = [item("a", "todo"), item("b", "todo")];
  const entries = [started("a", "todo")];

  assert.deepEqual(applySourceLimits(items, { todo: 1 }, entries, RUN), {
    open: [item("a", "todo")],
    reached: [{ source: "todo", limit: 1, taken: 1 }],
  });
  // The same id from another source is another item.
  assert.deepEqual(applySourceLimits([item("a", "sonar")], { sonar: 0 }, entries, RUN), {
    open: [],
    reached: [{ source: "sonar", limit: 0, taken: 0 }],
  });
});

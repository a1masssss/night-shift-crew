import assert from "node:assert/strict";
import { test } from "node:test";
import { PHASES, type Timeline } from "../src/timeline.ts";
import { escapeHtml, NO_ITEMS, renderTimelineHtml } from "../src/timeline-html.ts";

const T0 = Date.parse("2026-12-22T20:00:00.000Z");
const MINUTE = 60_000;

/** The time `minutes` after the start of the run, in milliseconds. */
function ms(minutes: number): number {
  return T0 + minutes * MINUTE;
}

/** How many times the text is in the page. */
function count(page: string, text: string): number {
  return page.split(text).length - 1;
}

/** Two items over 100 minutes, one of them cut by the one restart. */
const TIMELINE: Timeline = {
  runId: "night-test",
  axis: { start: ms(0), end: ms(100) },
  rows: [
    {
      item: "todo-1",
      title: "Fix the parser",
      segments: [
        { phase: "plan", start: ms(0), end: ms(10), open: false },
        { phase: "code", start: ms(25), end: ms(50), open: true },
        { phase: "code", start: ms(60), end: ms(70), open: false },
        { phase: "verify", start: ms(70), end: ms(72), open: false },
        { phase: "gate", start: ms(75), end: ms(90), open: false },
        { phase: "merge", start: ms(90), end: ms(91), open: false },
      ],
    },
    { item: "todo-2", title: undefined, segments: [] },
  ],
  restarts: [{ at: ms(55) }],
};

const EMPTY: Timeline = { runId: undefined, axis: undefined, rows: [], restarts: [] };

test("the page has one row per item, one segment per run of a phase and one marker per restart", () => {
  const page = renderTimelineHtml(TIMELINE);

  assert.equal(count(page, '<div class="row item">'), 2);
  assert.equal(count(page, "<rect "), 6);
  assert.equal(count(page, '<rect class="seg phase-plan"'), 1);
  assert.equal(count(page, '<rect class="seg phase-code'), 2);
  assert.equal(count(page, '<rect class="seg phase-code open"'), 1);
  assert.equal(count(page, '<rect class="seg phase-verify"'), 1);
  assert.equal(count(page, '<rect class="seg phase-gate"'), 1);
  assert.equal(count(page, '<rect class="seg phase-merge"'), 1);
  assert.equal(count(page, '<line class="restart"'), 1);
  assert.ok(!page.includes(NO_ITEMS));
});

test("a row is labelled with the id of its item, and with the title when the log has one", () => {
  const page = renderTimelineHtml(TIMELINE);

  assert.ok(
    page.includes(
      '<span class="item-id">todo-1</span><span class="item-title">Fix the parser</span>',
    ),
  );
  assert.ok(page.includes('<div class="label"><span class="item-id">todo-2</span></div>'));
  assert.ok(page.indexOf("todo-1") < page.indexOf("todo-2"));
});

test("a segment and a marker stand where their times are on the one axis", () => {
  const page = renderTimelineHtml(TIMELINE);

  assert.ok(page.includes('<rect class="seg phase-plan" x="0.000%" y="15%" width="10.000%"'));
  assert.ok(page.includes('<rect class="seg phase-code open" x="25.000%" y="15%" width="25.000%"'));
  assert.ok(page.includes('<rect class="seg phase-merge" x="90.000%" y="15%" width="1.000%"'));
  assert.ok(page.includes('<line class="restart" x1="55.000%" y1="0" x2="55.000%" y2="100%">'));
  assert.ok(page.includes("<span>2026-12-22T20:00:00Z</span><span>2026-12-22T21:40:00Z</span>"));
});

test("times are stated in UTC, with how long a phase ran and whether it finished", () => {
  const page = renderTimelineHtml(TIMELINE);

  assert.ok(
    page.includes("<title>Plan: 2026-12-22T20:00:00Z to 2026-12-22T20:10:00Z (10m 00s)</title>"),
  );
  assert.ok(
    page.includes(
      "<title>Code: 2026-12-22T20:25:00Z to 2026-12-22T20:50:00Z (25m 00s), not finished</title>",
    ),
  );
  assert.ok(page.includes("<title>Restart at 2026-12-22T20:55:00Z</title>"));
  assert.ok(
    page.includes(
      '<p class="summary">Run night-test. From 2026-12-22T20:00:00Z to 2026-12-22T21:40:00Z, in UTC. Items: 2. Restarts: 1.</p>',
    ),
  );
});

test("the legend names the five phases, and each has a colour of its own in the style", () => {
  const page = renderTimelineHtml(EMPTY);

  for (const { id, label, colour } of PHASES) {
    assert.ok(page.includes(`<li><span class="swatch phase-${id}"></span>${label}</li>`));
    assert.ok(page.includes(`.phase-${id} { fill: ${colour}; stroke: ${colour};`));
  }
});

test("the page is self-contained: one style block, no script and nothing from the network", () => {
  const page = renderTimelineHtml(TIMELINE);

  assert.equal(count(page, "<style>"), 1);
  assert.equal(count(page, "</style>"), 1);
  for (const banned of [/<script/i, /<link/i, /https?:/i, /\bsrc\s*=/i, /\bhref\s*=/i]) {
    assert.doesNotMatch(page, banned);
  }
  assert.doesNotMatch(page, /\sstyle\s*=/i);
  assert.doesNotMatch(page, /url\(|@import/i);
  assert.ok(page.includes("default-src 'none'; style-src 'unsafe-inline'"));
  assert.ok(page.startsWith("<!doctype html>\n"));
  assert.ok(page.endsWith("</html>\n"));
});

test("every text of the log is escaped", () => {
  const hostile = "<img src=x onerror=1>&";
  const page = renderTimelineHtml({
    ...TIMELINE,
    runId: `night-${hostile}`,
    rows: [{ item: `"'${hostile}`, title: hostile, segments: [] }],
  });

  assert.ok(!page.includes("<img"));
  assert.ok(page.includes("Run night-&lt;img src=x onerror=1&gt;&amp;."));
  assert.ok(page.includes('<span class="item-title">&lt;img src=x onerror=1&gt;&amp;</span>'));
  assert.ok(
    page.includes('<span class="item-id">&quot;&#39;&lt;img src=x onerror=1&gt;&amp;</span>'),
  );
  assert.ok(page.includes('aria-label="Phases of &quot;&#39;&lt;img src=x onerror=1&gt;&amp;"'));
  assert.equal(
    escapeHtml(`<a href="x">&'</a>`),
    "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;",
  );
});

test("an empty timeline is a whole page that says there are no items", () => {
  const page = renderTimelineHtml(EMPTY);

  assert.ok(page.includes(`<p class="empty">${NO_ITEMS}</p>`));
  assert.ok(page.includes('<p class="summary">Items: 0. Restarts: 0.</p>'));
  assert.ok(!page.includes('<div class="chart">'));
  assert.ok(page.includes("<title>Night shift timeline</title>"));
  assert.ok(page.endsWith("</body>\n</html>\n"));
});

test("a log without an item keeps its axis and its restarts, on an axis of one instant too", () => {
  const page = renderTimelineHtml({
    runId: "night-test",
    axis: { start: ms(5), end: ms(5) },
    rows: [],
    restarts: [{ at: ms(5) }],
  });

  assert.ok(page.includes(`<p class="empty">${NO_ITEMS}</p>`));
  assert.ok(page.includes('<line class="restart" x1="0.000%" y1="0" x2="0.000%" y2="100%">'));
  assert.equal(count(page, '<div class="row item">'), 0);
});

test("the same timeline gives the same page", () => {
  assert.equal(renderTimelineHtml(TIMELINE), renderTimelineHtml(TIMELINE));
  assert.equal(renderTimelineHtml(EMPTY), renderTimelineHtml(EMPTY));
});

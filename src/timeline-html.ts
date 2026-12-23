import { formatDuration } from "./duration.ts";
import {
  type Axis,
  PHASES,
  type PhaseId,
  type RestartMarker,
  type Segment,
  type Timeline,
  type TimelineRow,
} from "./timeline.ts";

/** What the page says in place of rows for a log without an item. */
export const NO_ITEMS = "No items in this run log.";

const RESTART_COLOUR = "#cf222e";

const PHASE_LABELS = Object.fromEntries(PHASES.map(({ id, label }) => [id, label])) as Record<
  PhaseId,
  string
>;

/** The colour of each phase: of its segments (`fill`, `stroke`) and of its legend swatch. */
const PHASE_STYLE = PHASES.map(
  ({ id, colour }) => `.phase-${id} { fill: ${colour}; stroke: ${colour}; background: ${colour}; }`,
).join("\n");

const PAGE_STYLE = `
body { font: 14px/1.45 system-ui, sans-serif; margin: 1.5rem; color: #1b1f24; background: #fff; }
h1 { font-size: 1.4rem; margin: 0 0 0.25rem; }
.summary, .empty { color: #57606a; margin: 0 0 1rem; }
.legend { display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; list-style: none; margin: 0 0 1rem; padding: 0; }
.legend li { display: flex; align-items: center; gap: 0.4rem; }
.swatch { display: inline-block; width: 0.9rem; height: 0.9rem; border-radius: 2px; }
.swatch.open { background: #8c959f; opacity: 0.45; outline: 1px dashed #57606a; }
.swatch.restart { width: 2px; border-radius: 0; background: ${RESTART_COLOUR}; }
.chart { position: relative; --label: 18rem; }
.row { display: grid; grid-template-columns: var(--label) 1fr; align-items: center; min-height: 2rem; border-bottom: 1px solid #eaeef2; }
.label { padding: 0.25rem 0.75rem 0.25rem 0; overflow-wrap: anywhere; }
.item-id { font-weight: 600; }
.item-title { display: block; color: #57606a; font-size: 0.85rem; }
.ends { display: flex; justify-content: space-between; color: #57606a; font-size: 0.85rem; font-variant-numeric: tabular-nums; }
.track { display: block; width: 100%; height: 1.5rem; overflow: visible; background: #f6f8fa; }
.seg { stroke-width: 1px; }
.seg.open { fill-opacity: 0.4; stroke-dasharray: 3 2; }
.restarts { position: absolute; top: 0; left: var(--label); width: calc(100% - var(--label)); height: 100%; overflow: visible; pointer-events: none; }
.restart { stroke: ${RESTART_COLOUR}; stroke-width: 2px; pointer-events: stroke; }
${PHASE_STYLE}
@media (prefers-color-scheme: dark) {
  body { color: #e6edf3; background: #0d1117; }
  .summary, .empty, .item-title, .ends { color: #8b949e; }
  .row { border-bottom-color: #21262d; }
  .track { background: #161b22; }
}
`;

const LEGEND = [
  '<ul class="legend">',
  ...PHASES.map(({ id, label }) => `<li><span class="swatch phase-${id}"></span>${label}</li>`),
  '<li><span class="swatch open"></span>Not finished</li>',
  '<li><span class="swatch restart"></span>Restart</li>',
  "</ul>",
].join("\n");

/** Text as it may stand in the markup of the page, between tags or in a quoted attribute. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** A time of the log in UTC, to the second: `2026-12-22T21:43:49Z`. */
function utc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

/** A span of time as its share of the axis, to three decimals. An axis of one instant is 1 ms. */
function percent(ms: number, axis: Axis): string {
  const span = Math.max(1, axis.end - axis.start);
  return `${((ms / span) * 100).toFixed(3)}%`;
}

function segmentTitle(segment: Segment): string {
  const { phase, start, end, open } = segment;
  const state = open ? ", not finished" : "";
  return `${PHASE_LABELS[phase]}: ${utc(start)} to ${utc(end)} (${formatDuration(end - start)})${state}`;
}

/** One run of a phase: where it starts and how wide it is are its start and its duration. */
function renderSegment(segment: Segment, axis: Axis): string {
  const classes = `seg phase-${segment.phase}${segment.open ? " open" : ""}`;
  const x = percent(segment.start - axis.start, axis);
  const width = percent(segment.end - segment.start, axis);
  const title = `<title>${segmentTitle(segment)}</title>`;
  return `<rect class="${classes}" x="${x}" y="15%" width="${width}" height="70%">${title}</rect>`;
}

function renderRow(row: TimelineRow, axis: Axis): string {
  const item = escapeHtml(row.item);
  const title =
    row.title === undefined ? "" : `<span class="item-title">${escapeHtml(row.title)}</span>`;
  return [
    '<div class="row item">',
    `<div class="label"><span class="item-id">${item}</span>${title}</div>`,
    `<svg class="track" role="img" aria-label="Phases of ${item}">`,
    ...row.segments.map((segment) => renderSegment(segment, axis)),
    "</svg>",
    "</div>",
  ].join("\n");
}

/** A restart: one line across every row, at its time on the axis. */
function renderRestart(restart: RestartMarker, axis: Axis): string {
  const x = percent(restart.at - axis.start, axis);
  const title = `<title>Restart at ${utc(restart.at)}</title>`;
  return `<line class="restart" x1="${x}" y1="0" x2="${x}" y2="100%">${title}</line>`;
}

/** The rows on their one axis, under its two ends, with the restarts laid over the tracks. */
function renderChart(timeline: Timeline, axis: Axis): string {
  const ends = `<span>${utc(axis.start)}</span><span>${utc(axis.end)}</span>`;
  return [
    '<div class="chart">',
    `<div class="row"><div class="label">Time (UTC)</div><div class="ends">${ends}</div></div>`,
    ...timeline.rows.map((row) => renderRow(row, axis)),
    '<svg class="restarts" role="img" aria-label="Restarts">',
    ...timeline.restarts.map((restart) => renderRestart(restart, axis)),
    "</svg>",
    "</div>",
  ].join("\n");
}

/** The run, the span of its log and its counts, as one line of text. */
function summary(timeline: Timeline): string {
  const { runId, axis, rows, restarts } = timeline;
  return [
    ...(runId === undefined ? [] : [`Run ${escapeHtml(runId)}.`]),
    ...(axis === undefined ? [] : [`From ${utc(axis.start)} to ${utc(axis.end)}, in UTC.`]),
    `Items: ${rows.length}.`,
    `Restarts: ${restarts.length}.`,
  ].join(" ");
}

function renderBody(timeline: Timeline): string {
  const { axis, rows } = timeline;
  return [
    "<h1>Night shift timeline</h1>",
    `<p class="summary">${summary(timeline)}</p>`,
    LEGEND,
    ...(axis === undefined ? [] : [renderChart(timeline, axis)]),
    ...(rows.length === 0 ? [`<p class="empty">${NO_ITEMS}</p>`] : []),
  ].join("\n");
}

/**
 * The timeline as one self-contained HTML page: one inline style block, no script, and nothing
 * loaded from anywhere, which its content security policy also enforces. Positions are attributes
 * of inline SVG, so no element carries a style of its own. Every text of the log is escaped, and
 * the page states no time of its own: the same timeline gives the same page, byte for byte.
 */
export function renderTimelineHtml(timeline: Timeline): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Night shift timeline</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
${renderBody(timeline)}
</body>
</html>
`;
}

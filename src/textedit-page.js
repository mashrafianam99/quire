// A page between its running header and its foot, and where it can be cut for the rest of it to go over to the next page: between two
// paragraphs, or between the rows of a table.
import { BACKDROP_SHARE, areaOf, coversPage, isVisible, readPage } from "./textedit-lines.js";
import { rowEdges } from "./textedit-table.js";

const NEAR = 2;    // pt
const CLEAR = 0.5; // pt; a letter a cut only touches would be lost
const top = (box) => box[1];
const bottom = (box) => box[3];

// ---------- its foot ----------

const FOOTER_BAND = 0.12; // a running footer sits in the bottom 12% of the page...
const FOOTER_GAP = 2;     // ...with at least 2 of its line heights of space above it
const FOOTER_RULE = [6, 1.5]; // a line above it is at most this thick (pt), and this many of its line heights away

/** The lines (with how many pages on they are) and pictures of the two pages before and after page `index`. */
export function neighbours(pdf, index) {
  const pages = [-2, -1, 1, 2].filter((away) => index + away >= 0 && index + away < pdf.countPages())
    .map((away) => ({ away, ...readPage(pdf.loadPage(index + away)) }));
  return { lines: pages.flatMap((p) => p.lines.map((l) => ({ ...l, away: p.away }))), images: pages.flatMap((p) => p.images) };
}

const unnumbered = (line) => line.text.replace(/\d+/g, "#").trim();

const numbersIn = (line) => (line.text.match(/\d+/g) ?? []).map(Number);

/** How a line repeats at the same height on the pages around, as headers and footers do: "same", "numbered" when it has their numbers there (each as much higher as the page is further on), or null. */
function repeats(line, nearby) {
  const [text, numbers] = [unnumbered(line), numbersIn(line)];
  if (!/^#$|\p{L}{3}/u.test(text)) return null;
  const others = nearby.lines.filter((o) => Math.abs(o.baseline - line.baseline) < NEAR && unnumbered(o) === text);
  if (others.some((o) => numbersIn(o).every((n, i) => n === numbers[i]))) return "same";
  return others.some((o) => numbersIn(o).every((n, i) => n === numbers[i] || n - numbers[i] === o.away)) ? "numbered" : null;
}
const isRunning = (line, nearby) => repeats(line, nearby) !== null;

/** Whether a page around has a picture at the same place, such as a logo or a badge. */
const isRunningPicture = (box, nearby) => nearby.images.some((o) => o.every((v, i) => Math.abs(v - box[i]) < NEAR));

/** Whether a line is the page's number: the pages around have theirs at the same height, each as much higher as it's further on. */
const isPageNumber = (line, nearby) => /^\s*\d+\s*$/.test(line.text)
  && nearby.lines.some((o) => /^\s*\d+\s*$/.test(o.text) && Math.abs(o.baseline - line.baseline) < NEAR && Number(o.text) - Number(line.text) === o.away);

/** Whether a picture is the page's own: it reaches into its footer, which starts at `floor`, or to its edge. It stays when text moves. */
export const isPagesOwn = ([, , , y1], floor, [, , , py1]) => y1 > Math.min(floor + CLEAR, py1 - NEAR);

/**
 * Where the foot of the page starts, or null when it has none: its running footer, with the line above it and the colour behind it, and the
 * pictures there (a logo beside it, a badge that's on every page, a photo at the page's edge). One with text of the page beside it doesn't
 * count: that text moves, past it.
 */
export function footerTop(lines, images, drawings, bounds, nearby) {
  const footer = runningFooter(lines, bounds, nearby);
  const floor = footer ?? bounds[3];
  const lowest = Math.max(...lines.filter((l) => l.text.trim() && l.baseline < floor).map((l) => l.baseline));
  const height = Math.max(0, ...lines.filter((l) => l.bbox[1] === footer).map((l) => l.bbox[3] - l.bbox[1]));
  const isAbove = ([, y0, , y1]) => y1 - y0 <= FOOTER_RULE[0] && floor - y1 <= Math.min(height * FOOTER_RULE[1], y0 - lowest);
  const isBadge = (b) => nearby && b[1] > bandTopOf(bounds) && isRunningPicture(b, nearby);
  const own = [...images.filter((b) => isPagesOwn(b, floor, bounds) || isBadge(b)), ...drawings.filter((b) => footer !== null && (b[3] > floor || isAbove(b)))];
  const tops = own.filter((b) => b[1] > lowest && b[1] < floor).map((b) => b[1] - CLEAR);
  return tops.length ? Math.min(...tops) : footer;
}

const bandTopOf = ([, py0, , py1]) => py1 - (py1 - py0) * FOOTER_BAND;

/** Top of the page's running footer (page number, "Prepared by …"), or null when it has none. */
function runningFooter(lines, bounds, nearby) {
  const bandTop = bandTopOf(bounds);
  if (nearby) { // the lowest lines, if the pages around have them too, and all that's under the page's number
    const upwards = lines.filter((l) => l.text.trim() && l.bbox[1] > bandTop).sort((a, b) => b.baseline - a.baseline);
    const count = upwards.findIndex((l) => !isRunning(l, nearby));
    const running = count === -1 ? upwards : upwards.slice(0, Math.max(count, upwards.findLastIndex((l) => isPageNumber(l, nearby)) + 1));
    if (running.length) { // with what's beside them
      const highest = Math.min(...running.map((l) => l.bbox[1]));
      return Math.min(...lines.filter((l) => (l.bbox[1] + l.bbox[3]) / 2 >= highest).map((l) => l.bbox[1]));
    }
  }
  const [lowest, ...rest] = [...lines].sort((a, b) => b.bbox[3] - a.bbox[3]);
  if (!lowest || lowest.cell?.table.ys.length > 2) return null; // (a table of two rows or more is part of the text)
  let top = lowest.bbox[1];
  let height = lowest.bbox[3] - lowest.bbox[1];
  for (const l of rest) {
    if (top < bandTop) return null; // the bottom cluster reaches up into the body: no footer
    if (top - l.bbox[3] >= height * FOOTER_GAP) return top;
    top = Math.min(top, l.bbox[1]);
    height = Math.max(height, l.bbox[3] - l.bbox[1]);
  }
  return null; // the whole page is one cluster
}

const MAX_MARGIN = 72;

/** How low text may go on a page without a footer: its own lowest text, or as far from the edge as its first line. */
export const lowestText = (lowest, firstTop, [, py0, , py1]) => Math.max(lowest, py1 - Math.min(MAX_MARGIN, Math.max(0, firstTop - py0)));

/** How low these boxes reach under `last`, the lowest line of text there. What's drawn right under that (a rule, the edge of a table) goes along with it, also where there's no room for more text. */
export const lowestOf = (boxes, { bbox: [, , , end], size }) => Math.max(end, ...boxes.filter((b) => top(b) < end - NEAR || bottom(b) > end + size).map(bottom));

const EDGE = 5; // pt; a bar or a picture that starts this close to the page's top is artwork at its edge

/**
 * Where the page's content starts: the top of its highest text or picture (page space). It's a margin's width down at most under artwork at the
 * page's edge, and also when nothing starts in the page's upper half: then that isn't its margin (a line typed low on an empty page).
 */
export function contentTop(lines, boxes, [, py0, , py1]) {
  const inside = boxes.filter((b) => top(b) > py0 + EDGE);
  const start = Math.min(...lines.map((l) => top(l.bbox)), ...inside.map(top), inside.length < boxes.length ? py0 + MAX_MARGIN : Infinity);
  return start > (py0 + py1) / 2 ? py0 + MAX_MARGIN : start;
}

// ---------- where it can be cut ----------

const HEADING_SIZE = 1.1;
const HEADING_LEADING = 1.6; // font sizes at most between the lines of one heading
const CAPTION = /^\s*(table|tab\.|সারণি|ছক)\s*[\d০-৯]/i;

/** Whether a line stays with the one after it, a larger or bolder one or the caption of a table. */
function isHeading(line, next) {
  if (!next) return false;
  if (next.cell && CAPTION.test(line.text)) return true;
  if (/[.,;]\s*$/.test(line.text)) return false;
  const { size, font } = next.cell?.table.cells.flatMap((c) => c.lines).find((l) => !l.font.bold) ?? next; // (a table's own header may be as bold)
  return line.size > size * HEADING_SIZE || (line.font.bold && !font.bold);
}

/** The items of a table (see blockItems): its rows, those joined by a merged cell as one, or the lines of those that nothing is drawn between. */
function rowItems(table) {
  const edges = rowEdges(table);
  return edges.slice(1).flatMap((end, i) => {
    const edge = edges[i];
    const lines = table.cells.filter(({ rect }) => rect[1] > edge.at - 1 && rect[3] < end.at + 1).flatMap((c) => c.lines);
    const row = { table, edge, index: i };
    if (!lines.some((l) => l.startsRow)) return [[edge.at, end.at, i === 0 && edges.length > 2, row]];
    const [first, last] = [Math.min, Math.max].map((most) => most(...lines.map((l) => l.baseline)));
    return lines.map((l) => [l.baseline < first + 1 ? edge.at : l.bbox[1], l.baseline > last - 1 ? end.at : l.bbox[3], false, l.baseline < first + 1 ? row : { table }]);
  });
}

/** The tables that lines of text are in, and whether something drawn is in one of them, or one of its own lines. */
const tablesOf = (lines) => [...new Set(lines.map((l) => l.cell?.table).filter(Boolean))];
const isInTable = (tables, [x0, y0, x1, y1]) => tables.some(({ bbox: [a, b, c, d] }) => x0 > a - NEAR && y0 > b - NEAR && x1 < c + NEAR && y1 < d + NEAR);

/**
 * What's in a block, [top, bottom, isHeading, row] each, so it can be split between two pages at a gap. A heading (a line larger or bolder than
 * the one after it, the first row of a table) stays with what follows it. `row`, for a table's: {table, edge: the line above it, index: how many rows are above it}.
 */
export function blockItems(lines, boxes) {
  const shown = [...lines].sort((a, b) => b.baseline - a.baseline); // upwards
  const headings = new Set();
  shown.forEach((l, i) => {
    const next = shown.slice(0, i).findLast((n) => n.bbox[1] >= l.baseline);
    const goesOn = headings.has(next) && l.font.bold === next.font.bold && Math.abs(l.size - next.size) < 0.5 && next.baseline - l.baseline < l.size * HEADING_LEADING;
    if (isHeading(l, next) || (goesOn && !CAPTION.test(next.text))) headings.add(l);
  });
  const tables = tablesOf(shown);
  return [...shown.filter((l) => !l.cell).map((l) => [l.bbox[1], l.bbox[3], headings.has(l)]), ...tables.flatMap(rowItems),
    ...boxes.filter((b) => !isInTable(tables, b)).map((b) => [b[1], b[3], false])];
}

/** The lowest gap in `items` (see blockItems) that doesn't follow a heading, above which everything still fits `limit` once moved `down`. */
export function lowestGap(items, from, down, limit) {
  let split = from;
  for (const [t] of items) {
    const above = items.filter(([b]) => b < t);
    if (above.some(([, d]) => d > t || d + down > limit)) continue;
    const end = Math.max(from, ...above.map(([, d]) => d));
    if (above.some(([, d, heads]) => heads && d >= end - NEAR)) continue;
    split = Math.max(split, (t + end) / 2);
  }
  return split;
}

/**
 * Where to cut a page for what's below to go over to the next one: at the lowest gap (see lowestGap). {at, top, bottom: of the line there,
 * start, last: from where to where what goes over is, table: the one that's cut there, row: how many of its rows are above}. Null when nothing would go over, or nothing stay.
 */
export function lowestCut(items, from, down, limit) {
  const at = lowestGap(items, from, down, limit);
  const under = items.filter(([t]) => t >= at);
  if (at === -Infinity || !under.length) return null;
  const [start, , , row] = under.reduce((a, b) => (b[0] < a[0] ? b : a));
  const last = Math.max(...under.map(([, end]) => end));
  if (!row?.edge || !row.index) return { at, top: at, bottom: at, start, last, table: row?.index === 0 ? null : row?.table ?? null };
  return { ...row.edge, start: row.edge.top, last, table: row.table, row: row.index };
}

// ---------- its body ----------

const HEADER_BAND = 0.12;     // a running header sits in the top 12% of the page...
const RULE_HEIGHT = 3;

/**
 * What's on a page between its running header and its foot: {lines, items: see blockItems, start, lowest: from where to where, cut: mid-gap above it,
 * contentTop: where that starts on a new page like it, floor: where the foot starts, limit: how low text may go, isWhole: false when it can't move down as it is:
 * artwork reaches out of it or is at the page's edge, or it's all on a tinted sheet}. Null without text.
 */
export function bodyOf({ lines, images, drawings: all, bounds }, nearby) {
  const [, py0, , py1] = bounds;
  const drawings = all.filter((b) => !coversPage(b, bounds));
  const band = py0 + (py1 - py0) * HEADER_BAND;
  const shown = lines.filter(isVisible);
  /** Whether it's in a table whose last row is on the pages around too, not only its header. */
  const isRunningTable = ({ cells, bbox }) => cells.filter(({ rect }) => bottom(rect) > bottom(bbox) - NEAR).flatMap((c) => c.lines).every((l) => isRunning(l, nearby));
  const footer = footerTop(lines, images, all, bounds, nearby);
  const floor = footer ?? py1;
  // "Question 3" on page 3 is a heading, and so is a bold "3" when the page has its number at the foot
  // shortcut: so is a bold "Page 3", which would move down with the text; tell those by their words when such a header is met
  const isNumberedBelow = shown.some((l) => top(l.bbox) >= floor && repeats(l, nearby) === "numbered");
  const after = (line) => shown.filter((l) => top(l.bbox) >= line.baseline).reduce((a, b) => (a && a.baseline <= b.baseline ? a : b), null);
  const isNumberedHeading = (l) => repeats(l, nearby) === "numbered" && (/\p{L}/u.test(l.text) || isNumberedBelow) && isHeading(l, after(l));
  const header = shown.filter((l) => bottom(l.bbox) < band && isRunning(l, nearby) && !isNumberedHeading(l) && (!l.cell || isRunningTable(l.cell.table)));
  const headerBottom = Math.max(py0, ...header.map((l) => bottom(l.bbox)));
  const body = shown.filter((l) => !header.includes(l) && top(l.bbox) < floor);
  if (!body.length) return null;
  const moving = images.filter((b) => !isPagesOwn(b, floor, bounds));
  const boxes = [...body.map((l) => l.bbox), ...[...moving, ...drawings].filter((b) => bottom(b) > headerBottom && top(b) < floor)];
  // the header's rule, box or logo stays with it; any other picture moves with the text
  const firstTop = Math.min(...body.map((l) => top(l.bbox)));
  const tables = tablesOf(body);
  const ofHeader = (b) => bottom(b) <= firstTop && bottom(b) < band && !isInTable(tables, b) && (bottom(b) - top(b) <= RULE_HEIGHT
    || header.some((l) => top(b) <= l.baseline && bottom(b) >= top(l.bbox))
    || isRunningPicture(b, nearby));
  const inside = boxes.filter((b) => !ofHeader(b));
  const start = Math.min(...inside.map(top));
  const above = Math.max(headerBottom, ...boxes.filter((b) => !inside.includes(b)).map(bottom));
  const last = body.reduce((a, b) => (bottom(b.bbox) > bottom(a.bbox) ? b : a));
  const isSheet = (b) => areaOf(b) > areaOf(bounds) * BACKDROP_SHARE && top(b) <= firstTop && bottom(b) >= bottom(last.bbox); // it can be cut in two like the page
  const items = inside.filter((b) => !isSheet(b));
  const lowest = lowestOf(items, last);
  const isDrawn = (b) => !body.some((l) => l.bbox === b);
  const onNew = contentTop(body, inside.filter(isDrawn), bounds);
  return { lines: body, items: blockItems(body, items.filter(isDrawn)), start, floor, lowest, cut: (above + start) / 2, contentTop: onNew,
    limit: footer === null ? lowestText(lowest, start, bounds) : footer - body[0].size,
    isWhole: start >= Math.max(above, onNew) && items.length === inside.length && inside.every((b) => bottom(b) <= floor + 1) };
}

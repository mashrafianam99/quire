// Reading the paragraph under a click, for textedit-pdf.js to write again: MuPDF reads the page's lines,
// findParagraph groups the clicked line with its neighbours and records the paragraph's styles, spacing,
// alignment and geometry, and what lies below it.
import * as mupdf from "mupdf";
import { describeFont } from "./fontnames.js";
import { LIST_MARKER, markerOf } from "./lists.js";
import { once } from "./mupdf-memory.js";
import { linksOver } from "./textedit-annots.js";
import { blockBelow, blockUnderRow } from "./textedit-below.js";
import { bodyOf, contentTop, footerTop, lowestText, neighbours } from "./textedit-page.js";
import { pageFonts, tellApart } from "./textedit-fonts.js";
import { HANG_MAX, LEVEL, SHAPE_REACH, SPACE_GAP, apply, hidesShape, openPdf, readDrawings, readPage, styleKey } from "./textedit-lines.js";
import { markLetters } from "./textedit-marks.js";
import { alignmentInCell, columnInCell, emptyLineAt, reachInCell, rowAround, withCells } from "./textedit-table.js";

const { Matrix, Rect } = mupdf;
const MAX_BUSY_MS = 40;
const REMOVE_INSET = 0.4;        // how much of a letter's height is left out above and below the strip that removes it
const SAME_SIZE = 0.1;           // lines of one paragraph differ in font size by at most 10%
const LEADING_RANGE = [0.9, 2];  // baseline gap, in font sizes, for consecutive paragraph lines
const LEADING_SLACK = 0.2;       // ...and each gap matches the first one within 0.2 font sizes
const ALIGN_SLACK = 0.6;         // left edges align within 0.6 font sizes
const DEFAULT_LEADING = 1.2;

// ---------- grouping lines into a paragraph ----------

const overlaps = (a, b) => a.bbox[0] < b.bbox[2] && b.bbox[0] < a.bbox[2];

/** The nearest line below (dir 1) or above (dir -1) `line` that shares horizontal space with it; in a table, of the same cell. */
function neighbour(lines, line, dir) {
  let best = null;
  for (const l of lines) {
    const d = (l.baseline - line.baseline) * dir;
    if (l.cell === line.cell && d > line.size * 0.3 && overlaps(l, line) && (!best || d < (best.baseline - line.baseline) * dir)) best = l;
  }
  return best;
}

/** Whether a sentence goes on from one line to the next though only one of them is mostly bold: with a small letter, or within its bold words. */
function goesOnInBold(above, below) {
  if (/^\s*\p{Ll}/u.test(below.text)) return true;
  const isBold = above.chars.filter((ch) => ch.c.trim()).map((ch) => ch.font.bold);
  return new Set(isBold).size > 1 && isBold.at(-1) === below.chars.find((ch) => ch.c.trim()).font.bold;
}

/** Whether a list item starts with `below`; a sentence may also go on with "(3)" right under where it started. */
const startsItem = (above, below) => LIST_MARKER.test(below.text)
  && !(/^\s*\(/.test(below.text) && near(above.left, below.left) && !LIST_MARKER.test(above.text) && !/[.:;?!]\s*$/.test(above.text));

/**
 * Whether `below` continues the paragraph that `above` belongs to, in a column ending at `right`.
 * `setting` is how the two are aligned with each other when that isn't on the left (see pairSetting).
 */
function continues(above, below, leading, right, setting) {
  if (!above.horizontal || !below.horizontal || below.startsRow) return false;
  // If below's first word would have fit at the end of above, above ended its paragraph.
  const firstWord = below.firstWordEnd - below.left;
  const free = setting ? setting.room - (above.right - above.left) : right - above.right;
  if (above.size * SPACE_GAP + firstWord < free - 1) return false;
  if (Math.abs(above.size - below.size) > above.size * SAME_SIZE) return false;
  if (above.font.family !== below.font.family || (above.font.bold !== below.font.bold && !goesOnInBold(above, below))) return false;
  if (startsItem(above, below)) return false;
  const gap = below.baseline - above.baseline;
  if (gap < above.size * LEADING_RANGE[0] || gap > above.size * LEADING_RANGE[1]) return false;
  if (leading !== undefined && Math.abs(gap - leading) > above.size * LEADING_SLACK) return false;
  if (setting) return true;
  const shift = below.left - above.left;
  return Math.abs(shift) <= above.size * ALIGN_SLACK
    || (LIST_MARKER.test(above.text) && shift > 0 && shift < above.size * HANG_MAX);
}

function collectParagraph(lines, clicked, bounds, drawings) {
  if (!clicked.horizontal) return [clicked]; // shortcut: rotated/vertical text is edited one line at a time
  const rightOf = (line) => (line.cell ? reachInCell(line) : columnRight(lines, [line], bounds));
  const para = [clicked];
  let leading;
  for (let cur = clicked, next; (next = neighbour(lines, cur, 1))
    && continues(cur, next, leading, rightOf(cur), pairSetting(lines, drawings, cur, next)); cur = next) {
    leading ??= next.baseline - cur.baseline;
    para.push(next);
  }
  for (let cur = clicked, prev; (prev = neighbour(lines, cur, -1))
    && continues(prev, cur, leading, rightOf(prev), pairSetting(lines, drawings, prev, cur)); cur = prev) {
    leading ??= cur.baseline - prev.baseline;
    para.unshift(prev);
  }
  return para;
}

const groups = new WeakMap(); // a page's lines -> each line -> its paragraph
/** collectParagraph's result, kept for as long as the page's lines are: every paragraph asks for those around it. */
function groupIn(lines, line, bounds, drawings) {
  if (!groups.has(lines)) groups.set(lines, new Map());
  const known = groups.get(lines);
  if (!known.has(line)) known.set(line, collectParagraph(lines, line, bounds, drawings));
  return known.get(line);
}

// ---------- alignment ----------

const CENTRE_SLACK = 0.3;  // centres (or a centre and its column's) agree within this many font sizes
const EDGE_SLACK = 0.5;    // pt; edges set flush agree this closely
const MIN_INDENT = 1.5;    // a line is only centred or right-aligned with this many font sizes free beside it
const SHARED_EDGE = 2;     // this many other lines with the same edge make it a margin, not a coincidence
const SHORT_LINE = 0.6;    // a lone right-aligned line fills at most this share of the text's width

const mid = (l) => (l.left + l.right) / 2;
const near = (a, b, slack = EDGE_SLACK) => Math.abs(a - b) <= slack;

/** How many other horizontal lines start where `line` does. */
const sameLeft = (lines, line) => lines.filter((l) => l !== line && l.horizontal && l.text.trim() && near(l.left, line.left)).length;

/** Left and right edge of all the page's text. */
function textEdges(lines) {
  const shown = lines.filter((l) => l.horizontal && l.text.trim());
  return [Math.min(...shown.map((l) => l.left)), Math.max(...shown.map((l) => l.right))];
}

/** The smallest drawing that holds all of `para` with room on both sides (a box, a button, a table cell). */
function boxAround(drawings, para) {
  const size = para[0].size;
  return drawings
    .filter(([x0, y0, x1, y1]) => para.every((l) => x0 < l.left && x1 > l.right && y0 < l.baseline && y1 > l.baseline - size / 2))
    .sort((a, b) => (a[2] - a[0]) * (a[3] - a[1]) - (b[2] - b[0]) * (b[3] - b[1]))[0] ?? null;
}

/** [left, right] around `centre` that `para` may fill: its box, else the text's margins, less any neighbour on its lines. */
function centredColumn(lines, drawings, para, centre) {
  const size = para[0].size;
  const box = boxAround(drawings, para);
  const [left, right] = box ? [box[0] + size / 2, box[2] - size / 2] : textEdges(lines);
  const beside = lines.filter((l) => !para.includes(l) && l.text.trim()
    && para.some((p) => l.bbox[1] < p.bbox[3] && p.bbox[1] < l.bbox[3]));
  const half = Math.min(centre - left, right - centre,
    ...beside.map((l) => (mid(l) < centre ? centre - l.right : l.left - centre) - size * SPACE_GAP * 2));
  const own = Math.max(...para.map((l) => l.right - l.left)) / 2;
  return [centre - Math.max(half, own), centre + Math.max(half, own)];
}

/** How far left a right-aligned `para` may reach: its neighbour on the left, else the text's left margin. */
function rightColumnStart(lines, para) {
  const own = Math.min(...para.map((l) => l.left));
  const beside = lines.filter((l) => !para.includes(l) && l.text.trim() && l.right <= own
    && para.some((p) => l.bbox[1] < p.bbox[3] && p.bbox[1] < l.bbox[3]));
  return Math.min(own, Math.max(textEdges(lines)[0], ...beside.map((l) => l.right + para[0].size * SPACE_GAP * 2)));
}

/**
 * When two lines are centred on each other, or flush right, rather than aligned on the left:
 * {align, room: how wide their column is}. A first line's indent isn't mistaken for either, since
 * the line under it starts at a margin other lines share.
 */
function pairSetting(lines, drawings, above, below) {
  if (!above.horizontal || !below.horizontal || near(above.left, below.left)) return null;
  const { cell } = above;
  if (LIST_MARKER.test(above.text) || [above, below].some((l) => sameLeft(cell?.lines ?? lines, l) >= SHARED_EDGE)) return null;
  const apart = Math.abs(above.left - below.left) > above.size * ALIGN_SLACK; // else it may be left-aligned, not quite exactly
  if (apart && near(mid(above), mid(below), above.size * CENTRE_SLACK)) {
    const [left, right] = cell ? [cell.left, cell.right] : centredColumn(lines, drawings, [above, below], mid(above));
    return { align: "center", room: right - left };
  }
  if (near(above.right, below.right)) return { align: "right", room: above.right - (cell?.left ?? rightColumnStart(lines, [above, below])) };
  return null;
}

/**
 * How the paragraph is set: "left", "center", "right" or "justify", with the column [left, right]
 * it's set in (page space; for left it's worked out by columnRight).
 */
function alignmentOf(lines, drawings, para, bounds) {
  const [first] = para;
  if (!first.horizontal || !first.text.trim()) return { align: "left" };
  if (!first.cell) return alignmentOnPage(lines, drawings, para, bounds);
  const { align } = para.length > 1 ? alignmentOnPage(first.cell.lines, drawings, para, bounds) : { align: alignmentInCell(first) };
  return { align, column: columnInCell(align, para) };
}

function alignmentOnPage(lines, drawings, para, [px0, , px1]) {
  const [first] = para;
  const { size } = first;
  const others = lines.filter((l) => !para.includes(l) && l.horizontal && l.text.trim());
  const lefts = para.slice(1).every((l) => near(l.left, para[1].left)); // all but a first line's indent
  if (para.length > 1 && !lefts || para.length === 2 && !near(first.left, para[1].left)) {
    // compared with the line that starts furthest from the first: nearly equal lines don't tell
    const far = para.reduce((a, b) => (Math.abs(b.left - first.left) > Math.abs(a.left - first.left) ? b : a));
    const setting = pairSetting(lines, drawings, first, far);
    if (setting?.align === "right") return { align: "right", column: [rightColumnStart(lines, para), first.right] };
    if (setting) return { align: "center", column: centredColumn(lines, drawings, para, mid(first)) };
  }
  // justified: lines that start together also end together, all but each paragraph's last
  const full = para.slice(0, -1);
  const bodyLeft = (para[1] ?? first).left;
  const edge = full.at(-1)?.right ?? first.right;
  const flush = [...full, ...others.filter((l) => near(l.left, bodyLeft))].filter((l) => near(l.right, edge));
  // (one line alone can't tell: cells of a column often end together too)
  if (full.length && full.every((l) => near(l.right, edge)) && flush.length > SHARED_EDGE) return { align: "justify", column: [bodyLeft, edge] };
  if (para.length > 1) return { align: "left" };

  // one line: judged by the box it's in, else by the page and the other lines
  const free = size * MIN_INDENT;
  const box = boxAround(drawings, para);
  if (box && first.left - box[0] > free && near(mid(first), (box[0] + box[2]) / 2, size * CENTRE_SLACK)) {
    return { align: "center", column: centredColumn(lines, drawings, para, (box[0] + box[2]) / 2) };
  }
  if (sameLeft(lines, first) >= SHARED_EDGE) return { align: "left" };
  // figures in a column that end together but start apart
  const flushRight = others.filter((l) => near(l.right, first.right) && overlaps(l, first));
  const [left, right] = textEdges(others.length ? others : para);
  const short = first.right - first.left < (right - left) * SHORT_LINE;
  if (short && first.left - left > free) {
    if (flushRight.filter((l) => !near(l.left, first.left)).length >= SHARED_EDGE || near(first.right, right)) {
      return { align: "right", column: [rightColumnStart(lines, para), first.right] };
    }
  }
  const centre = [(px0 + px1) / 2, (left + right) / 2].find((x) => near(mid(first), x, size * CENTRE_SLACK));
  if (centre !== undefined && first.left - left > free) {
    return { align: "center", column: centredColumn(lines, drawings, para, centre) };
  }
  return { align: "left" };
}

/**
 * Join a paragraph's lines into one string; returns the text, where each line starts in it (`starts`,
 * counting the spaces dropped before it), its style runs, and `original`: each line's [start, end) and
 * left edge, and for every unit of the text how far it is to the next letter (null across lines).
 */
function joinLines(para) {
  let text = "";
  const units = []; // one per UTF-16 unit of text
  const starts = [];
  const lines = [];
  para.forEach((l, i) => {
    const lead = l.text.length - l.text.trimStart().length;
    const piece = l.text.replace(/\s+$/, "").slice(lead);
    if (i > 0 && !text.endsWith("-")) { // keep hyphenated words joined as they were
      text += " ";
      units.push({ ch: units.at(-1)?.ch ?? l.chars[0], advance: null });
    }
    starts.push(text.length - lead);
    lines.push({ start: text.length, end: text.length + piece.length, left: l.left });
    text += piece;
    // (a letter of two units has its width once)
    const own = l.chars.flatMap((ch, k) => Array.from({ length: ch.c.length }, (_, n) => ({ ch, advance: n ? 0 : advanceOf(l, k) })));
    units.push(...own.slice(lead, lead + piece.length));
  });
  const original = { lines, advances: units.map((u) => u.advance),
    boxes: units.map(({ ch: { quad: q, origin }, advance }, i) => (advance === null && text[i] === " " ? null // a space for a line's end
      : [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7]), origin[1]])), // page space, and the baseline
    // the rest of a ligature: a letter without a width of its own
    joined: units.map(({ ch }) => Boolean(ch.c.trim()) && ch.quad[2] - ch.quad[0] === 0 && ch.quad[3] - ch.quad[1] === 0) };
  return { text, starts, original, ...styleRuns(text, units.map((u) => u.ch)) };
}

/** How far it is from letter `i` of a line to the next one, or null for the last. */
function advanceOf({ chars, dir: [dx, dy] }, i) {
  const [ch, next] = [chars[i], chars[i + 1]];
  return next ? (next.origin[0] - ch.origin[0]) * dx + (next.origin[1] - ch.origin[1]) * dy : null;
}

/** Split text into runs of one style: {runs: [{text, style}], styles: [{font, size, color, rise, key}]}. */
function styleRuns(text, charStyles) {
  const styles = [];
  const keys = [];
  const runs = [];
  [...text].reduce((i, ch) => {
    const key = styleKey(charStyles[i]);
    let style = keys.indexOf(key);
    if (style === -1) {
      const { font, size, color, rise = 0, underline, strike } = charStyles[i];
      style = styles.push({ font, size, color, rise, underline, strike, key }) - 1;
      keys.push(key);
    }
    if (runs.at(-1)?.style === style) runs.at(-1).text += ch;
    else runs.push({ text: ch, style });
    return i + ch.length;
  }, 0);
  return { runs, styles };
}

/**
 * Where the paragraph's column ends: the furthest right edge of lines aligned with it, but
 * never past text sitting to its right on the same lines (a neighbouring table cell or column).
 */
function columnRight(lines, para, pageBounds) {
  const left = para[0].left, size = para[0].size;
  const own = Math.max(...para.map((l) => l.bbox[2]));
  const aligned = lines.filter((l) => l.horizontal && !para.includes(l)
    && Math.abs(l.left - left) <= size * ALIGN_SLACK);
  const right = aligned.length
    ? Math.max(own, ...aligned.map((l) => l.bbox[2]))
    : Math.max(own, pageBounds[2] - (left - pageBounds[0])); // nothing aligned: mirror the left margin
  const neighbours = lines.filter((l) => !para.includes(l) && l.bbox[0] >= own
    && para.some((p) => l.bbox[1] < p.bbox[3] && p.bbox[1] < l.bbox[3])); // shares a line's height
  return Math.min(right, ...neighbours.map((l) => l.bbox[0] - size * SPACE_GAP * 2));
}

const AHEAD = 6;         // what stands beside the next few lines limits how wide new ones may be
const FULL_LINE = 0.6;   // a page whose longest line fills less of its width than this, and has no broken lines, doesn't show where its text ends

/**
 * How far right new words of a left-aligned paragraph may go: `right` (columnRight), or further where only short lines
 * start at this place, as in a list: to where the text around it ends. Never past what's beside the paragraph or the
 * lines it may grow by, nor past where its own lines were broken.
 */
function writingRight(lines, images, drawings, para, right, leading, [px0, , px1]) {
  const [first, last] = [para[0], para.at(-1)];
  const { size } = first;
  const own = Math.max(...para.map((l) => l.right));
  const shown = lines.filter((l) => l.horizontal && l.text.trim());
  const margin = Math.min(...shown.map((l) => l.left));
  const mirrored = px1 - Math.max(0, margin - px0);
  const around = shown.filter((l) => !para.includes(l) && l.left <= first.left + size * ALIGN_SLACK && l.right > first.left).map((l) => l.right);
  const widest = Math.max(right, ...around);
  const isBroken = (l) => { const next = neighbour(lines, l, 1); return next && continues(l, next, undefined, widest, null); };
  const edge = widest - margin < (mirrored - margin) * FULL_LINE && !shown.some(isBroken) ? mirrored : widest;
  const [top, bottom] = [first.bbox[1], last.bbox[3] + leading * AHEAD];
  const beside = [...shown.filter((l) => !para.includes(l)).map((l) => l.bbox), ...images, ...drawings]
    .filter(([x0, y0, , y1]) => x0 >= own - 1 && y0 < bottom && y1 > top).map(([x0]) => x0 - size / 2);
  const box = boxAround(drawings, para);
  const inBox = box ? box[2] - Math.max(size * SPACE_GAP, Math.min(first.left - box[0], size)) : Infinity;
  return Math.max(right, Math.min(edge, inBox, ...brokenAt(para, size), ...beside));
}

/** How far each line but the last would have reached with the next one's first word, which didn't fit. */
const brokenAt = (para, size) => para.slice(1).map((l, i) => para[i].right + size * SPACE_GAP + l.firstWordEnd - l.left - 1);

const MAX_KERN = 0.3;     // a letter moved further than this (font sizes) wasn't kerned but placed
const MIN_TRACKING = 0.005;
const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];

/**
 * How the PDF spaces the letters of one style, in font sizes: `pairs` ("AV" -> how much closer or
 * further than the letters' own widths), `track` (letter spacing: what most of the paragraph's pairs get) and
 * `space` (how wide a space is). Kerning is learned from the whole page, spaces from the
 * paragraph only (in justified text, from its last line: the others' are stretched).
 */
function spacingOf(key, lines, para, align) {
  const pairs = new Map();
  const spaces = [];
  const natural = align === "justify" ? para.slice(-1) : para;
  for (const line of [...para, ...lines.filter((l) => !para.includes(l))]) {
    const [dx, dy] = line.dir;
    const isOwn = para.includes(line);
    line.chars.forEach((ch, i) => {
      const next = line.chars[i + 1];
      if (!next || styleKey(ch) !== key) return;
      const advance = advanceOf(line, i) / ch.size;
      const width = ((ch.quad[2] - ch.quad[0]) * dx + (ch.quad[3] - ch.quad[1]) * dy) / ch.size;
      if (ch.c === " ") {
        if (natural.includes(line) && advance > 0) spaces.push(advance);
      } else if (Math.abs(advance - width) < MAX_KERN) {
        const pair = ch.c + next.c;
        const known = pairs.get(pair) ?? { isOwn, seen: [] };
        if (known.isOwn === isOwn) known.seen.push(advance - width); // the paragraph's own count first
        pairs.set(pair, known);
      }
    });
  }
  const kerns = new Map([...pairs].map(([pair, { seen }]) => [pair, median(seen)]));
  const own = [...pairs].filter(([, { isOwn }]) => isOwn).map(([pair]) => kerns.get(pair));
  const track = own.length ? median(own) : 0;
  return { pairs: kerns, track: Math.abs(track) < MIN_TRACKING ? 0 : track, space: spaces.length ? median(spaces) : null };
}

/** Line spacing for a one-line paragraph: the smallest normal gap to a same-size line nearby; in a table, only between lines of one cell (and row, if a row has two). */
export function nearbyLeading(lines, line) {
  const { cell, size } = line;
  const isAlike = (l) => l.horizontal && Math.abs(l.size - size) <= size * SAME_SIZE;
  const gapsFrom = (own, all) => all.filter((l) => l !== own && isAlike(l)).map((l) => Math.abs(l.baseline - own.baseline))
    .filter((g) => g >= size * LEADING_RANGE[0] && g <= size * LEADING_RANGE[1]);
  const smallest = (gaps) => (gaps.length ? Math.min(...gaps) : undefined);
  if (!cell) return smallest(gapsFrom(line, lines)) ?? size * DEFAULT_LEADING;
  /** The lines of a cell that are in the same row as `l`, also when nothing is drawn between its rows. */
  const inRow = (all, l) => {
    const rowOf = (y) => all.filter((o) => o.startsRow && o.baseline <= y + LEVEL).length;
    return all.filter((o) => rowOf(o.baseline) === rowOf(l.baseline));
  };
  const inCells = (linesFor) => smallest(gapsFrom(line, linesFor(cell.lines, line)))
    ?? smallest(cell.table.cells.flatMap((c) => c.lines.filter(isAlike).flatMap((l) => gapsFrom(l, linesFor(c.lines, l)))));
  return inCells(inRow) ?? inCells((all) => all) ?? size * DEFAULT_LEADING;
}

/** Free space under the paragraph before the next text, picture or shape (or the page edge). */
function spaceBelow(lines, boxes, para, pageBounds) {
  const last = para.at(-1);
  const below = [...lines.filter((l) => !para.includes(l) && l.bbox[1] > last.bbox[1] && overlaps(l, last)).map((l) => l.bbox),
    ...boxes.filter(([x0, y0, x1]) => y0 > last.bbox[3] - EDGE_SLACK && x0 < last.bbox[2] && x1 > last.bbox[0])];
  return Math.min(pageBounds[3], ...below.map((box) => box[1])) - last.bbox[3];
}

// ---------- public: find ----------

/**
 * How far right new words of a left-aligned paragraph in a table may go: to where the text of its cell does, but not past where
 * its own lines were broken. (A line that ran out of its cell is wrapped into it.)
 */
function writingRightInCell(para) {
  const { size, cell } = para[0];
  const own = Math.max(...para.filter((l) => !l.isStray).map((l) => l.right));
  return Math.max(own, Math.min(cell.right, ...brokenAt(para, size)));
}

/** A page's fonts (see pageFonts); none when its resources are malformed. */
function fontsOn(page) {
  try { return pageFonts(page); } catch { return []; }
}

/** Everything read from a page that finding its paragraphs needs. `known`: see withCells. */
export function readAll(page, known) {
  const fonts = fontsOn(page);
  const { lines: plain, hidden, images } = readPage(page, (letters) => tellApart(page, fonts, letters));
  const { drawings, rules } = readDrawings(page);
  const lines = withCells(page, markLetters(plain, rules), known);
  const fields = page.getWidgets().map((w) => w.getBounds()); // they move and take room like pictures do
  return { lines, hidden, images: [...images, ...fields], pictures: images.length, bounds: page.getBounds(), drawings, toUser: Matrix.invert(page.getTransform()),
    fonts: [...new Set(fonts.map((f) => f.name))] };
}

/** `read` (from readAll), and what tells where its paragraphs can go: the pages around it, and what's between its running header and its foot. */
function withNeighbours(pdf, pageIndex, read) {
  const nearby = neighbours(pdf, pageIndex);
  return { ...read, nearby, body: bodyOf(read, nearby) };
}
function readForEditing(pdf, pageIndex, known) {
  const page = pdf.loadPage(pageIndex);
  return withNeighbours(pdf, pageIndex, { ...readAll(page, known), page });
}

const inside = ([x0, y0, x1, y1], [x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1;

/**
 * The paragraph of text under `point` ([x, y] in PDF user space) on page `pageIndex` (0-based).
 * Coordinates named *Page are MuPDF page space; `rect` is PDF user space for drawing the editor.
 * @returns {null | object}
 */
export function findParagraph(bytes, pageIndex, point) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(pageIndex);
    const read = { ...readAll(page), page };
    const p = apply(page.getTransform(), point);
    const clicked = read.lines.find((l) => inside(l.bbox, p));
    if (!clicked) return null;
    if (clicked.wmode !== 0) throw new Error("Vertical text can't be edited yet.");
    return describeParagraph(withNeighbours(pdf, pageIndex, read), pageIndex, clicked, p);
  } finally {
    pdf.destroy();
  }
}

/**
 * `para` as it is in `bytes`, where only what's below it, or beside it in its table, was edited since it was read: its own lines
 * are found again, whatever they'd now be grouped with, for what's below them. `moves` say where those edits took it, one after
 * the other: each gets a place {pageIndex, x, y} (page space) and gives where that is now.
 */
export function readAgain(bytes, para, moves = [], known = null) {
  const [x0, y0] = para.layout.firstPage;
  const { pageIndex, y: now0 } = moves.reduce((at, move) => move(at), { pageIndex: para.pageIndex, x: x0, y: y0 });
  const down = now0 - y0;
  const pdf = openPdf(bytes);
  try {
    const read = readForEditing(pdf, pageIndex, pageIndex === para.pageIndex ? null : known);
    const own = para.starts.map(([x, y]) => read.lines.find((l) => near(l.left, x) && near(l.baseline, y + down)));
    if (!own.every(Boolean)) throw new Error("The text there changed meanwhile. Undo, then try again.");
    const now = para.isNew ? describeNew(pdf, read, pageIndex, [x0, now0 - para.size * MIDDLE]) : describeParagraph(read, pageIndex, own[0], own[0].chars[0].origin, own);
    const { point, starts, rect, removeRects, removeMarks, links, original } = now;
    const { firstPage, below, spaceBelow: space, limit, contentTop: top, alone, above, cell, items } = now.layout;
    // without what went over to the next page, this one would seem to have a wider margin
    const room = pageIndex === para.pageIndex ? Math.max(limit, para.layout.limit) : limit;
    // a font without a name goes by its number in the file, which changes when that's saved
    // shortcut: not for words from another paragraph, whose nameless symbols are then refused
    const [from] = para.ownStyles ?? [0];
    const styles = para.isNew ? para.styles : para.styles.map((s, i) => (now.styles[i - from] ? { ...s, font: now.styles[i - from].font } : s));
    return { ...para, pageIndex, point, starts, rect, removeRects, removeMarks, links, original, styles,
      layout: { ...para.layout, firstPage, below: below && { ...below, limit: room }, spaceBelow: cell ? room - below.bottom : space, limit: room, contentTop: top, alone, above, cell, items } };
  } finally {
    pdf.destroy();
  }
}

/**
 * Every paragraph of page `pageIndex` that runs straight across, top to bottom, as findParagraph gives them. None for a drag `from` a place ([x, y]
 * in PDF user space) with only hidden words (see readPage): it would choose the nearest ones that show, wherever they are.
 */
export function paragraphsOn(bytes, pageIndex, from = null) {
  const pdf = openPdf(bytes);
  try {
    if (pageIndex >= pdf.countPages()) return [];
    const read = readForEditing(pdf, pageIndex);
    const isOn = (l) => inside(l.bbox, apply(read.page.getTransform(), from));
    if (from && read.hidden.some(isOn) && !read.lines.some(isOn)) return [];
    const seen = new Set();
    const out = [];
    for (const line of read.lines) {
      if (seen.has(line) || !line.horizontal || !line.text.trim()) continue;
      const own = collectParagraph(read.lines, line, read.bounds, read.drawings);
      if (own.some((l) => seen.has(l))) { seen.add(line); continue; }
      for (const l of own) seen.add(l);
      const { quad: q } = line.chars.find((ch) => ch.c.trim());
      out.push(describeParagraph(read, pageIndex, line, [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4], own));
    }
    return out;
  } finally {
    pdf.destroy();
  }
}

/**
 * Boxes that remove a line's letters. A letter goes when a box touches it at all, so each is a thin strip through
 * the middle of letters of one height: neighbouring lines stay, even where they overlap this one. A strip reaches to
 * the next one: what's drawn between a line's letters is part of them (see hidesShape).
 */
function removalRects({ chars, dir }) {
  const across = Math.abs(dir[1]) > Math.abs(dir[0]) ? 0 : 1; // the line runs down the page: its neighbours are left and right
  const rects = [];
  for (const ch of chars) {
    const { quad: q } = ch;
    const box = [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])];
    if (hidesShape(ch)) box[3 - across] += ch.size * SHAPE_REACH;
    const last = rects.at(-1);
    if (last && dir[1 - across] > 0) last[3 - across] = Math.max(last[3 - across], box[1 - across]);
    if (last && Math.abs(last[across] - box[across]) < 0.1 && Math.abs(last[across + 2] - box[across + 2]) < 0.1) {
      last[1 - across] = Math.min(last[1 - across], box[1 - across]);
      last[3 - across] = Math.max(last[3 - across], box[3 - across]);
    } else {
      rects.push(box);
    }
  }
  return rects.map((r) => {
    const inset = (r[across + 2] - r[across]) * REMOVE_INSET;
    return across ? [r[0], r[1] + inset, r[2], r[3] - inset] : [r[0] + inset, r[1], r[2] - inset, r[3]];
  });
}

const MAX_GAP = 3; // two paragraphs further apart than this many line spacings don't follow each other

/** How far `para`'s last baseline is from the next paragraph's first in the same column and size (or as with the one before), else its line spacing. */
function gapAfter(lines, para, leading) {
  const [first, last] = [para[0], para.at(-1)];
  const gaps = [[last, neighbour(lines, last, 1)], [first, neighbour(lines, first, -1)]]
    .filter(([own, l]) => l && Math.abs(l.size - own.size) <= own.size * SAME_SIZE)
    .map(([own, l]) => Math.abs(l.baseline - own.baseline)).filter((gap) => gap >= leading * 0.9 && gap <= leading * MAX_GAP);
  return gaps.length ? Math.min(...gaps) : leading;
}

/** Where a list item's text starts after its marker, or null when the paragraph isn't one. */
function textAfterMarker(first) {
  const marker = first.horizontal ? markerOf(first.text) : null;
  return marker ? first.chars[[...first.text].findIndex((c, i, all) => all.slice(0, i).join("").length >= marker.length)]?.origin[0] ?? null : null;
}

/** The parts of a paragraph's layout that tell what's around it: what moves when it grows, how low it may go, and its row in a table. `left` is its left edge. */
function surroundings({ lines, images, bounds, drawings, nearby, body }, para, leading, left) {
  const [first] = para;
  const [top, bottom] = [Math.min(...para.map((l) => l.bbox[1])), Math.max(...para.map((l) => l.bbox[3]))];
  const footer = footerTop(lines, images, drawings, bounds, nearby);
  const groupOf = (line) => groupIn(lines, line, bounds, drawings);
  const below = !first.horizontal ? null : (first.cell ? blockUnderRow : blockBelow)(lines, images, drawings, para, bounds, footer, groupOf);
  // nothing beside it on the page that has an order of its own
  const isAlone = below ? below.isBesideFigure || (below.rect[0] <= bounds[0] && below.rect[2] >= bounds[2])
    : !lines.some((l) => l.text.trim() && !para.includes(l) && l.bbox[1] < bottom && l.bbox[3] > top && (l.bbox[2] < left || l.bbox[0] > first.right));
  const cell = below && first.cell; // (a row that runs off the page can't get taller: its text is like any other)
  // how low text may go
  const limit = below?.limit ?? (footer !== null && footer > bottom ? footer - first.size : lowestText(bottom, contentTop(lines, images, bounds), bounds));
  return {
    below, limit,
    spaceBelow: cell ? limit - below.bottom : Math.min(spaceBelow(lines, [...images, ...drawings], para, bounds), below ? Infinity : limit - bottom),
    cell: cell && rowAround(para, boxesInCells(lines, images), drawings, leading, (l) => groupOf(l)[0] === l), // in a table
    contentTop: body?.contentTop ?? contentTop(lines, images, bounds), // where a page's content starts
    items: body?.items ?? [], // what's on the page, see blockItems
    alone: isAlone ? bounds : null, // the page's sides, where what doesn't fit can run on into the next page
  };
}
/** What has its place in a table's cells beside their text: pictures, and text that runs up the page. */
const boxesInCells = (lines, images) => [...images, ...lines.filter((l) => !l.horizontal && l.text.trim()).map((l) => l.bbox)];

/** The paragraph the line `clicked` belongs to, with everything replaceParagraph needs; `p` is the click (page space). */
function describeParagraph(read, pageIndex, clicked, p, para = collectParagraph(read.lines, clicked, read.bounds, read.drawings)) {
  const { lines, hidden, images, bounds, drawings, toUser, fonts, page } = read;
  const all = [...lines, ...hidden]; // (it may get as wide as the words of a scan, not run into them)
  const { text, starts, original, runs, styles } = joinLines(para);
  const [dx, dy] = clicked.dir;
  const along = ([x, y]) => x * dx + y * dy;
  const caretInLine = clicked.chars.filter((ch) => {
    const q = ch.quad;
    return along([(q[0] + q[2]) / 2, (q[1] + q[3]) / 2]) < along(p);
  }).length;
  const lineIndex = para.indexOf(clicked);
  const caret = Math.min(text.length, Math.max(0, starts[lineIndex] + caretInLine));

  const first = para[0];
  const leading = para.length > 1
    ? (para.at(-1).baseline - first.baseline) / (para.length - 1) : nearbyLeading(lines, first);
  const { align, column } = alignmentOf(lines, drawings, para, bounds);
  const right = column?.[1] ?? (first.cell ? writingRightInCell(para) : first.horizontal ? writingRight(all, images, drawings, para, columnRight(all, para, bounds), leading, bounds) : Infinity);
  const itemLeft = textAfterMarker(first);
  const bodyLeft = para[1]?.left ?? itemLeft ?? first.left; // (a one-line item hangs like others do)
  const editLeft = Math.min(first.left, bodyLeft, column?.[0] ?? Infinity);
  const top = Math.min(...para.map((l) => l.bbox[1]));
  const bottom = Math.max(...para.map((l) => l.bbox[3]));
  const editRight = Number.isFinite(right) ? right : Math.max(...para.map((l) => l.bbox[2]));
  const [ux, uy] = [toUser[0] * dx + toUser[2] * dy, toUser[1] * dx + toUser[3] * dy];

  const marks = [...new Set(para.flatMap((l) => l.chars.flatMap((ch) => [...(ch.underline?.parts ?? []), ...(ch.strike?.parts ?? [])])))];
  const place = { text, original, size: first.size, toUser, layout: { dir: clicked.dir } };

  return {
    pageIndex,
    text,
    caret,
    point: apply(toUser, p), // finds it again
    starts: para.map((l) => [l.left, l.baseline]), // each line's, page space
    fonts, // the raw names of the page's fonts
    lineCount: para.length,
    rect: Rect.transform([editLeft, top, editRight, bottom], toUser),
    removeRects: para.flatMap(removalRects),
    removeMarks: marks, // the lines that underline it or strike it through; they're drawn again
    links: linksOver(page, place), // [{annot, range, url}]
    layout: {
      firstPage: first.horizontal ? [first.left, first.baseline] : first.chars[0].origin, // first baseline start, page space
      firstLeft: first.left, bodyLeft, right, leading, dir: clicked.dir,
      baselines: first.horizontal ? para.map((l) => l.baseline - first.baseline) : [0], // each line's, below the first
      itemLeft, // where the text after a list marker starts
      gap: gapAfter(lines, para, leading), // from its last line to a next paragraph like it
      above: neighbour(lines, first, -1)?.bbox[3] ?? null, // the bottom of what's above it
      align, columnLeft: column?.[0], // "left", "center", "right" or "justify"; where a centred or right column starts
      ...surroundings(read, para, leading, editLeft),
      ascent: first.chars[0].origin[1] - first.bbox[1], // how far the first baseline is below its top
    },
    toUser,
    angle: (Math.atan2(uy, ux) * 180) / Math.PI,
    size: first.size,
    color: first.color,
    font: first.font,
    runs, // [{text, style}] covering `text`; style indexes `styles`
    original, // where the text's lines and letters are now (see joinLines), so unchanged lines can stay exactly so
    styles: styles.map((s) => ({ ...s, spacing: spacingOf(s.key, lines, para, align) })), // [{font, size, color, rise, spacing}]
  };
}

const NEW_TEXT = { size: 12, color: [0], font: { ...describeFont("Helvetica"), rawName: null } };
const NEW_TEXT_MARGIN = 36;    // pt; new text wraps this far from the page's edge...
const NEW_TEXT_MIN_WIDTH = 6;  // ...but gets at least this many font sizes of room
const ASCENT = 0.8;            // a letter reaches about this many font sizes above its baseline
const DEPTH = 0.25;            // ...and this many below
const MIDDLE = (ASCENT - DEPTH) / 2;

/**
 * An empty paragraph to type new text into, starting at `point` (PDF user space) and looking like the text
 * nearest to it; in an empty cell of a table it starts where text there would. Same shape as findParagraph's result. `isPicture`: the page
 * shows pictures but no text (a scan). `isOverWords`: there are words at that point, but they're hidden: what shows is part of a picture (see readPage).
 */
export function newParagraph(bytes, pageIndex, point) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(pageIndex);
    return describeNew(pdf, readAll(page), pageIndex, apply(page.getTransform(), point));
  } finally {
    pdf.destroy();
  }
}

/** The same for a page that's `read`, at `clicked` (page space). */
function describeNew(pdf, read, pageIndex, clicked) {
  const { lines, hidden, images, pictures, bounds, drawings, toUser, fonts } = read;
  const all = [...lines, ...hidden];
  const inCell = emptyLineAt(lines, clicked, boxesInCells(lines, images), drawings, (l) => nearbyLeading(lines, l));
  const [x, y] = inCell ? [inCell.column[0], clicked[1]] : clicked;
  const words = all.filter((l) => l.horizontal && l.text.trim());
  const away = ({ bbox: [x0, y0, x1, y1] }) => Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(y0 - y, 0, y - y1));
  const model = inCell?.line ?? (words.length ? words.reduce((a, b) => (away(b) < away(a) ? b : a)) : null);
  const isIcon = model?.font.name.startsWith("Type3 (");
  // (hidden words tell how large what shows there is; their letters may have no shape, or a colour that wouldn't show)
  const look = !model ? {} : hidden.includes(model) ? { size: model.size } : isIcon ? { size: model.size, color: model.color } : model;
  const { size, color, font } = { ...NEW_TEXT, ...look };
  const leading = model ? nearbyLeading(all, model) : size * DEFAULT_LEADING;
  const baseline = inCell?.line.baseline ?? y + size * MIDDLE; // the click is the middle of the line
  const [top, bottom] = [baseline - size * ASCENT, baseline + size * DEPTH];
  const beside = words.filter((l) => l.left > x && l.bbox[1] < bottom && l.bbox[3] > top).map((l) => l.left - size / 2);
  const right = inCell?.column[1] ?? Math.min(bounds[2], Math.max(x + size * NEW_TEXT_MIN_WIDTH, Math.min(bounds[2] - NEW_TEXT_MARGIN, ...beside)));
  const nextTop = Math.min(bounds[3], ...words.filter((l) => l.bbox[1] > y && l.bbox[0] < right && l.bbox[2] > x).map((l) => l.bbox[1]));
  const [ux, uy] = [toUser[0], toUser[1]];
  return {
    pageIndex, text: "", caret: 0, fonts, isNew: true, isPicture: !words.length && pictures > 0, isOverWords: hidden.some((l) => inside(l.bbox, clicked)),
    lineCount: 1,
    rect: Rect.transform([x, top, right, bottom], toUser),
    point: apply(toUser, clicked), starts: [], removeRects: [], removeMarks: [], links: [],
    layout: {
      itemLeft: null, gap: size * DEFAULT_LEADING, above: null,
      firstPage: [x, baseline], firstLeft: x, bodyLeft: x, right, dir: [1, 0], baselines: [0],
      leading, ascent: size * ASCENT,
      align: "left", columnLeft: undefined, spaceBelow: nextTop - bottom, below: null, cell: null,
      limit: bounds[3], contentTop: contentTop(lines, images, bounds),
      ...(inCell && { align: inCell.align, columnLeft: inCell.align === "left" ? undefined : x, ...surroundings(read.nearby ? read : withNeighbours(pdf, pageIndex, read), [inCell.line], leading, x) }),
    },
    toUser, angle: (Math.atan2(uy, ux) * 180) / Math.PI,
    size, color, font,
    runs: [], original: { lines: [], advances: [], joined: [], boxes: [] },
    styles: [{ font, size, color, rise: 0, spacing: { pairs: new Map(), track: 0, space: null } }],
  };
}

/**
 * Every paragraph of the document, page by page, top to bottom: [{pageIndex, text, runs, point, isHidden}]. `point` (PDF user space)
 * finds it again with findParagraph, but not when it `isHidden`: those are the words on each page that can't be edited (see readPage), and come last.
 * A long document takes seconds, so it pauses now and then to keep the app responsive.
 */
export async function allParagraphs(bytes) {
  const pdf = openPdf(bytes);
  try {
    const out = [];
    let since = performance.now();
    for (let pageIndex = 0; pageIndex < pdf.countPages(); pageIndex++) {
      if (performance.now() - since > MAX_BUSY_MS) {
        await new Promise((resolve) => setTimeout(resolve));
        since = performance.now();
      }
      const page = pdf.loadPage(pageIndex);
      // only what the page itself draws: words in notes and form fields aren't page text
      const read = readPage(page, (letters) => tellApart(page, fontsOn(page), letters), once(page.toDisplayList(false), (list) => list.toStructuredText("preserve-whitespace")));
      const lines = withCells(page, read.lines);
      const [bounds, { drawings }, toUser] = [page.getBounds(), readDrawings(page), Matrix.invert(page.getTransform())];
      const seen = new Set();
      for (const line of [...lines, ...read.hidden]) {
        if (seen.has(line) || line.wmode !== 0 || !line.text.trim()) continue;
        const isHidden = read.hidden.includes(line);
        const para = collectParagraph(isHidden ? read.hidden : lines, line, bounds, drawings);
        // grouping from another line can reach lines already listed; those words must not be found twice
        const own = para.some((l) => seen.has(l)) ? [line] : para;
        for (const l of own) seen.add(l);
        const { quad: q } = line.chars.find((ch) => ch.c.trim());
        const { text, runs } = joinLines(own);
        out.push({ pageIndex, isHidden, text, runs, point: apply(toUser, [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4]) });
      }
    }
    return out;
  } finally {
    pdf.destroy();
  }
}

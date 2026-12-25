// Text that no longer fits on its page runs on into the next one, as in a word processor: the page inserted for it
// (textedit-pdf.js) is merged into the page after it, whose own text moves down, and so on until all of it fits. The last rows of a
// table go into the rest of it, if that's where the next page starts.
import { putAnnotsBack } from "./textedit-annots.js";
import { cutOut, isDark, keptAbove, moveBlock, moveDown, pieceOf, placePiece, splitPage, withAnnotsAside } from "./textedit-cut.js";
import { bytesOf } from "./mupdf-memory.js";
import { coversPage, edgeToEdge, isScan, isVisible, loadDoc, openPdf, saveDoc } from "./textedit-lines.js";
import { bodyOf, lowestCut, neighbours } from "./textedit-page.js";
import { nearbyLeading, readAll } from "./textedit-read.js";
import { rowEdges } from "./textedit-table.js";

// shortcut: after this many pages the rest gets a page of its own; each takes a few hundred ms on a large file
const MAX_PAGES = 15;
const NEAR = 2;               // pt
const CLEAR = 0.1;            // pt; a cut keeps this far from a line's edge
const CHAPTER_SIZE = 1.35;    // a page starting with text this much larger than the text running on starts a chapter
const PARAGRAPH_GAP = 1.5;    // line spacings between two paragraphs
const HEADING_GAP = 2;        // over a heading there's this many times the space that's under it, and a line's height

const top = (box) => box[1];
const bottom = (box) => box[3];
const near = (a, b) => Math.abs(a - b) <= NEAR;
const byBaseline = (a, b) => a.baseline - b.baseline;

/** The space between the last line running on and the first line of the page it runs into, whose body this is. */
function gapBetween(last, first, { lines, items }) {
  const leading = nearbyLeading(lines, first);
  const goesOn = Math.abs(last.size - first.size) < 0.5 && !/[.!?:;…”"')\]]\s*$/.test(last.text) && /^\s*\p{Ll}/u.test(first.text);
  const between = leading * (goesOn ? 1 : PARAGRAPH_GAP) - (bottom(last.bbox) - last.baseline) - (first.baseline - top(first.bbox));
  if (!items.some(([start, , isHeading]) => isHeading && start === top(first.bbox))) return between;
  const text = Math.min(...items.filter(([start, , isHeading]) => !isHeading && start > first.baseline).map(([start]) => start));
  const end = Math.max(...items.filter(([start, , isHeading]) => isHeading && start < text).map(([, low]) => low));
  return Math.max(between, (text - end) * HEADING_GAP + bottom(first.bbox) - top(first.bbox));
}

/**
 * Merge page `index`, inserted for text that no longer fit, into the pages after it. `rows`, when that's the last rows of a table: see splitPage.
 * @returns {Promise<{bytes: Uint8Array, newPage: number|null, lastPage: number|null, down: number}>} `newPage`: the page still
 *   added in the end, if any; `lastPage`: the last page (before that one) whose text moved, null when none did; `down`: how
 *   much further down what was on page `index` is now
 */
export async function runOn(bytes, index, rows = null) {
  let lastPage = null;
  let newPage = index;
  let down = 0;
  for (let hops = 0; hops < MAX_PAGES && newPage !== null; hops++) {
    const merged = await mergeInto(bytes, newPage, rows);
    if (!merged) break;
    if (!hops) ({ down } = merged);
    lastPage = newPage;
    newPage = merged.hasRest ? newPage + 1 : null;
    ({ bytes, rows } = merged);
  }
  if (lastPage === null) return { bytes, newPage, lastPage, down };
  const pdf = openPdf(bytes); // every piece that moved brought its own copy of the fonts: make them one again
  try {
    return { bytes: bytesOf(pdf.saveToBuffer("garbage=4,compress")), newPage, lastPage, down };
  } finally {
    pdf.destroy();
  }
}

/** The text of each row of a table. */
function rowTexts(table) {
  const edges = rowEdges(table);
  return edges.slice(1).map((end, i) => table.cells.filter(({ rect }) => top(rect) > edges[i].at - 1 && bottom(rect) < end.at + 1)
    .map(({ col, lines }) => `${col} ${lines.map((l) => l.text.trim()).join(" ")}`).sort().join("|"));
}

/**
 * Where rows of `table` go into the rest of it, when that's what the body of a page starts with: {edge: of its rows, headers: how many of them, above
 * that, are the table's first ones again}, or null.
 */
function restOf(table, { lines, start }) {
  const rest = lines.map((l) => l.cell?.table).filter(Boolean).reduce((a, b) => (a && top(a.bbox) <= top(b.bbox) ? a : b), null);
  if (!rest || !near(top(rest.bbox), start) || rest.xs.length !== table.xs.length || !rest.xs.every((x, i) => near(x, table.xs[i]))) return null;
  const [texts, own] = [rowTexts(rest), rowTexts(table)];
  const headers = texts.findIndex((text, i) => !/\p{L}|\d/u.test(text.replace(/(^|\|)\d+ /g, "")) || text !== own[i]);
  return { edge: rowEdges(rest)[headers === -1 ? 0 : headers], headers: Math.max(0, headers) };
}

/**
 * How what's on page `index` goes into the page after it: {next: that one's body, rect: what goes, up: how far down the page, area: what goes `down`
 * points lower there, from: where that may be cut in two, drop: the header there that the table brings along itself, or null}, or null when it keeps a page of its own.
 */
function meetingOf(bytes, index, rows) {
  const pdf = openPdf(bytes);
  try {
    if (index + 1 >= pdf.countPages()) return null;
    const [page, after] = [index, index + 1].map((i) => pdf.findPage(i));
    const same = (key) => String(page.getInheritable(key)) === String(after.getInheritable(key)) || after.getInheritable(key).isNull();
    if (!same("MediaBox") || !same("CropBox") || (after.getInheritable("Rotate").isNumber() && after.getInheritable("Rotate").asNumber() % 360 !== 0)) return null;
    const { lines, images, drawings, bounds } = readAll(pdf.loadPage(index));
    const read = readAll(pdf.loadPage(index + 1));
    const next = { ...read, ...bodyOf(read, neighbours(pdf, index + 1)) };
    const shown = lines.filter(isVisible).sort(byBaseline);
    if (!next.isWhole || isScan(next.hidden, bounds) || !(shown.length || rows) || isDark(pdf.loadPage(index)) !== isDark(pdf.loadPage(index + 1))) return null;
    // the page's background doesn't count, or slices of it that came along
    const boxes = [...shown.map((l) => l.bbox), ...images.filter((b) => !coversPage(b, bounds)), ...drawings.filter((b) => !edgeToEdge(b, bounds))];
    const [from, to] = [Math.min(...boxes.map(top)), Math.max(...boxes.map(bottom))];
    const under = (at, from = at) => ({ rect: [bounds[0], at, bounds[2], next.floor], from });
    const whole = shown.at(-1)?.cell?.table; // it went over with its header, and maybe with what's above it
    const { table, over } = rows ?? (whole && near(bottom(whole.bbox), to) ? { table: whole, over: whole } : {});
    const rest = table && restOf(table, next);
    if (rest) {
      const edges = rowEdges(over);
      const last = edges.at(-1);
      if (rows && rest.headers) { // under the header there, whose line stays
        const [up, down] = [rest.edge.at - edges[0].at, last.at - edges[0].at];
        return { next, rect: [bounds[0], Math.max(edges[0].bottom, rest.edge.bottom - up), bounds[2], last.bottom + CLEAR], up, down, from: rest.edge.at,
          area: under(rest.edge.bottom + CLEAR, rest.edge.top - CLEAR), drop: null };
      }
      const start = Math.min(from, edges[0].top);
      const up = next.start - start;
      const down = last.at + up - rest.edge.at;
      return { next, rect: [bounds[0], start - CLEAR, bounds[2], Math.min(last.top, rest.edge.top + down - up)], up, down, from: rest.edge.at,
        area: under(rest.edge.top - CLEAR), drop: rest.headers ? [bounds[0], next.start - CLEAR, bounds[2], rest.edge.top - CLEAR] : null };
    }
    if (bounds[2] - bounds[0] > bounds[3] - bounds[1] || !shown.length) return null; // slides: each page stands alone
    const [first] = [...next.lines].sort(byBaseline);
    if (first.size > shown.at(-1).size * CHAPTER_SIZE) return null;
    return { next, rect: [bounds[0], from, bounds[2], to], up: next.start - from, down: to - from + gapBetween(shown.at(-1), first, next), from: next.cut, area: under(next.cut), drop: null };
  } finally {
    pdf.destroy();
  }
}
/** Put what's on page `index` at the top of the next page's body; what that pushes out gets the page after it. */
async function mergeInto(bytes, index, rows) {
  const meeting = meetingOf(bytes, index, rows);
  if (!meeting) return null;
  const { next, rect, up, down, area, from, drop } = meeting;
  const { toUser, floor, limit, lowest, start } = next;
  const [x0, at, x1] = area.rect;
  const cut = lowest + down <= limit ? null : lowestCut(next.items, from, down, limit);
  const split = cut && bottom(rect) + up <= limit && (cut.at > from || at > from) ? await splitPage(bytes, { pageIndex: index + 1, toUser }, cut, [x0, start, x1, floor], next.contentTop) : null;
  if (lowest + down > limit && !split) return null; // a page of its own is as good

  const aside = withAnnotsAside(split?.bytes ?? bytes, index, index + 1);
  const { kept, block } = moveBlock(drop ? cutOut(aside, index + 1, drop).kept : aside, index + 1, area, down);
  const doc = await loadDoc(kept);
  const [page, after] = [doc.getPage(index), doc.getPage(index + 1)];
  /** Draw what's in `box` on page `i` of the document `bytesOf`. */
  const place = (bytesOf, i, box, by) => placePiece(doc, after, { pageIndex: i, toUser }, bytesOf, box, moveDown({ toUser }, by));
  if (block) await place(block, index + 1, keptAbove(area.rect, floor, down), down);
  await place(pieceOf(aside, index, rect), index, rect, up); // on top: a block that was cut out may bring a slice of the paper above it along
  const middle = (box) => (top(box) + bottom(box)) / 2;
  putAnnotsBack(doc, { page, para: { toUser }, movedBy: () => ({ page: after, down: up }) });
  putAnnotsBack(doc, { page: after, para: { toUser }, movedBy: (box) => (middle(box) < at || middle(box) > floor ? null : { page: after, down }) });
  doc.removePage(index);
  return { bytes: await saveDoc(doc), hasRest: Boolean(split), rows: split?.rows ?? null, down: up };
}

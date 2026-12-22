// Text that no longer fits on its page runs on into the next one, as in a word processor: the page inserted for it
// (textedit-pdf.js) is merged into the page after it, whose own text moves down, and so on until all of it fits.
import { PDFDocument } from "pdf-lib";
import * as mupdf from "mupdf";
import { putAnnotsBack, setAside } from "./textedit-annots.js";
import { blockItems, edgeToEdge, footerTop, isRunning, lowestText, nearbyLeading, neighbours, openPdf, readAll } from "./textedit-read.js";
import { insertPageLike, onlyInside, redact } from "./textedit-cut.js";

const { Rect } = mupdf;
// shortcut: after this many pages the rest gets a page of its own; each takes a few hundred ms on a large file
const MAX_PAGES = 15;
const HEADER_BAND = 0.12;     // a running header sits in the top 12% of the page...
const NEAR = 2;               // pt
const RULE_HEIGHT = 3;
const BACKGROUND_SHARE = 0.95; // a drawing over this much of the page is its background
const CHAPTER_SIZE = 1.35;    // a page starting with text this much larger than the text running on starts a chapter
const PARAGRAPH_GAP = 1.5;    // line spacings between two paragraphs

const top = (box) => box[1];
const bottom = (box) => box[3];

/** The lowest gap in `items` (see blockItems) that doesn't follow a heading, above which everything still fits `limit` once moved `down`. */
export function lowestGap(items, from, down, limit) {
  let split = from;
  for (const [t] of items) {
    const above = items.filter(([b]) => b < t);
    if (above.some(([, d]) => d > t || d + down > limit)) continue;
    const end = Math.max(from, ...above.map(([, d]) => d));
    if (above.some(([, d, isHeading]) => isHeading && d >= end - NEAR)) continue;
    split = Math.max(split, (t + end) / 2);
  }
  return split;
}

/** What's on page `index`: its running header left out, its body and where that may reach. Null when it can't be moved. */
function readBody(pdf, index) {
  const read = readAll(pdf.loadPage(index));
  const { lines, images, bounds } = read;
  const [px0, py0, px1, py1] = bounds;
  const area = (px1 - px0) * (py1 - py0);
  const drawings = read.drawings.filter(([a, b, c, d]) => (c - a) * (d - b) < area * BACKGROUND_SHARE);
  const band = py0 + (py1 - py0) * HEADER_BAND;
  const nearby = neighbours(pdf, index);
  const shown = lines.filter((l) => l.text.trim());
  const header = shown.filter((l) => bottom(l.bbox) < band && isRunning(l, nearby));
  const headerBottom = Math.max(py0, ...header.map((l) => bottom(l.bbox)));
  const footer = footerTop(lines, bounds, nearby);
  const floor = footer ?? py1;
  const body = shown.filter((l) => !header.includes(l) && top(l.bbox) < floor);
  if (!body.length) return null;
  const boxes = [...body.map((l) => l.bbox), ...[...images, ...drawings].filter((b) => bottom(b) > headerBottom && top(b) < floor)];
  // the header's rule, box or logo stays with it; any other picture moves with the text
  const firstTop = Math.min(...body.map((l) => top(l.bbox)));
  const ofHeader = (b) => bottom(b) <= firstTop && bottom(b) < band && (bottom(b) - top(b) <= RULE_HEIGHT
    || header.some((l) => top(b) <= l.baseline && bottom(b) >= top(l.bbox))
    || nearby.images.some((o) => o.every((v, i) => Math.abs(v - b[i]) < NEAR)));
  const inside = boxes.filter((b) => !ofHeader(b));
  const start = Math.min(...inside.map(top));
  const above = Math.max(headerBottom, ...boxes.filter((b) => !inside.includes(b)).map(bottom));
  // artwork reaching out of the body (a frame, a side bar) would be cut in two
  if (start < above || inside.some((b) => bottom(b) > floor + 1)) return null;
  const lowest = Math.max(...inside.map(bottom));
  return { lines: body, items: blockItems(body, inside.filter((b) => !body.some((l) => l.bbox === b))), bounds, toUser: read.toUser, start, floor, lowest,
    cut: (above + start) / 2, limit: footer === null ? lowestText(lowest, start, bounds) : footer - body[0].size };
}

/** The space between the last line running on and the first line of the page it runs into. */
function gapBetween(last, first, lines) {
  const leading = nearbyLeading(lines, first);
  const goesOn = Math.abs(last.size - first.size) < 0.5 && !/[.!?:;…”"')\]]\s*$/.test(last.text) && /^\s*\p{Ll}/u.test(first.text);
  const between = leading * (goesOn ? 1 : PARAGRAPH_GAP);
  return between - (bottom(last.bbox) - last.baseline) - (first.baseline - top(first.bbox));
}

const byBaseline = (a, b) => a.baseline - b.baseline;

/**
 * Merge page `index`, inserted for text that no longer fit, into the pages after it.
 * @returns {Promise<{bytes: Uint8Array, newPage: number|null, lastPage: number|null}>} `newPage`: the page still
 *   added in the end, if any; `lastPage`: the last page (before that one) whose text moved, null when none did
 */
export async function runOn(bytes, index) {
  let lastPage = null;
  let newPage = index;
  for (let hops = 0; hops < MAX_PAGES && newPage !== null; hops++) {
    const merged = await mergeInto(bytes, newPage);
    if (!merged) break;
    lastPage = newPage;
    newPage = merged.hasRest ? newPage + 1 : null;
    bytes = merged.bytes;
  }
  if (lastPage === null) return { bytes, newPage, lastPage };
  const pdf = openPdf(bytes); // every piece that moved brought its own copy of the fonts: make them one again
  try {
    return { bytes: pdf.saveToBuffer("garbage=4,compress").asUint8Array().slice(), newPage, lastPage };
  } finally {
    pdf.destroy();
  }
}

/** Put what's on page `index` at the top of the next page's body; what that pushes out gets the page after it. */
async function mergeInto(bytes, index) {
  const pdf = openPdf(bytes);
  let over, next, aside;
  try {
    if (index + 1 >= pdf.countPages()) return null;
    const [page, after] = [index, index + 1].map((i) => pdf.findPage(i));
    const same = (key) => String(page.getInheritable(key)) === String(after.getInheritable(key)) || after.getInheritable(key).isNull();
    if (!same("MediaBox") || !same("CropBox") || (after.getInheritable("Rotate").isNumber() && after.getInheritable("Rotate").asNumber() % 360 !== 0)) return null;
    const { lines, images, drawings, bounds } = readAll(pdf.loadPage(index));
    if (bounds[2] - bounds[0] > bounds[3] - bounds[1]) return null; // slides: each page stands alone
    next = readBody(pdf, index + 1);
    const shown = lines.filter((l) => l.text.trim()).sort(byBaseline);
    if (!next || !shown.length) return null;
    // slices of a tinted page's background that came along don't count
    const boxes = [...shown.map((l) => l.bbox), ...images, ...drawings.filter((b) => !edgeToEdge(b, bounds))];
    over = { last: shown.at(-1), rect: [bounds[0], Math.min(...boxes.map(top)), bounds[2], Math.max(...boxes.map(bottom))] };
    const [first] = [...next.lines].sort(byBaseline);
    if (first.size > over.last.size * CHAPTER_SIZE) return null;
    over.height = over.rect[3] - over.rect[1] + gapBetween(over.last, first, next.lines);
    setAside(pdf, index);
    setAside(pdf, index + 1);
    aside = pdf.saveToBuffer("garbage=compact").asUint8Array().slice();
  } finally {
    pdf.destroy();
  }
  const down = over.height;
  const [x0, , x1] = next.bounds;
  const fits = next.lowest + down <= next.limit;
  const split = fits ? next.floor : lowestGap(next.items, next.cut, down, next.limit);
  if (split <= next.cut || over.rect[3] - over.rect[1] + next.start > next.limit) return null; // a page of its own is as good

  const body = [x0, next.cut, x1, next.floor];
  const doc = await PDFDocument.load(redact(aside, index + 1, [body]));
  const [from, page] = [doc.getPage(index), doc.getPage(index + 1)];
  const { toUser } = next;
  const [overPage, bodyPage] = [(await PDFDocument.load(aside)).getPage(index), (await PDFDocument.load(onlyInside(aside, index + 1, body))).getPage(index + 1)];
  const place = async (target, piece, rect, by) => {
    const [left, b, right, t] = Rect.transform(rect, toUser);
    target.drawPage(await doc.embedPage(piece, { left, bottom: b, right, top: t }, [1, 0, 0, 1, 0, 0]), { x: toUser[2] * by, y: toUser[3] * by });
  };
  const up = next.start - over.rect[1];
  await place(page, bodyPage, [x0, next.cut, x1, split], down);
  await place(page, overPage, over.rect, up); // on top: the body brings a slice of the paper above it along
  let rest = null;
  let restUp = 0;
  if (!fits) {
    rest = insertPageLike(doc, page, index + 2);
    restUp = next.start - Math.min(...next.items.map(([t]) => t).filter((t) => t >= split));
    await place(rest, bodyPage, [x0, split, x1, next.floor], restUp);
  }
  const middle = (box) => (top(box) + bottom(box)) / 2;
  putAnnotsBack(doc, { page: from, para: { toUser }, movedBy: () => ({ page, down: up }) });
  putAnnotsBack(doc, { page, para: { toUser }, movedBy: (box) => {
    if (middle(box) < next.cut || middle(box) > next.floor) return null;
    return rest && middle(box) > split ? { page: rest, down: restUp } : { page, down };
  } });
  doc.removePage(index);
  return { bytes: await doc.save(), hasRest: Boolean(rest) };
}

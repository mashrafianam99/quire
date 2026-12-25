// Cutting pages into pieces that can be drawn again elsewhere as real, searchable content.
import * as mupdf from "mupdf";
import { PDFName, rgb } from "pdf-lib";
import { once } from "./mupdf-memory.js";
import { keepPhotos, prepareRemoval } from "./pdf-removal.js";
import { putAnnotsBack, setAside } from "./textedit-annots.js";
import { hideTallFonts, pageFonts } from "./textedit-fonts.js";
import { loadDoc, openPdf, saveDoc, saved } from "./textedit-lines.js";
import { backgroundOf, boxAt, cutPage, shiftPage } from "./textedit-shift.js";
import { rowsFrom } from "./textedit-table.js";

const { ColorSpace, Matrix, PDFPage, Rect } = mupdf;
const CLEAR = 0.1; // pt; a cut keeps this far from a line's edge

/**
 * Adds pages to `doc` for what page `pageIndex` of `bytes` has no room for: (index) => the new one there. They show the same area as that page, so page
 * space maps the same way on both, and have its background, or else the colour that `paper()` says ([r, g, b]).
 * shortcut: a picture in the background is stored again for them, share it when files grow too big by that.
 */
export async function pagesLike(doc, bytes, pageIndex, paper) {
  const page = doc.getPage(pageIndex);
  const { x, y, width, height } = page.getMediaBox();
  const background = backgroundOf(bytes, pageIndex);
  const drawn = background && await doc.embedPage((await loadDoc(background)).getPage(pageIndex), { left: x, bottom: y, right: x + width, top: y + height }, Matrix.identity);
  const color = drawn ? null : paper();
  return (index) => {
    const added = doc.insertPage(index, [width, height]);
    for (const key of ["MediaBox", "CropBox"]) {
      const box = page.node[key]();
      if (box) added.node.set(PDFName.of(key), box.clone(doc.context));
    }
    if (drawn) added.drawPage(drawn);
    else if (color?.some((v) => v < 1)) added.drawRectangle({ x, y, width, height, color: rgb(...color) });
    return added;
  };
}

/** Draw the part `rect` (page space) of the edited page in `bytesOf` on `target`; `options` takes its top edge. */
export async function placePiece(doc, target, para, bytesOf, rect, options) {
  const [l, b, r, t] = Rect.transform(rect, para.toUser);
  const source = (await loadDoc(bytesOf)).getPage(para.pageIndex);
  target.drawPage(await doc.embedPage(source, { left: l, bottom: b, right: r, top: t }, [1, 0, 0, 1, 0, 0]), options(t));
}
/** Options for placePiece: `d` points down the page (up when negative). */
export const moveDown = ({ toUser: m }, d) => () => ({ x: m[2] * d, y: m[3] * d });
/** The part of a block that's still above `floor` once the block is `by` further down; what's below that is empty, but for the paper behind it. */
export const keptAbove = ([x0, y0, x1, y1], floor, by) => [x0, y0, x1, Math.min(y1, floor - by)];
export const inBlock = ([a, b, c, d], [x0, y0, x1, y1]) => (a + c) / 2 > x0 && (a + c) / 2 < x1 && (b + d) / 2 > y0 && (b + d) / 2 < y1;

// Remove the drawings the rects fully cover, and (unless lineArtOnly) text and image pixels too.
export function redact(bytes, pageIndex, rects, { lineArtOnly = false } = {}) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(pageIndex);
    prepareRemoval(pdf, page);
    const packPhotos = lineArtOnly ? () => {} : keepPhotos(pdf, page);
    let putBack = () => {};
    if (!lineArtOnly) try { putBack = hideTallFonts(page, pageFonts(page)); } catch { /* malformed resources: as MuPDF does it */ }
    for (const r of rects) if (r[2] > r[0] && r[3] > r[1]) page.createAnnotation("Redact").setRect(r);
    page.applyRedactions(false, lineArtOnly ? PDFPage.REDACT_IMAGE_NONE : PDFPage.REDACT_IMAGE_PIXELS,
      PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, lineArtOnly ? PDFPage.REDACT_TEXT_NONE : PDFPage.REDACT_TEXT_REMOVE);
    packPhotos();
    putBack();
    return saved(pdf);
  } finally {
    pdf.destroy();
  }
}

/** The page with only what's inside `rect` (so clipped-away parts, e.g. the footer, aren't copied as hidden text), by blanking the rest. */
function onlyInside(bytes, pageIndex, [x0, y0, x1, y1]) {
  const pdf = openPdf(bytes);
  let bounds;
  try { bounds = pdf.loadPage(pageIndex).getBounds(); } finally { pdf.destroy(); }
  const [px0, py0, px1, py1] = bounds;
  return redact(bytes, pageIndex, [[px0, py0, px1, y0], [px0, y0, x0, py1], [x1, y0, px1, py1], [x0, y1, x1, py1]]);
}

/**
 * Page `pageIndex` without what's in `rect` (page space): `kept`; and with only that, for placePiece: `block`. A line at its top that ends
 * above `edge` is in both.
 */
export function cutOut(bytes, pageIndex, rect, edge = rect[1]) {
  const [x0, from, x1, floor] = rect;
  const under = [x0, edge, x1, floor];
  const [kept, block] = [cutPage(bytes, pageIndex, under, false, from), cutPage(bytes, pageIndex, rect, true)];
  return kept && block ? { kept, block } : { kept: redact(bytes, pageIndex, [under]), block: onlyInside(bytes, pageIndex, rect) };
}

/** The page with only what's in `rect`, for placePiece. */
export const pieceOf = (bytes, pageIndex, rect) => cutPage(bytes, pageIndex, rect, true) ?? onlyInside(bytes, pageIndex, rect);

/** Whether most of a page is dark: what's written on it wouldn't show on a light one. */
export const isDark = (page) => once(page.toPixmap(Matrix.scale(0.1, 0.1), ColorSpace.DeviceGray, false), (pixmap) => {
  const pixels = pixmap.getPixels();
  return pixels.reduce((sum, v) => sum + v, 0) < pixels.length * 128;
});

/** The colour in `rect` (page space), as [r, g, b] 0–1: the most common one there. */
export function paperColor(bytes, pageIndex, rect) {
  const pdf = openPdf(bytes);
  try {
    const counts = new Map();
    once(pdf.loadPage(pageIndex).toPixmap(Matrix.identity, ColorSpace.DeviceRGB, false), (pixmap) => {
      const [pixels, stride, left, top] = [pixmap.getPixels(), pixmap.getStride(), pixmap.getX(), pixmap.getY()];
      for (let y = Math.max(0, Math.floor(rect[1] - top)); y < Math.min(pixmap.getHeight(), rect[3] - top); y++) {
        for (let x = Math.max(0, Math.floor(rect[0] - left)); x < Math.min(pixmap.getWidth(), rect[2] - left); x++) {
          const at = y * stride + x * 3;
          const color = (pixels[at] << 16) | (pixels[at + 1] << 8) | pixels[at + 2];
          counts.set(color, (counts.get(color) ?? 0) + 1);
        }
      }
    });
    const [color] = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a), [0xffffff, 0]);
    return [color >> 16, (color >> 8) & 255, color & 255].map((v) => v / 255);
  } finally {
    pdf.destroy();
  }
}

/**
 * Page `pageIndex` with what's in `area` (an Area, see textedit-shift.js) moved `by` points down, and the box around it
 * made longer: `kept`. Where that can't be done in place, the page is split: see splitBlock.
 */
export function moveBlock(bytes, pageIndex, area, by) {
  const kept = shiftPage(bytes, pageIndex, { areas: [{ ...area, by }] });
  return kept ? { kept } : splitBlock(bytes, pageIndex, area, area.isPlain ? area.deco : null);
}

/**
 * Split a page: `kept` without what's in an area, `block` with only that. With a
 * decoration `deco` around the paragraph, its part above the cut becomes `top` and leaves `kept`,
 * along with the decoration's drawings, so the box can be drawn again taller or shorter.
 */
function splitBlock(bytes, pageIndex, { rect: [x0, cut, x1, floor], from = cut }, deco) {
  const { kept, block } = cutOut(bytes, pageIndex, [x0, from, x1, floor], cut);
  if (!deco) return { kept, block };
  const topRect = [deco[0], deco[1], deco[2], cut];
  const without = redact(redact(kept, pageIndex, [topRect]), pageIndex, [deco], { lineArtOnly: true });
  return { kept: without, block, top: onlyInside(bytes, pageIndex, topRect), topRect };
}

/** The document with the links and notes of these pages set aside, for putAnnotsBack. */
export function withAnnotsAside(bytes, ...pages) {
  const pdf = openPdf(bytes);
  try {
    for (const index of pages) setAside(pdf, index);
    return saved(pdf);
  } finally {
    pdf.destroy();
  }
}

/**
 * Put what's under a cut of page `pageIndex` (see lowestCut), between the sides and above the foot of `rect`, on a new page like it after it, where it starts at
 * `contentTop`. {bytes, moves: see readAgain, rows: when a table was cut, {table: as it was, over: its rows that went over, as they are there (see rowsFrom)}, else null}.
 * Null when it can't be cut.
 */
export async function splitPage(bytes, { pageIndex, toUser }, { at, top, bottom, start, last, table, row }, [x0, , x1, floor], contentTop) {
  const goes = [x0, top - CLEAR, x1, floor];
  const { kept: without, block } = cutOut(withAnnotsAside(bytes, pageIndex), pageIndex, goes, bottom + CLEAR); // (the line at the cut is in both)
  // the table's sides, and what's behind it, end at the cut
  const end = table?.bbox[3];
  const kept = table ? shiftPage(without, pageIndex, { areas: [{ rect: [x0, end - CLEAR, x1, floor], by: at - end }] }) : without;
  if (!kept) return null;
  const doc = await loadDoc(kept);
  const page = doc.getPage(pageIndex);
  const added = (await pagesLike(doc, bytes, pageIndex, () => paperColor(kept, pageIndex, [x0, start, x1, last])))(pageIndex + 1); // (the colour it was on)
  const down = contentTop - start;
  const place = { pageIndex, toUser };
  await placePiece(doc, added, place, block, goes, moveDown(place, down));
  putAnnotsBack(doc, { page, para: place, movedBy: (box) => (inBlock(box, goes) ? { page: added, down } : null) });
  return {
    bytes: await saveDoc(doc),
    moves: [(p) => (p.pageIndex === pageIndex && inBlock(boxAt(p), goes) ? { ...p, pageIndex: pageIndex + 1, y: p.y + down } : p)],
    rows: row ? { table, over: rowsFrom(table, at, down) } : null,
  };
}

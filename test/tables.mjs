// Pages with a table for the tests, and what a page shows.
import assert from "node:assert/strict";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import * as mupdf from "mupdf";
import { readDrawings } from "../src/textedit-lines.js";

export const HEIGHT = 800;
export const [PAD, SIZE, LEADING] = [6, 11, 14];
/** One red pixel, as PNG. */
export const DOT = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
export const near = (a, b, tol = 1) => Math.abs(a - b) < tol;
export const helvetica = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
/** How wide a column is that `text` fills. */
export const widthFor = (text) => 2 * PAD + helvetica.widthOfTextAtSize(text, SIZE);
/** The columns' edges when each is as wide as one of these texts. */
export const edgesFor = (...texts) => texts.reduce((xs, text) => [...xs, xs.at(-1) + widthFor(text)], [60]);
export const XS = [60, 180, 380, 540];

/** How tall a row with these cells is, and where each of its rows starts (from the top of the page). */
export const heightOf = (row, pad = PAD) => 2 * pad + Math.max(...row.map((cell) => cell.length)) * LEADING;
export const topsOf = (rows, top, pad, extra = []) => rows.reduce((tops, row, r) => [...tops, tops.at(-1) + heightOf(row, pad) + (extra[r] ?? 0)], [top]);

/**
 * A page with a table; `rows` holds the lines of each cell, and places are from the top of the page. The borders are drawn
 * across the whole table, or with `pieces` cell by cell. `align` is each column's: 0 left, 0.5 centred, 1 right; `valign`
 * where the text of the lower cells is: 0 at the top, 0.5 in the middle. `fills` are the rows' colours. `merged`: [row, column]
 * pairs that go on in the row below, with no line between them. `extra`: how much higher than its text each row is. `draw` can
 * put more on the page, also another table; `under` draws before it. `ink`: the lines' `color` and `opacity`.
 */
export async function tablePdf({ draw = () => {}, ink = { color: rgb(0.4, 0.4, 0.4) }, under = () => {}, ...first }) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, HEIGHT]);
  const line = (x0, y0, x1, y1) => page.drawLine({ start: { x: x0, y: HEIGHT - y0 }, end: { x: x1, y: HEIGHT - y1 }, thickness: 1, ...ink });
  const text = (t, x, y) => page.drawText(t, { x, y: HEIGHT - y, size: SIZE, font });
  /** Draws a table, and gives where its rows start. */
  const table = ({ rows, xs = XS, top = 100, pad = PAD, pieces = false, align = [], valign = 0, fills = [], merged = [], extra }) => {
    const isOpen = (r, c) => merged.some(([mr, mc]) => mr === r && mc === c);
    const tops = topsOf(rows.map((row, r) => row.map((cell, c) => (isOpen(r, c) ? [""] : cell))), top, pad, extra); // (a merged cell's text has both rows)
    fills.forEach((color, r) => color && page.drawRectangle({ x: xs[0], y: HEIGHT - tops[r + 1], width: xs.at(-1) - xs[0], height: tops[r + 1] - tops[r], color: rgb(...color) }));
    if (pieces || merged.length) {
      rows.forEach((row, r) => row.forEach((_, c) => {
        if (!isOpen(r - 1, c)) line(xs[c], tops[r], xs[c + 1], tops[r]);
        if (!isOpen(r, c)) line(xs[c], tops[r + 1], xs[c + 1], tops[r + 1]);
        for (const x of [xs[c], xs[c + 1]]) line(x, tops[r], x, tops[r + 1]);
      }));
    } else {
      for (const y of tops) line(xs[0], y, xs.at(-1), y);
      for (const x of xs) line(x, top, x, tops.at(-1));
    }
    rows.forEach((row, r) => row.forEach((cell, c) => {
      const bottom = isOpen(r, c) ? tops[r + 2] : tops[r + 1];
      const free = bottom - tops[r] - 2 * pad - cell.length * LEADING;
      cell.forEach((t, i) => {
        const spare = xs[c + 1] - xs[c] - 2 * PAD - font.widthOfTextAtSize(t, SIZE);
        text(t, xs[c] + PAD + spare * (align[c] ?? 0), tops[r] + pad + 10 + i * LEADING + free * valign);
      });
    }));
    return tops;
  };
  under({ page });
  const tops = table(first);
  await draw({ page, text, tops, font, table });
  return doc.save();
}

/** The words on a page, each with where it starts, and the bounds of its pictures and of what's drawn. */
export function shownOn(bytes, pageIndex = 0) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const page = doc.loadPage(pageIndex);
    const words = [];
    const pictures = [];
    let isInWord = false;
    page.toStructuredText("preserve-whitespace,preserve-images").walk({
      onImageBlock(box) { pictures.push(["picture", ...box]); },
      beginLine() { isInWord = false; },
      onChar(c, [x, y]) {
        if (c.trim() && isInWord) words.at(-1)[0] += c;
        else if (c.trim()) words.push([c, x, y]);
        isInWord = Boolean(c.trim());
      },
    });
    return [...words, ...pictures, ...readDrawings(page).drawings.map((box) => ["drawing", ...box])];
  } finally {
    doc.destroy();
  }
}

/** The colours [r, g, b] a page shows at these places [x, y] (in points, from its top left corner). */
export function coloursAt(bytes, index, places) {
  const pixmap = mupdf.Document.openDocument(bytes, "application/pdf").loadPage(index).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
  const [pixels, stride] = [pixmap.getPixels(), pixmap.getStride()];
  return places.map(([x, y]) => [...pixels.slice(y * stride + x * 3, y * stride + x * 3 + 3)]);
}
/** Whether two such colours look the same. */
export const isNear = (a, b) => a.every((v, i) => near(v, b[i], 4));

/** Check that page `pageIndex` shows what the first page of another document does, in the same places. */
export function assertSame(actual, expected, pageIndex = 0) {
  const isSame = ([a, ...p], [b, ...q]) => a === b && p.every((v, i) => near(v, q[i], 0.6));
  const extra = shownOn(actual, pageIndex);
  const missing = shownOn(expected).filter((item) => {
    const i = extra.findIndex((own) => isSame(own, item));
    if (i !== -1) extra.splice(i, 1);
    return i === -1;
  });
  const listed = (items) => items.map(([what, ...place]) => `${what} ${place.map((v) => v.toFixed(1)).join(" ")}`);
  assert.deepEqual({ missing: listed(missing), extra: listed(extra) }, { missing: [], extra: [] });
}

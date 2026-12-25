// Adding rows to a table on a page, and deleting them. For a new one what's below goes down, so that the row there (its shade, its sides) gets taller, and a line like the
// others divides it. What's below a deleted one comes up.
import * as mupdf from "mupdf";
import { fill, popGraphicsState, pushGraphicsState, rectangle, rgb, setFillingColor } from "pdf-lib";
import { putAnnotsBack } from "./textedit-annots.js";
import { hasRoom, underRow } from "./textedit-below.js";
import { breakPage, pagesOf } from "./textedit-break.js";
import { withAnnotsAside } from "./textedit-cut.js";
import { loadDoc, saveDoc } from "./textedit-lines.js";
import { cutRow, downOf, shiftPage, stepOf } from "./textedit-shift.js";
import { isPlacedIn } from "./textedit-table.js";

const { Rect } = mupdf;
const WHY = {
  joined: "A cell here is joined across several rows, so Quire can't add a row in the middle of it. Try the row under it.",
  unlined: "There's no line between rows here, so Quire can't add one.",
  full: "There's no room for another row on this page, and this table can't go on on a new one.",
  stuck: "This page is drawn in a way that Quire can't make room for another row.",
};
const WHY_KEPT = {
  joined: "A cell here is joined across several rows, so Quire can't delete just one of them.",
  unlined: "There's no line between rows here, so Quire can't tell which part to delete.",
  stuck: "This page is drawn in a way that Quire can't take a row out of the table.",
};
const DASHES = { dot: [1, 2], dash: [3, 5] }; // how long each piece is, and how far on the next one starts, in widths of the line; shortcut: dashes aren't measured, do when their length matters
const refuse = (why) => { throw Object.assign(new Error(why), { unsupported: true }); };
const colorOf = (hex) => rgb(...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255));

/**
 * Add an empty row to a table, under the one of `para` (from findParagraph on `bytes`). On a full page what no longer fits goes to the next one.
 * It throws an error with `unsupported` and the reason in plain words where that can't be done.
 * @returns {Promise<{bytes: Uint8Array, place: {pageIndex: number, x: number, y: number}, moves: Function[], newPage: number|null, lastPage: number|null}>}
 *   place: the middle of the row's first cell (page space); moves: see readAgain; newPage, lastPage: see replaceParagraph
 */
export async function addRow(bytes, para) {
  const { pageIndex, toUser, layout: { below, cell: { add } } } = para;
  if (add.problem) refuse(WHY[add.problem]);
  const { cut, height, lines, place: [x0, y0, x1, y1] } = add;
  if (!hasRoom(below, height)) {
    const broken = await breakPage(bytes, para, height);
    if (!broken?.para.layout.cell?.add) refuse(WHY.full);
    const added = await addRow(broken.bytes, broken.para);
    return { ...added, moves: [...broken.moves, ...added.moves], ...pagesOf([broken, added]) };
  }
  const change = { areas: underRow(below, height, cut) };
  const doc = await loadDoc(shiftPage(withAnnotsAside(bytes, pageIndex), pageIndex, change) ?? refuse(WHY.stuck));
  const page = doc.getPage(pageIndex);
  for (const { at, from, to, width, color, dash } of lines) {
    const [on, step] = (DASHES[dash] ?? [Infinity, Infinity]).map((n) => n * width);
    const pieces = Array.from({ length: Math.ceil((to - from) / step) || 1 }, (_, i) => from + (i && i * step));
    const bars = pieces.map((x) => Rect.transform([x, at - width / 2, Math.min(to, x + on), at + width / 2], toUser));
    page.pushOperators(pushGraphicsState(), setFillingColor(colorOf(color)), ...bars.map(([x, y, right, top]) => rectangle(x, y, right - x, top - y)), fill(), popGraphicsState());
  }
  putAnnotsBack(doc, { page, para: { pageIndex, toUser }, movedBy: (box) => ({ page, down: downOf(box, change.areas) }) });
  return { bytes: await saveDoc(doc), place: { pageIndex, x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, moves: [stepOf(pageIndex, change)], newPage: null, lastPage: null };
}

/**
 * Delete the row of a table that `para` (from findParagraph on `bytes`) is in, with everything in it, also links, notes and form fields. What's below comes up.
 * It throws an error with `unsupported` and the reason in plain words where that can't be done.
 * @returns {Promise<{bytes: Uint8Array, moves: Function[]}>} moves: see readAgain
 */
export async function deleteRow(bytes, para) {
  const { pageIndex, toUser, layout: { below, cell: { remove: row } } } = para;
  if (row.problem) refuse(WHY_KEPT[row.problem]);
  const change = { areas: underRow(below, row.by, row.cuts[0]) };
  const doc = await loadDoc(cutRow(withAnnotsAside(bytes, pageIndex), pageIndex, { ...change, row }) ?? refuse(WHY_KEPT.stuck));
  const page = doc.getPage(pageIndex);
  putAnnotsBack(doc, { page, para: { pageIndex, toUser }, movedBy: (box) => (isPlacedIn(row.box, box) ? { page: null } : { page, down: downOf(box, change.areas) }) });
  return { bytes: await saveDoc(doc), moves: [stepOf(pageIndex, change)] };
}

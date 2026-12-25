// A table in which a row gets too tall for the page goes on on the next page. What no longer fits is put there first, just as it is:
// what's under the table, else the last rows (each goes over whole), else the row itself. Then there's room for the edit. The same goes
// for a paragraph with text beside it that goes on below it, where what's under both goes over, and for one above a table.
import { downUnder, growBeside, hasRoom } from "./textedit-below.js";
import { splitPage } from "./textedit-cut.js";
import { runOn } from "./textedit-flow.js";
import { lowestCut } from "./textedit-page.js";
import { readAgain } from "./textedit-read.js";
import { rowsFrom } from "./textedit-table.js";

const OVER = 1; // pt; edges of a table agree this closely

/** Which pages the steps of an edit changed: the furthest `newPage` and `lastPage` (see runOn) of these results. */
export function pagesOf(results) {
  const furthest = (key) => results.map((r) => r[key]).filter((page) => page !== null).reduce((a, b) => (a !== null && a > b ? a : b), null);
  return { newPage: furthest("newPage"), lastPage: furthest("lastPage") };
}

/** Where to cut the page (see lowestCut) so that the row, the column or the text of a paragraph can get `by` taller, or null where no cut helps. */
function cutFor({ layout: { firstPage: [, baseline], cell, below, limit, alone, items } }, by) {
  if (!cell) {
    const { apart } = below;
    if (apart) return apart.own + by <= limit ? lowestCut(apart.lower.items, apart.at, downUnder(apart, by), limit) : null;
    return lowestCut(below.items, below.rect[1], by, limit);
  }
  const { end } = cell;
  const under = end + OVER + by <= limit ? lowestCut((alone ? items : below.items).filter(([, bottom]) => bottom > end + OVER), end, by, limit - OVER) : null;
  if (under && under.row !== 1) return under;
  // its row goes over too, also where that's the header, which would be left alone (at the top of a page there's no more room to get)
  return (alone && lowestCut(items.filter(([top]) => top < baseline), -Infinity, 0, Infinity)) || under;
}

/** A row read again, its text set as it was in the whole table: by itself it may not show how. */
function setAs(was, now) {
  if (!was || now?.beside.length !== was.beside.length) return now;
  const likeIn = (c, { valign, free }) => ({ ...c, valign, free });
  return { ...likeIn(now, was), beside: now.beside.map((c, i) => likeIn(c, was.beside[i])) };
}

/**
 * Make room on its page for the row of `para` (from findParagraph on `bytes`), its column or its text, to get `by` points taller, by putting what
 * no longer fits on a new page after it, which runs on into the next one (but not when there are columns). Null when that can't be done.
 * @returns {Promise<{bytes: Uint8Array, para: object, moves: Function[], newPage: number|null, lastPage: number|null}|null>} `para` as it is there, `moves`:
 *   see readAgain, `newPage`, `lastPage`: see runOn
 */
export async function breakPage(bytes, para, by) {
  const { pageIndex, layout: { below, contentTop, cell, alone } } = para;
  const cut = cutFor(para, by);
  const { rect } = cell ? below : below.apart?.lower ?? below;
  const split = cut && await splitPage(bytes, para, cut, alone ? [alone[0], rect[1], alone[2], rect[3]] : rect, contentTop);
  if (!split) return null;
  const next = pageIndex + 1;
  const { down, ...ran } = alone ? await runOn(split.bytes, next, split.rows) : { bytes: split.bytes, newPage: next, lastPage: null, down: 0 };
  const moves = [...split.moves, (at) => (at.pageIndex === next ? { ...at, y: at.y + down } : at)];
  const now = readAgain(ran.bytes, para, moves, split.rows && rowsFrom(split.rows.over, -Infinity, down));
  const { below: left, limit } = now.layout;
  // what didn't go over after all would be put there again and again
  const isStuck = !cell && below.apart ? left?.apart && !growBeside(left, by) : now.pageIndex === pageIndex && left && (cell ? !hasRoom(left, by) : left.bottom + by > limit);
  // a row that doesn't look like a table without the rest can only get taller when it's a box around the text
  const isInBox = left?.deco && left.deco[0] < left.para[0] && left.deco[2] > left.para[2];
  const isLost = cell && !now.layout.cell && !isInBox;
  return isStuck || isLost ? null : { ...ran, para: { ...now, layout: { ...now.layout, cell: setAs(cell, now.layout.cell) } }, moves };
}

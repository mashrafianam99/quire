// Editing several paragraphs of a page at once, and lists, whose later numbers follow when an item comes or goes.
import { labelFor, markerOf, relabel } from "./lists.js";
import { pagesOf } from "./textedit-break.js";
import { apply } from "./textedit-lines.js";
import { NEW_PARAGRAPH, findParagraph, paragraphsOn, replaceParagraph } from "./textedit-pdf.js";
import { readAgain } from "./textedit-read.js";
import { addRow, deleteRow } from "./textedit-tablerows.js";

const SAME_PLACE = 1; // pt; items of one list start this close to one left edge
const PAGES_AHEAD = 1; // a list goes on if its next item is on the same page or the next

const UNWRITTEN = { lines: 0, usedOwnFont: true, fallbackChars: [], changedBangla: false, overflows: false, overflowLines: 0, newPage: null, lastPage: null }; // replaceParagraph's result where no text was written

const textOf = (runs) => runs.map((r) => r.text).join("");
const countItems = (texts) => texts.filter((t) => { const m = markerOf(t); return m && m.kind !== "bullet"; }).length;

/** Whether two numbered paragraphs look like items of one list. */
function isSameList(a, b) {
  const [ma, mb] = [markerOf(a.text), markerOf(b.text)];
  return Boolean(ma && mb) && ma.kind === mb.kind && ma.label.at(-1) === mb.label.at(-1)
    && Math.abs(a.layout.firstPage[0] - b.layout.firstPage[0]) < SAME_PLACE && Math.abs(a.size - b.size) < 0.1;
}

/** The items after `last` in its list, whose numbers follow on from its own: paragraphs, in order. */
function itemsAfter(bytes, last) {
  const own = markerOf(last.text);
  const out = [];
  let expected = own.value + 1;
  let lastPage = last.pageIndex;
  for (let pageIndex = last.pageIndex; pageIndex <= lastPage + PAGES_AHEAD; pageIndex++) {
    for (const para of paragraphsOn(bytes, pageIndex)) {
      if (pageIndex === last.pageIndex && para.layout.firstPage[1] <= last.layout.firstPage[1]) continue;
      const marker = markerOf(para.text);
      if (!isSameList(last, para)) continue;
      if (marker.value !== expected) return out; // another list
      out.push({ para, marker });
      expected++;
      lastPage = pageIndex;
    }
  }
  return out;
}

/** Count the list items after `last` on by `by`, from the last to the first; those in `open` have their new numbers from the edit box. */
async function renumber(bytes, last, by, open) {
  let out = bytes;
  const isOpen = (para) => open.some((p) => p.pageIndex === para.pageIndex && p.text === para.text && String(p.layout.firstPage) === String(para.layout.firstPage));
  for (const { para, marker } of itemsAfter(bytes, last).reverse()) {
    if (isOpen(para)) continue;
    const now = findParagraph(out, para.pageIndex, para.point);
    if (now?.text !== para.text) continue; // it moved on to another page
    const result = await replaceParagraph(out, now, relabel(now.runs, labelFor(marker, marker.value + by)), { allowOverflow: false });
    out = result.bytes ?? out;
  }
  return out;
}

/**
 * Write the edited paragraphs of one page. `paras` (findParagraph's, on these bytes, sharing `styles`: see textedit-group.js) run
 * from top to bottom; `edits` says for each what it became: null when it stayed, else its blocks [{runs, align?, leading?}],
 * none when it was deleted. The last goes first: an edit only moves what's below it. When numbered items
 * came or went, the numbers after them in their list follow. `row`: with "add" the table they're in gets another row under theirs, with "delete"
 * theirs goes, and what became of them with it.
 * @returns {Promise<object>} as replaceParagraph's, for all of them together; without `bytes` when one doesn't fit; for a new row also `place`,
 *   {pageIndex, point}: the middle of its first cell (PDF user space)
 */
export async function replaceParagraphs(bytes, paras, edits, { allowOverflow = true, move = [0, 0], links = true, close = true, row = null } = {}) {
  if (row === "delete") return { ...UNWRITTEN, ...await deleteRow(bytes, paras[0]) };
  const added = row ? await addRow(bytes, paras[0]) : null; // (first: the edits don't change where it goes)
  const results = added ? [{ ...UNWRITTEN, ...added }] : [];
  const moves = [...added?.moves ?? []]; // where the edits so far took what's above or beside them
  let out = added?.bytes ?? bytes;
  // words that went to another paragraph need the font of the one they're from
  const moved = [...new Set(paras.flatMap(({ ownStyles: [from, to] = [0, Infinity], styles }, i) => (edits[i] ?? []).flatMap((b) => b.runs)
    .filter(({ style }) => style < from || style >= to).map(({ style }) => styles[style]?.font.rawName)).filter(Boolean))];
  // each list by itself; the lowest first, as the numbers above it may move it
  const lists = [];
  paras.forEach((para, i) => {
    if (!countItems([para.text])) return;
    const change = (edits[i] ? countItems(edits[i].map((b) => textOf(b.runs))) : 1) - 1;
    const list = lists.find(({ last }) => isSameList(last, para));
    if (list) Object.assign(list, { last: para, added: list.added + change });
    else lists.push({ last: para, added: change });
  });
  const below = lists.filter(({ added }) => added).sort((a, b) => b.last.layout.firstPage[1] - a.last.layout.firstPage[1]);
  for (const { last, added } of below) out = await renumber(out, last, added, paras);
  for (let i = paras.length - 1; i >= 0; i--) {
    const blocks = edits[i];
    if (!blocks) continue;
    const para = out === bytes ? paras[i] : readAgain(out, paras[i], moves);
    const runs = blocks.flatMap((b, n) => [...(n ? [{ ...b.runs[0], text: NEW_PARAGRAPH, link: undefined }] : []), ...b.runs]);
    const result = await replaceParagraph(out, para, runs, { allowOverflow, move, links, close, keepFonts: moved,
      blocks: blocks.length ? blocks.map(({ align, leading }) => ({ align, leading })) : undefined });
    if (!result.bytes) return result;
    out = result.bytes;
    moves.push(...result.moves);
    results.push(result);
  }
  const place = added && results.slice(1).flatMap((r) => r.moves).reduce((at, step) => step(at), added.place);
  return {
    bytes: out,
    lines: results.reduce((n, r) => n + r.lines, 0),
    usedOwnFont: results.every((r) => r.usedOwnFont),
    fallbackChars: [...new Set(results.flatMap((r) => r.fallbackChars))],
    changedBangla: results.some((r) => r.changedBangla),
    overflows: results.some((r) => r.overflows),
    overflowLines: 0,
    ...pagesOf(results),
    ...(place && { place: { pageIndex: place.pageIndex, point: apply(paras[0].toUser, [place.x, place.y]) } }),
  };
}

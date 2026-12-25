// Find and replace across the document. Words are searched paragraph by paragraph, so a match may run over
// a line's end; a replacement is written the way an edit by hand is (textedit-pdf.js).
import { findParagraph, replaceParagraph } from "./textedit-pdf.js";
import { openPdf, saved } from "./textedit-lines.js";
import { allParagraphs, readAgain } from "./textedit-read.js";
import { addStandIns, takePlaces } from "./textedit-annots.js";
import * as mupdf from "mupdf";
import { bytesOf, once } from "./mupdf-memory.js";

const escape = (s) => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
const LETTER = "[\\p{L}\\p{N}\\p{M}_]";

/** Where `query` is in `text`: [[start, end)]. A space in it matches any white space. */
export function matchesIn(text, query, { matchCase = false, wholeWords = false } = {}) {
  const words = query.trim().split(/\s+/).filter(Boolean).map(escape);
  if (!words.length) return [];
  const body = words.join("\\s+");
  const pattern = new RegExp(wholeWords ? `(?<!${LETTER})${body}(?!${LETTER})` : body, matchCase ? "gu" : "giu");
  return [...text.matchAll(pattern)].map((m) => [m.index, m.index + m[0].length]);
}

/** `runs` with each of `ranges` (in order, not overlapping) replaced; the new words look like the first letter they replace. */
export function replaceInRuns(runs, ranges, replacement) {
  const out = [];
  let runStart = 0;
  for (const run of runs) {
    const runEnd = runStart + run.text.length;
    let text = "";
    let at = runStart;
    for (const [start, end] of ranges) {
      if (end <= runStart || start >= runEnd) continue;
      text += run.text.slice(at - runStart, Math.max(start, runStart) - runStart);
      if (start >= runStart) text += replacement;
      at = Math.min(end, runEnd);
    }
    text += run.text.slice(at - runStart);
    if (text) out.push({ ...run, text });
    runStart = runEnd;
  }
  return out;
}

const read = new WeakMap(); // the last documents' paragraphs (promises), so searching as you type reads the PDF once
function paragraphsOf(bytes) {
  if (!read.has(bytes)) read.set(bytes, allParagraphs(bytes));
  return read.get(bytes);
}

const CONTEXT = 32; // letters shown on each side of a match

/** How many matches are in words that can't be replaced, as they show as part of a picture: a scan, a heading in a gradient. */
export async function countHidden(bytes, query, options) {
  return (await paragraphsOf(bytes)).filter((p) => p.isHidden).flatMap(({ text }) => matchesIn(text, query, options)).length;
}

/** Every match in the document that can be replaced: a promise of [{id, pageIndex, para, start, end, before, match, after}]. */
export async function findAll(bytes, query, options) {
  return (await paragraphsOf(bytes)).flatMap(({ pageIndex, text, isHidden }, para) => (isHidden ? [] : matchesIn(text, query, options)).map(([start, end]) => ({
    id: `${para}:${start}`, pageIndex, para, start, end,
    before: (start > CONTEXT ? "…" : "") + text.slice(Math.max(0, start - CONTEXT), start),
    match: text.slice(start, end),
    after: text.slice(end, end + CONTEXT) + (end + CONTEXT < text.length ? "…" : ""),
  })));
}

/** Page `pageIndex` as a document of its own, so each edit on it reads and writes only that page. */
function onePage(pdf, pageIndex) {
  const single = new mupdf.PDFDocument();
  try {
    single.graftPage(0, pdf, pageIndex);
    addStandIns(single, 0, pdf.findPage(pageIndex));
    return saved(single);
  } finally {
    single.destroy();
  }
}

/** Put an edited page back: only what it draws and the places of its links, fields and notes change. */
function putBack(pdf, pageIndex, edited) {
  const from = openPdf(edited);
  try {
    const [page, source] = [pdf.loadPage(pageIndex).getObject(), from.loadPage(0).getObject()];
    once(pdf.newGraftMap(), (map) => {
      page.put("Resources", map.graftObject(source.getInheritable("Resources")));
      page.put("Contents", map.graftObject(source.get("Contents")));
      for (let n = 1; n < from.countPages(); n++) map.graftPage(pageIndex + n, from, n); // text that didn't fit
      const pages = Array.from({ length: from.countPages() }, (_, n) => ({ page: pdf.findPage(pageIndex + n), edited: from.findPage(n) }));
      takePlaces(pdf, map, pages);
    });
  } finally {
    from.destroy();
  }
}

/**
 * Replace the `chosen` matches (from findAll on the same bytes). Works from the last paragraph to the first:
 * an edit only moves what's below it, so the places still to do stay where they were found.
 * @returns {Promise<{bytes: Uint8Array, replaced: number, lookalikes: number, problems: string[]}>} lookalikes: paragraphs
 *   that needed letters their own font lacks, so a similar one was used; problems: why some couldn't be replaced
 */
export async function replaceAll(bytes, chosen, replacement, onProgress = () => {}) {
  const paragraphs = await paragraphsOf(bytes);
  const byPage = Map.groupBy(chosen, (m) => m.pageIndex);
  const total = new Set(chosen.map((m) => m.para)).size;
  const problems = new Set();
  let done = 0;
  let replaced = 0;
  let lookalikes = 0;
  const pdf = openPdf(bytes);
  try {
    for (const [pageIndex, onPage] of [...byPage].sort((a, b) => b[0] - a[0])) {
      let page = onePage(pdf, pageIndex);
      const before = replaced;
      const moves = []; // see readAgain
      const unedited = page; // paragraphs are found there: longer lines below could make others look differently grouped
      for (const [index, matches] of [...Map.groupBy(onPage, (m) => m.para)].sort((a, b) => b[0] - a[0])) {
        try {
          const result = await replaceIn(page, unedited, moves, paragraphs[index], matches, replacement);
          page = result.bytes;
          moves.push(...result.moves);
          replaced += matches.length;
          if (!result.usedOwnFont || result.fallbackChars.length) lookalikes++;
        } catch (err) {
          problems.add(err.message);
        }
        await onProgress(++done, total);
      }
      if (replaced > before) putBack(pdf, pageIndex, page);
    }
    // the pages came back with their own copies of the fonts they share (4: identical streams become one)
    const out = replaced ? bytesOf(pdf.saveToBuffer("garbage=4,compress")) : bytes;
    return { bytes: out, replaced, lookalikes, problems: [...problems] };
  } finally {
    pdf.destroy();
  }
}

/** Replace `matches` in one paragraph of a one-page document, `unedited` before any of its paragraphs were changed; `moves` are what those did. */
async function replaceIn(page, unedited, moves, { text, point }, matches, replacement) {
  const found = findParagraph(unedited, 0, point);
  const para = found && page !== unedited && found.starts.length && found.layout.dir[0] === 1 ? readAgain(page, found, moves) : found;
  const offset = para?.text.indexOf(text) ?? -1;
  if (offset === -1) throw new Error("the text there changed");
  const ranges = matches.map((m) => [m.start + offset, m.end + offset]).sort((a, b) => a[0] - b[0]);
  const result = await replaceParagraph(page, para, replaceInRuns(para.runs, ranges, replacement), { allowOverflow: false });
  if (!result.bytes) throw new Error("there's no room for longer text");
  return result;
}

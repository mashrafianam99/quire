// Edit real PDF text a paragraph at a time.
// findParagraph (textedit-read.js): MuPDF reads the page's lines, groups the clicked line with its neighbours
//   into a paragraph and records its style and geometry.
// replaceParagraph: MuPDF removes only those letters (images and lines behind stay), then
//   pdf-lib re-wraps the new text into the paragraph's column, aligned as it was, in the
//   document's own font (textedit-fonts.js).
//   When the paragraph grows, everything below it in its column is moved down to make room;
//   when it shrinks, that is moved up to close the gap.
import * as mupdf from "mupdf";
import {
  PDFOperator, beginText, cmyk, degrees, endText, grayscale, popGraphicsState, pushGraphicsState, rgb,
  rotateAndSkewTextRadiansAndTranslate, setFillingColor, setFontAndSize, toRadians,
} from "pdf-lib";
import { BANGLA_FAMILY, BANGLA_LETTER, familyOf, fontIn } from "./fontnames.js";
import { collectFont, hideTallFonts, leaveOnPage, pageFonts, pickFonts, takeKeptFonts, tieFonts } from "./textedit-fonts.js";
import { markerOf } from "./lists.js";
import { putAnnotsBack, setAside } from "./textedit-annots.js";
import { breakPage, pagesOf } from "./textedit-break.js";
import { cutOut, inBlock, keptAbove, moveBlock, moveDown, pagesLike, paperColor, placePiece } from "./textedit-cut.js";
import { runOn } from "./textedit-flow.js";
import { lowestCut } from "./textedit-page.js";
import { prepareRemoval } from "./pdf-removal.js";
import { downOf, shiftPage, stepOf } from "./textedit-shift.js";
import { growCell } from "./textedit-table.js";
import { SPACE_GAP, apply, loadDoc, openPdf, saveDoc, saved } from "./textedit-lines.js";
import { STRETCH, growBeside, hasRoom, underRow } from "./textedit-below.js";

export { findParagraph, newParagraph, paragraphsOn } from "./textedit-read.js";

const { Matrix, PDFPage, Rect } = mupdf;
const WRAP_SLACK = 0.1;          // a line may run this many font sizes past its column before it wraps
// where an added line sits below the baseline and how thick it is, in font sizes (close to common fonts' own metrics)
const MARKS = { underline: { drop: 0.12, thickness: 0.06 }, strike: { drop: -0.28, thickness: 0.06 } };
const MARK_ROOM = 0.3;           // pt; a line goes when this much around it is covered

/** Between two paragraphs in the text that replaces one: what follows is set like the first, starting on a new line. */
export const NEW_PARAGRAPH = "\u2029";
const BREAK = /[\n\u2029]/;

const point = ([x, y]) => ({ x, y });

const DESCENT = 0.25; // a line's letters reach about this many font sizes below its baseline

/**
 * How an edit that no longer fits is split over new pages (page space; `baselines` are the new lines', below the
 * first): `starts` is the first line of each new page that gets lines, and the lines before it stay; the block
 * below is split at `split` (its part above moves down by `grownBy` on this page, the rest follows the text over;
 * null when there's no block), `table`: the table that this cuts in two, if any. Null when nothing has to move over, or a box around the text doesn't fit: it isn't split.
 */
function flowPlan({ size }, { firstPage, limit, below, contentTop, ascent }, baselines, grownBy) {
  const count = baselines.length;
  const fitting = (from, top) => { // the first line from `from` on that doesn't fit, its page's first baseline being at `top`
    let i = from;
    while (i < count && top + baselines[i] - (from ? baselines[from] : 0) + size * DESCENT <= limit) i++;
    return i;
  };
  let next = fitting(0, firstPage[1]);
  const [cut, boxBottom] = [below?.rect[1], below?.deco?.[3]];
  if (next === count) {
    if (!below) return null;
    const { at: split = cut, table } = lowestCut(boxBottom ? [...below.items, [cut, boxBottom, false]] : below.items, cut, grownBy, limit) ?? {};
    return split < boxBottom ? null : { starts: [], split, table };
  }
  if (boxBottom) return null;
  const starts = [];
  while (next < count) {
    starts.push(next);
    next = Math.max(next + 1, fitting(next, contentTop + ascent)); // at least one line a page
  }
  return { starts, split: below ? cut : null };
}

// ---------- layout ----------

/**
 * Greedy word wrap over ranges of `text`: `maxWidth(i, start)` is the room on line i, which starts at `start`, and
 * `widthOf(start, end)` measures text.slice(start, end). Hard line breaks are kept.
 * `keptEnd(start)` may say where a line starting there must end, and a word wider than `widest(start)` is broken.
 * @returns {[number, number][]} each line's [start, end)
 */
export function wrapRanges(text, maxWidth, widthOf, keptEnd = () => null, widest = () => Infinity) {
  const lines = [];
  let blockStart = 0;
  for (const block of text.split(BREAK)) {
    const blockEnd = blockStart + block.length;
    const after = (i, pattern) => { while (i < blockEnd && pattern.test(text[i])) i++; return i; };
    let start = after(blockStart, / /);
    if (start === blockEnd) lines.push([blockStart, blockStart]);
    while (start < blockEnd) {
      let end = keptEnd(start) ?? null;
      if (end === null) {
        end = after(start, /[^ ]/);
        if (widthOf(start, end) > widest(start)) {
          const room = Math.max(maxWidth(lines.length, start), widthOf(start, start + 1)); // at least a letter
          while (widthOf(start, end) > room) end--;
        }
        for (let next; end < blockEnd; end = next) {
          next = after(after(end, / /), /[^ ]/);
          if (text[next - 1] === " " || widthOf(start, next) > maxWidth(lines.length, start)) break;
        }
      }
      lines.push([start, end]);
      start = after(end, / /);
    }
    blockStart = blockEnd + 1;
  }
  return lines;
}

/**
 * How wide a word that starts at `left` may be: in a table it may take the space beside the text, but not leave its cell.
 * shortcut: elsewhere it isn't broken, and a broken one is read as two words when it's edited again.
 */
function widestWord({ cell, align, columnLeft, right }, left, size) {
  if (!cell) return Infinity;
  const [x0, , x1] = cell.rect;
  const middle = (columnLeft + right) / 2;
  const room = align === "right" ? right - x0 : align === "center" ? 2 * Math.min(middle - x0, x1 - middle) : x1 - left;
  return room - size * SPACE_GAP;
}

/** Greedy word wrap of plain text; `width(s)` measures a string. */
export function wrapText(text, maxWidth, width) {
  return wrapRanges(text, maxWidth, (a, b) => width(text.slice(a, b))).map(([a, b]) => text.slice(a, b));
}

// ---------- styles of the new text ----------

/**
 * Give every run a concrete style. A run's bold/italic flags, `family` and `size` (from the editor)
 * override its style's: the paragraph's own style with those flags if it has one, else that font's bold/italic
 * sibling from the page, else a standard font with those flags (rawName null). `grow` is how much larger
 * than before the run's text is, and `chosen` marks a standard font that was asked for.
 */
function resolveStyles(para, runs, fontNames) {
  const base = Math.max(0, para.styles.findIndex((s) => s.font.rawName === para.font.rawName));
  const fontFor = (own, want) => {
    const flags = { bold: want.bold, italic: want.italic };
    if (want.family && want.family !== familyOf(own.font.name)) {
      const font = fontIn(fontNames, want.family, want) ?? { ...(fontIn(fontNames, want.family, { bold: false, italic: false }) ?? own.font), ...flags, rawName: null };
      return { ...own, font, chosen: font.rawName === null, spacing: { pairs: new Map(), track: 0, space: null } };
    }
    const fits = (f) => f.bold === want.bold && f.italic === want.italic;
    if (fits(own.font)) return own;
    const same = para.styles.find((s) => fits(s.font) && s.size === own.size && s.color.join() === own.color.join()
      && familyOf(s.font.name) === familyOf(own.font.name));
    if (same) return same;
    const sibling = fontIn(fontNames, familyOf(own.font.name), want);
    return { ...own, font: sibling ?? { ...own.font, ...flags, rawName: null }, spacing: { ...own.spacing, pairs: new Map() } }; // another font kerns otherwise
  };
  const made = new Map(); // one style object per look, so each font is embedded once
  return runs.map(({ text, style = base, bold, italic, underline, strike, color, family, size, link }) => {
    const own = para.styles[style] ?? para.styles[base];
    const want = { bold: bold ?? own.font.bold, italic: italic ?? own.font.italic, family };
    const marks = { underline: underline ?? Boolean(own.underline), strike: strike ?? Boolean(own.strike) };
    const key = [style, want.bold, want.italic, marks.underline, marks.strike, color?.join(), family, size].join("|");
    if (!made.has(key)) {
      const styled = fontFor(own, want);
      const grow = size ? size / own.size : 1;
      // a line that was there keeps its place and thickness, and its colour unless the letters get another
      const lineOf = (kind) => (marks[kind] ? { ...MARKS[kind], ...own[kind], ...(color && { color: null }) } : null);
      made.set(key, { ...styled, before: own.font, underline: lineOf("underline"), strike: lineOf("strike"),
        color: color ?? styled.color, size: size ?? styled.size, rise: (styled.rise ?? 0) * grow, grow });
    }
    return { text, style: made.get(key), link };
  });
}

/** Join runs into one string, dropping \r and spaces at line ends, tabs as spaces; `styleAt[i]` and `linkAt[i]` are those of unit i. */
function flatten(runs) {
  const units = runs.flatMap(({ text, style, link }) => text.replace(/\r/g, "").replace(/\t/g, " ").split("").map((u) => ({ u, style, link })));
  const kept = [];
  let atLineEnd = true; // walking backwards: nothing but spaces since the last line break
  for (let i = units.length - 1; i >= 0; i--) {
    const { u } = units[i];
    if (BREAK.test(u)) atLineEnd = true;
    else if (u === " ") { if (atLineEnd) continue; }
    else atLineEnd = false;
    kept.push(units[i]);
  }
  kept.reverse();
  return { text: kept.map((x) => x.u).join(""), styleAt: kept.map((x) => x.style), linkAt: kept.map((x) => x.link) };
}

/** Consecutive pieces of text that share a style, line breaks left out: [{text, style, at}]. */
function segments(text, styleAt) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (BREAK.test(text[i])) continue;
    if (i > 0 && !BREAK.test(text[i - 1]) && out.at(-1)?.style === styleAt[i]) out.at(-1).text += text[i];
    else out.push({ text: text[i], style: styleAt[i], at: i });
  }
  return out;
}

/**
 * Which parts of the paragraph the edit left alone: everything before the first change and after the
 * last. `source(i)` is the unit of the old text that unit i of the new one is (-1: new or changed), and
 * `keptLine(start)` the old line that starts at `start` and can stay as it is: its words and the next
 * line's first word, which decided where it broke, are unchanged.
 */
function unchangedParts(para, text, styleAt) {
  const old = para.text;
  const oldStyles = para.runs.flatMap((r) => Array(r.text.length).fill(para.styles[r.style]));
  const same = (i, j) => text[i] === old[j] && styleAt[i].font === oldStyles[j].font && styleAt[i].size === oldStyles[j].size;
  const shorter = Math.min(text.length, old.length);
  let head = 0;
  while (head < shorter && same(head, head)) head++;
  let tail = 0;
  while (tail < shorter - head && same(text.length - 1 - tail, old.length - 1 - tail)) tail++;
  const source = (i) => (i < head ? i : i >= text.length - tail ? i + old.length - text.length : -1);
  const { lines } = para.original;
  const keptLine = (start) => {
    const n = lines.findIndex((l) => l.start === source(start));
    if (n === -1 || lines[n].start === lines[n].end) return null;
    const line = lines[n];
    const at = (j) => start + j - line.start; // where old unit j would be in the new text
    const unchangedTo = (j) => source(at(j - 1)) === j - 1 && (start < head) === (at(j - 1) < head);
    if (!unchangedTo(line.end)) return null;
    if (n === lines.length - 1) return at(line.end) === text.length || BREAK.test(text[at(line.end)]) ? line : null;
    const wordEnd = old.indexOf(" ", lines[n + 1].start);
    return unchangedTo(wordEnd === -1 ? old.length : wordEnd) ? line : null;
  };
  return { source, keptLine };
}

/**
 * Every glyph the text is written with: [{at, text, style, font, width, advance, was}]. `at` is its place
 * in the text and `width` the glyph's own. `advance` includes the PDF's kerning and letter spacing;
 * `was` is the glyph's exact advance before the edit, if it's unchanged.
 */
function glyphsOf(text, styleAt, fonts, { original, layout: { align } }, source) {
  return segments(text, styleAt).flatMap(({ text: piece, style, at }) => {
    let offset = at;
    return fonts.get(style).glyphs(piece).map(({ text: letters, font, drawn = letters }) => {
      const { size, spacing } = style;
      const place = offset;
      offset += letters.length;
      const width = font.widthOfTextAtSize(drawn, size);
      if (font.isShaped) return { at: place, text: letters, drawn, style, font, width, was: null, advance: width };
      const kern = spacing.pairs.get(letters.at(-1) + (text[offset] ?? "")) ?? spacing.track;
      const learned = letters === " " && spacing.space !== null ? spacing.space * size : width + kern * size;
      const [first, last] = [source(place), source(offset - 1)];
      const intact = first !== -1 && last === first + letters.length - 1 && source(offset) === last + 1
        && !original.joined[first] && !original.joined[last + 1]; // not half of a ligature
      const advances = intact ? original.advances.slice(first, last + 1) : [null];
      const was = advances.includes(null) ? null : advances.reduce((a, b) => a + b, 0);
      // a justified line's spaces are only as wide as that line needed
      return { at: place, text: letters, drawn, style, font, width, was, advance: was === null || (align === "justify" && letters === " ") ? learned : was };
    });
  });
}

/** The pieces of the text in one style. */
const piecesIn = (text, styleAt, style) => segments(text, styleAt).filter((seg) => seg.style === style).map((seg) => seg.text);

function pdfColor(c) {
  if (c.length === 1) return grayscale(c[0]);
  if (c.length === 4) return cmyk(...c);
  return rgb(...c);
}

/** Consecutive items for which every one of `keys` gives the same value. */
function groupBy(items, ...keys) {
  const out = [];
  for (const item of items) {
    const last = out.at(-1);
    if (last && keys.every((key) => key(last[0]) === key(item))) last.push(item);
    else out.push([item]);
  }
  return out;
}

/** The operators that write glyphs of one style and font from [x, y] on, each followed by its advance. */
function writeRun(run, advances, fontName, [x, y], angle) {
  const { style, font } = run[0];
  const tf = style.size * (font.scale ?? 1);
  let hex = "";
  let array = "";
  run.forEach((g, i) => {
    hex += font.encodeText(g.drawn).asString();
    const adjust = Math.round(((g.width - advances[i]) / tf) * 1000);
    if (adjust && i < run.length - 1) { array += `<${hex}>${adjust}`; hex = ""; }
  });
  return [pushGraphicsState(), beginText(), setFillingColor(pdfColor(style.color)), setFontAndSize(fontName, tf),
    rotateAndSkewTextRadiansAndTranslate(toRadians(degrees(angle)), 0, 0, x, y),
    PDFOperator.of("TJ", [`[${array}<${hex}>]`]), endText(), popGraphicsState()];
}

/**
 * The paragraph's layout with another alignment, or moved by `move` ([x, y] in PDF user space). Text that's
 * moved makes no room for itself: what's below stays, and it may be put on top of anything.
 */
function relaid({ layout, toUser }, align, move) {
  let out = layout;
  if (align !== layout.align) {
    const columnLeft = layout.columnLeft ?? Math.min(layout.firstLeft, layout.bodyLeft);
    // only a justified paragraph keeps the first line's indent of a left-aligned one, and the other way round
    const indented = [align, layout.align].every((a) => a === "left" || a === "justify");
    out = { ...out, align, columnLeft, ...(!indented && { firstLeft: columnLeft, bodyLeft: columnLeft, firstPage: [columnLeft, layout.firstPage[1]] }) };
  }
  if (move.some(Boolean)) {
    const [a, b, c, d] = Matrix.invert(toUser);
    const [x, y] = out.firstPage;
    out = { ...out, below: null, cell: null, spaceBelow: Infinity, firstPage: [x + move[0] * a + move[1] * c, y + move[0] * b + move[1] * d] };
  }
  return out;
}

/**
 * With a list marker at a paragraph's start, the text after it starts where the others' does: the marker's last space
 * is as wide as that takes ("9." and "10." need different room).
 */
function withHanging(glyphs, text, { size, layout: { itemLeft, firstLeft } }) {
  if (itemLeft === null) return glyphs;
  let at = 0;
  const wider = new Map(); // the marker's last space -> its advance
  for (const block of text.split(NEW_PARAGRAPH)) {
    const marker = markerOf(block);
    const own = marker ? glyphs.filter((g) => g.at >= at && g.at < at + marker.length) : [];
    if (own.at(-1)?.text === " ") {
      const others = own.slice(0, -1).reduce((w, g) => w + g.advance, 0);
      wider.set(own.at(-1), Math.max(size * MIN_MARKER_SPACE, itemLeft - firstLeft - others));
    }
    at += block.length + 1;
  }
  return glyphs.map((g) => (wider.has(g) ? { ...g, advance: wider.get(g), was: g.was === null ? null : wider.get(g) } : g));
}
const MIN_MARKER_SPACE = 0.2;

/** Finish deleting a paragraph whose letters are gone; with `close`, what's below moves up into its place if nothing is in the way. */
async function deleteParagraph(removed, para, close, tied) {
  const { layout: { below, above, cell }, toUser: m } = para;
  const top = Math.min(...para.original.boxes.filter(Boolean).map((b) => b[1]));
  const bottom = Math.max(...para.original.boxes.filter(Boolean).map((b) => b[3]));
  // of the two gaps, above it and below it, the larger one stays
  // (a box around it closes up as well, so its own bottom edge doesn't count)
  const next = cell ? cell.next ?? Infinity : below ? Math.min(...below.items.map(([t]) => t).filter((t) => t > (top + bottom) / 2)) : Infinity;
  const wanted = Math.min(next - top, bottom - (above ?? -Infinity));
  // (an empty cell stays as high as a line)
  if (cell && close) return closeUp(removed, para, growCell(cell, (...by) => underRow(below, ...by), Number.isFinite(wanted) ? -wanted : -para.layout.baselines.at(-1)), tied);
  const deco = below?.deco;
  // shortcut: a box closes up only on unrotated pages, and only while something is left above in it
  const canClose = !deco || (m[1] === 0 && m[2] === 0 && m[3] < 0 && above !== null && above > deco[1]);
  const closes = close && below && canClose && Number.isFinite(wanted) && wanted > 0;
  const besideIt = closes ? growBeside(below, -wanted) : null;
  if (besideIt && shiftPage(removed, para.pageIndex, besideIt)) return closeUp(removed, para, besideIt, tied);
  const pulled = closes && below.rect[1] - wanted >= below.ceiling ? wanted : 0;
  const { kept, block, top: boxTop, topRect } = pulled ? moveBlock(removed, para.pageIndex, below, -pulled) : { kept: removed };
  const doc = await loadDoc(kept);
  const page = doc.getPage(para.pageIndex);
  leaveOnPage(page, takeKeptFonts(page), tied);
  if (boxTop) await placePiece(doc, page, para, boxTop, [topRect[0], topRect[1], topRect[2], topRect[3] - pulled], moveDown(para, 0));
  if (block) await placePiece(doc, page, para, block, below.rect, moveDown(para, -pulled));
  putAnnotsBack(doc, { page, para, text: "", written: [], movedBy: (box) => (pulled && inBlock(box, below.rect) ? { page, down: -pulled } : null) });
  return { bytes: await saveDoc(doc), lines: 0, usedOwnFont: true, fallbackChars: [], overflows: false, overflowLines: 0, pushed: 0, pulled, newPage: null, lastPage: null, moves: [] };
}

/** Finish deleting a paragraph where the page changes as growCell (in a table) or growBeside says. */
async function closeUp(removed, para, { by, areas }, tied) {
  const { cells = [] } = para.layout.cell ?? {};
  const change = { areas, cells };
  const kept = shiftPage(removed, para.pageIndex, change);
  const doc = await loadDoc(kept ?? removed);
  const page = doc.getPage(para.pageIndex);
  leaveOnPage(page, takeKeptFonts(page), tied);
  putAnnotsBack(doc, { page, para, text: "", written: [], movedBy: (box) => (kept ? { page, down: downOf(box, areas, cells) } : null) });
  return { bytes: await saveDoc(doc), lines: 0, usedOwnFont: true, fallbackChars: [], overflows: false, overflowLines: 0, pushed: 0, pulled: kept ? -by : 0, newPage: null, lastPage: null,
    moves: kept ? [stepOf(para.pageIndex, change)] : [] };
}

// ---------- public: replace ----------

/**
 * Replace the paragraph `para` (from findParagraph on the same bytes) with `content`: plain
 * text (written in the paragraph's main style), or runs [{text, style?, bold?, italic?, underline?, color?,
 * family?, size?, strike?, link?}] where `style` indexes para.styles and the rest override it. `align` changes the alignment,
 * `leading` the line spacing (in font sizes) and `move` ([x, y] in PDF user space) puts the paragraph elsewhere on the page.
 * NEW_PARAGRAPH in the text starts another paragraph like it (a next list item); `blocks` ([{align?, leading?}]) says how each
 * is set. With `links`, the runs' `link` ({keep: an index into para.links} or {url}) say which words are linked; without, links
 * follow their words. `keepFonts` (raw names) stay on the page for words of theirs that go elsewhere. No text at all deletes the paragraph; what's below stays where it is, or with `close` moves up. When it grows, what's below it in its column moves down by the added lines (`pushed`, in
 * points); when it shrinks, it moves up by the removed lines (`pulled`), but never into
 * anything beside the paragraph. If growing would push content off the page, what no longer fits
 * (the last lines of the content below, or of the paragraph itself) runs on into the next page's text, or
 * continues on a new page inserted after this one (see textedit-flow.js). Where that can't be done (inside a box, a turned page) and the text doesn't fit the gap below,
 * it isn't written while allowOverflow is false: bytes is null and overflowLines says how
 * many lines too many it needs.
 * @returns {Promise<{bytes: Uint8Array|null, lines: number, usedOwnFont: boolean,
 *   fallbackChars: string[], overflows: boolean, overflowLines: number, pushed: number, pulled: number,
 *   newPage: number|null, lastPage: number|null, moves: Function[]}>} newPage: the index of the (first) page inserted for what no longer
 *   fit; lastPage: the last following page whose text moved to make room for it; moves: where the rest of a table's row went (see readAgain)
 */
export async function replaceParagraph(bytes, para, content, { allowOverflow = true, align = para.layout.align, leading: spacing, move = [0, 0], blocks = [{ align, leading: spacing }], close = false, links = false, keepFonts = [] } = {}) {
  // 1. remove only the old letters; resolve the new text's styles and copy their embedded fonts
  const pdf = openPdf(bytes);
  setAside(pdf, para.pageIndex); // or removing letters takes the links over them too
  let removed, text, styleAt, linkAt, styles, sources, tied;
  try {
    const page = pdf.loadPage(para.pageIndex);
    prepareRemoval(pdf, page);
    let fonts = [];
    try { fonts = pageFonts(page); } catch { /* malformed resources: standard fonts */ }
    const runs = resolveStyles(para, typeof content === "string" ? [{ text: content }] : content, fonts.map((f) => f.name));
    ({ text, styleAt, linkAt } = flatten(runs));
    styles = [...new Set(styleAt)];
    sources = styles.map((s) => {
      const hadIn = (rawName) => para.runs.filter((r) => para.styles[r.style].font.rawName === rawName).map((r) => r.text).join("");
      const collect = (rawName) => collectFont(pdf, page, fonts, rawName, piecesIn(text, styleAt, s), hadIn(rawName));
      return { ...collect(s.font.rawName), spare: s.before.rawName === s.font.rawName ? [] : collect(s.before.rawName).own };
    });
    tied = tieFonts(pdf, page, fonts, keepFonts);
    if (para.removeRects.length) {
      const putBack = hideTallFonts(page, fonts);
      for (const r of para.removeRects) page.createAnnotation("Redact").setRect(r);
      page.applyRedactions(false, PDFPage.REDACT_IMAGE_NONE, PDFPage.REDACT_LINE_ART_NONE,
        PDFPage.REDACT_TEXT_REMOVE);
      putBack();
    }
    if (para.removeMarks.length) {
      for (const [x0, y0, x1, y1] of para.removeMarks) page.createAnnotation("Redact").setRect([x0 - MARK_ROOM, y0 - MARK_ROOM, x1 + MARK_ROOM, y1 + MARK_ROOM]);
      page.applyRedactions(false, PDFPage.REDACT_IMAGE_NONE, PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, PDFPage.REDACT_TEXT_NONE);
    }
    removed = saved(pdf);
  } finally {
    pdf.destroy();
  }
  if (!text.trim()) return deleteParagraph(removed, para, close, tied);

  // 2. wrap the new text into the paragraph's column, measuring each style in its own font
  const layout = relaid(para, para.layout.align, move);
  const { leading, dir, spaceBelow, below, cell } = layout;
  // how each of the paragraphs it becomes is set; more of them than `blocks` are like the last
  const sets = text.split(NEW_PARAGRAPH).map((_, i) => {
    const { align: own = para.layout.align, leading: ratio } = blocks[Math.min(i, blocks.length - 1)];
    return { ...relaid(para, own, move), step: ratio ? ratio * para.size : null, fromRight: own === "center" || own === "right" }; // fromRight: lines start where their width puts them
  });
  const breaksBefore = (i) => text.slice(0, i).split(NEW_PARAGRAPH).length - 1;
  const setAt = (start) => sets[breaksBefore(start)];
  const startsBlock = (start) => !/[^ ]/.test(text.slice(text.lastIndexOf(NEW_PARAGRAPH, start - 1) + 1, start));
  const leftOf = (start) => (startsBlock(start) ? setAt(start).firstLeft : setAt(start).bodyLeft);
  const { source, keptLine } = unchangedParts(para, text, styleAt);
  // Bangla in another font than ours gets other widths, so its lines are broken anew
  const isRewritten = (from, to) => styleAt.slice(from, to).some((s, i) => BANGLA_LETTER.test(text[from + i]) && !s.font.name.startsWith(BANGLA_FAMILY));
  const keptEnd = (start) => {
    const line = start && startsBlock(start) ? null : keptLine(start); // a new paragraph starts in its own place
    const end = line && start + line.end - line.start;
    return line && !isRewritten(start, end) ? end : null;
  };
  const layOut = async (from) => {
    const doc = await loadDoc(from);
    const kept = takeKeptFonts(doc.getPage(para.pageIndex));
    leaveOnPage(doc.getPage(para.pageIndex), kept, tied);
    const fonts = new Map();
    for (const [i, s] of styles.entries()) fonts.set(s, await pickFonts(doc, kept, sources[i], s.font, piecesIn(text, styleAt, s), BANGLA_LETTER.test(text)));
    const glyphs = withHanging(glyphsOf(text, styleAt, fonts, para, source), text, para);
    const upTo = [0]; // upTo[i]: how far the text reaches before unit i
    for (const g of glyphs) for (let i = 0; i < g.text.length; i++) upTo[g.at + i + 1] = (upTo[g.at] ?? upTo.at(-1)) + g.advance;
    for (let i = 1; i <= text.length; i++) upTo[i] ??= upTo[i - 1]; // line breaks take no room
    const widthOf = (a, b) => upTo[b] - upTo[a];
    const room = (start) => setAt(start).right - (setAt(start).fromRight ? setAt(start).columnLeft : leftOf(start));
    return { doc, fonts, glyphs, widthOf, room, lines: wrapRanges(text, (i, start) => room(start) + para.size * WRAP_SLACK, widthOf, keptEnd,
      (start) => widestWord(setAt(start), leftOf(start), para.size)) };
  };
  let { doc, fonts, glyphs, lines, widthOf, room } = await layOut(removed);
  // where line i's baseline is, below the first line's old one: as in the PDF, then at the paragraph's line
  // spacing; a line whose text got larger or smaller takes more or less room
  const { baselines } = layout;
  const drop = (i) => baselines[i] ?? baselines.at(-1) + (i - baselines.length + 1) * leading;
  // another line spacing also counts for what comes after the paragraph's last line
  const extraAfter = (i) => { const { step } = setAt(lines[i][0]); return step === null ? 0 : (step - leading) * growth[i]; };
  const stepTo = (i) => { // from line i - 1
    const [start] = lines[i];
    const block = breaksBefore(start);
    if (block > breaksBefore(lines[i - 1][0])) return layout.gap * growth[i] + extraAfter(i - 1);
    return (sets[block].step ?? (block ? leading : drop(i) - drop(i - 1))) * growth[i];
  };
  const growth = lines.map(([start, end]) => Math.max(...(end > start ? styleAt.slice(start, end) : [styleAt[start] ?? styles[0]]).map((s) => s.grow ?? 1)));
  const drops = [];
  growth.forEach((g, i) => drops.push(i ? drops[i - 1] + stepTo(i) : layout.ascent * (g - 1)));
  const change = drops.at(-1) - baselines.at(-1) + para.size * DESCENT * (growth.at(-1) - 1) + extraAfter(lines.length - 1);
  const grownBy = Math.abs(change) < 0.01 ? 0 : change;
  const inRow = cell && grownBy ? growCell(cell, (...by) => underRow(below, ...by), grownBy) : null; // in a table: how its row changes
  const besideIt = !cell && grownBy ? growBeside(below, grownBy) : null; // where text beside it goes on: what moves
  const apart = besideIt && shiftPage(removed, para.pageIndex, besideIt);
  const needed = inRow ? inRow.by : grownBy; // how much more room it takes on the page
  const pushed = needed > 0 && below && (apart || (inRow ? hasRoom(below, needed) : below.bottom + needed <= below.limit)) ? needed : 0;
  // all or nothing: a part-way pull would leave an odd-sized gap
  const pulled = needed < 0 && below && (inRow || apart || below.rect[1] + needed >= below.ceiling) ? -needed : 0;
  const m = para.toUser; // page space (+y down) to user space
  // shortcut: decorations stretch, and text flows onto a new page, only on unrotated pages
  const upright = m[1] === 0 && m[2] === 0 && m[3] < 0;
  // what doesn't fit in the gap below continues on the next page; a box around the text grows first, if it can
  // (only for real growth: something overlapping just below makes spaceBelow negative)
  const box = below?.deco;
  const isTight = !pushed && needed > Math.max(0, box ? Math.min(spaceBelow, box[3] - below.para[3]) : spaceBelow);
  const plan = upright && !inRow && (isTight || (box && !pushed && grownBy > 0)) ? flowPlan(para, layout, drops, grownBy) : null;
  const reachesOnlyMargin = upright && !below && !para.isNew; // no plan then means its lines do fit
  const moving = inRow ? { areas: inRow.areas, cells: cell.cells } : besideIt;
  const stretched = inRow && !isTight ? shiftPage(removed, para.pageIndex, moving) : apart;
  const overflows = inRow ? !stretched : isTight && !plan && !reachesOnlyMargin;
  if (upright && (inRow ? isTight : needed > 0 && ((below?.apart && !besideIt) || plan?.table))) {
    const broken = await breakPage(bytes, para, needed);
    const again = broken && await replaceParagraph(broken.bytes, broken.para, content, { allowOverflow: false, align, leading: spacing, blocks, close, links, keepFonts });
    if (again?.bytes) return { ...again, ...pagesOf([broken, again]), moves: [...broken.moves, ...again.moves] };
  }
  const overflowLines = overflows ? Math.max(1, Math.ceil((needed - spaceBelow) / leading)) : 0; // (a row may be stuck with room left)
  const wantedOwn = [...fonts].filter(([s]) => !s.chosen && s.before.rawName).map(([, f]) => f); // not a standard font the user picked, or that new text started in
  const summary = {
    changedBangla: isRewritten(0, text.length) && BANGLA_LETTER.test(para.text),
    lines: lines.length,
    usedOwnFont: wantedOwn.every((f) => f.usedOwn),
    fallbackChars: [...new Set(wantedOwn.flatMap((f) => f.usedFallback))],
    overflows, overflowLines, pushed: plan ? grownBy : pushed, pulled, newPage: plan ? para.pageIndex + 1 : null, lastPage: null,
    moves: stretched ? [stepOf(para.pageIndex, moving)] : [],
  };
  if (overflows && !allowOverflow) return { ...summary, bytes: null };

  // 3. make room (or close the gap): move the block below, and make the box around the paragraph longer (or shorter)
  // (what can't be moved in place was cut out, and is drawn again as real, searchable content)
  const shift = plan ? 0 : pushed - pulled; // in page space, + is down
  const place = (target, bytesOf, rect, options) => placePiece(doc, target, para, bytesOf, rect, options);
  const moveBy = (d) => moveDown(para, d);
  const shiftBelow = async (from, area, by) => {
    const { kept, block, top, topRect } = moveBlock(from, para.pageIndex, upright ? area : { ...area, deco: null }, by);
    ({ doc, glyphs, widthOf } = await layOut(kept));
    const page = doc.getPage(para.pageIndex);
    if (top) {
      // shrinking: the strip the lost lines took is dropped (pull-up checked nothing else is in it)
      await place(page, top, [topRect[0], topRect[1], topRect[2], topRect[3] + Math.min(0, by)], moveBy(0));
      if (by > 0) { // fill the gap with a thin slice from just above the cut, stretched (its top stays put)
        const k = (STRETCH + by) / STRETCH;
        await place(page, top, [topRect[0], topRect[3] - STRETCH, topRect[2], topRect[3]], (t) => ({ x: 0, y: t * (1 - k), yScale: k }));
      }
    }
    if (block) await place(page, block, keptAbove(area.rect, below.rect[3], by), moveBy(by));
  };
  if (stretched) ({ doc, glyphs, widthOf } = await layOut(stretched));
  else if (shift && !inRow) await shiftBelow(removed, below, shift);
  const firstPage = [layout.firstPage[0], layout.firstPage[1] + (stretched && inRow ? inRow.shift : 0)];
  let movedBy = (box) => {
    if (stretched) return { page: doc.getPage(para.pageIndex), down: downOf(box, moving.areas, moving.cells) };
    return shift && inBlock(box, below.rect) ? { page: doc.getPage(para.pageIndex), down: shift } : null;
  };
  const added = []; // the new pages, when the edit flows over
  if (plan) {
    const { starts, split } = plan;
    const [x0, cut, x1, floor] = below?.rect ?? [];
    const [staying, over] = [[x0, cut, x1, split], [x0, split, x1, floor]]; // of the block below
    const { kept, block } = below ? cutOut(removed, para.pageIndex, over) : { kept: removed };
    if (split > cut) await shiftBelow(kept, { ...below, rect: staying }, grownBy);
    else if (below) ({ doc, glyphs, widthOf } = await layOut(kept));
    const tail = below?.items.filter(([t]) => t >= split) ?? [];
    const [tailTop, tailBottom] = [Math.min(...tail.map(([t]) => t)), Math.max(...tail.map(([, b]) => b))];
    // on a page without a background, light text of its own takes the colour behind it along, and so does what's below
    const { color } = para;
    const isLight = color.length === 4 ? color.every((v) => v < 0.4) : color.every((v) => v > 0.6);
    const behind = starts.length && isLight ? Rect.transform(para.rect, Matrix.invert(m)) : tail.length ? [x0, tailTop, x1, tailBottom] : null;
    const newPage = await pagesLike(doc, bytes, para.pageIndex, () => behind && paperColor(kept, para.pageIndex, behind));
    const addPage = () => added.push(newPage(para.pageIndex + 1 + added.length));
    starts.forEach(addPage);
    if (below) {
      // the rest goes under the paragraph's last lines, spaced as before if there's room for that, or on top of a new page
      let startsAt = layout.contentTop;
      if (starts.length) {
        const lastBaseline = layout.contentTop + layout.ascent + drops.at(-1) - drops[starts.at(-1)];
        const gap = tailTop + grownBy - firstPage[1] - drops.at(-1);
        const room = layout.limit - (tailBottom - tailTop) - lastBaseline;
        if (room >= Math.min(gap, leading)) startsAt = lastBaseline + Math.min(gap, room);
        else addPage();
      } else {
        addPage();
      }
      const target = added.at(-1);
      await place(target, block, over, moveBy(startsAt - tailTop));
      movedBy = (box) => {
        if (inBlock(box, over)) return { page: target, down: startsAt - tailTop };
        return inBlock(box, staying) ? { page: doc.getPage(para.pageIndex), down: grownBy } : null;
      };
    }
  }

  // 4. write the new text line by line (lines that don't fit go to the top of the new page)
  const [dx, dy] = dir;
  const [nx, ny] = [-dy, dx]; // from one line to the next, in page space
  const starts = plan?.starts ?? [];
  const keys = new Map(); // page -> font -> its name on that page
  const fontKey = (page, font) => {
    if (!keys.has(page)) keys.set(page, new Map());
    const onPage = keys.get(page);
    if (!onPage.has(font)) onPage.set(font, page.node.newFontDictionary(font.name, font.ref));
    return onPage.get(font);
  };
  const { angle, toUser } = para;
  const written = []; // each letter's place, for the links over them
  lines.forEach(([start, end], i) => {
    const onNew = starts.findLastIndex((first) => first <= i); // which new page it's on; -1: it stays
    const page = onNew === -1 ? doc.getPage(para.pageIndex) : added[onNew];
    const [ox, oy] = onNew === -1 ? firstPage : [firstPage[0], layout.contentTop + layout.ascent];
    const down = onNew === -1 ? drops[i] : drops[i] - drops[starts[onNew]];
    const set = setAt(start);
    const { firstLeft } = layout;
    const kept = set.align === para.layout.align && keptEnd(start) === end ? keptLine(start) : null; // stays exactly as it was
    const spare = room(start) - widthOf(start, end);
    const shift = kept ? kept.left - firstLeft : set.fromRight ? set.columnLeft - firstLeft + (set.align === "center" ? spare / 2 : spare) : leftOf(start) - firstLeft;
    const at = (along, below) => apply(toUser, [ox + (shift + along) * dx + (down + below) * nx, oy + (shift + along) * dy + (down + below) * ny]);
    const onLine = glyphs.filter((g) => g.at >= start && g.at < end);
    // justified: the spare width goes between the words, except on a paragraph's last line
    const gaps = onLine.filter((g) => g.text === " ").length;
    const stretch = !kept && set.align === "justify" && gaps && i < lines.length - 1 && !BREAK.test(text[end]) ? spare / gaps : 0;
    const advanceOnLine = (g) => (kept && g.was !== null ? g.was : g.advance + (g.text === " " ? stretch : 0));
    let along = 0;
    for (const run of groupBy(onLine, (g) => g.style, (g) => g.font)) {
      const { style, font } = run[0];
      const advances = run.map(advanceOnLine);
      page.pushOperators(...writeRun(run, advances, fontKey(page, font), at(along, style.rise), angle));
      run.forEach((g, k) => { // (places for lines that run straight across; other links stay where they are)
        written.push({ page, at: g.at, end: g.at + g.text.length, line: i, left: ox + shift + along, right: ox + shift + along + advances[k], baseline: oy + down });
        along += advances[k];
      });
    }
    let from = 0;
    groupBy(onLine, (g) => g.style).forEach((run, n, all) => {
      const { style } = run[0];
      const width = (glyphRun) => glyphRun.reduce((w, g) => w + advanceOnLine(g), 0);
      for (const kind of Object.keys(MARKS)) {
        const mark = style[kind];
        // it stops at the run's last letter, not its trailing space (as in Word), unless it goes on
        const marked = mark && !all[n + 1]?.[0].style[kind] ? run.slice(0, run.findLastIndex((g) => g.text.trim()) + 1) : run;
        if (!mark || !marked.length) continue;
        // a thin bar, as Word writes it: pdf.js leaves out some lines drawn less than a pixel wide
        page.drawRectangle({ ...point(at(from, style.size * (mark.drop + mark.thickness / 2))), width: width(marked), height: style.size * mark.thickness,
          rotate: degrees(angle), color: pdfColor(mark.color ?? style.color) });
      }
      from += width(run);
    });
  });
  putAnnotsBack(doc, { page: doc.getPage(para.pageIndex), para, text, written, movedBy, linkAt: links ? linkAt : null });
  const out = await saveDoc(doc);
  // side by side columns keep a page of their own: their text would push the other columns down too
  if (!plan || !layout.alone) return { ...summary, bytes: out };
  const { bytes: flowed, newPage, lastPage } = await runOn(out, para.pageIndex + added.length);
  return { ...summary, bytes: flowed, newPage: added.length > 1 ? summary.newPage : newPage, lastPage };
}

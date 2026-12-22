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
  PDFDocument, PDFOperator, beginText, cmyk, degrees, endText, grayscale, popGraphicsState, pushGraphicsState, rgb,
  rotateAndSkewTextRadiansAndTranslate, setFillingColor, setFontAndSize, toRadians,
} from "pdf-lib";
import { BANGLA_FAMILY, BANGLA_LETTER, familyOf, fontIn } from "./fontnames.js";
import { collectFont, pageFonts, pickFonts, takeKeptFonts } from "./textedit-fonts.js";
import { putAnnotsBack, setAside } from "./textedit-annots.js";
import { insertPageLike, paperColor, splitBlock } from "./textedit-cut.js";
import { lowestGap, runOn } from "./textedit-flow.js";
import { STRETCH, apply, openPdf } from "./textedit-read.js";

export { findParagraph, newParagraph } from "./textedit-read.js";

const { Matrix, PDFPage, Rect } = mupdf;
const WRAP_SLACK = 0.1;          // a line may run this many font sizes past its column before it wraps
const UNDERLINE_DROP = 0.12;      // an added underline sits this many font sizes below the baseline...
const UNDERLINE_THICKNESS = 0.06; // ...and is this thick (close to common fonts' own underline metrics)

const point = ([x, y]) => ({ x, y });

const DESCENT = 0.25; // a line's letters reach about this many font sizes below its baseline

/**
 * How an edit that no longer fits is split over new pages (page space; `baselines` are the new lines', below the
 * first): `starts` is the first line of each new page that gets lines, and the lines before it stay; the block
 * below is split at `split` (its part above moves down by `grownBy` on this page, the rest follows the text over;
 * null when there's no block). Null when nothing has to move over.
 */
function flowPlan({ size }, { firstPage, limit, below, contentTop, ascent }, baselines, grownBy) {
  const count = baselines.length;
  const fitting = (from, top) => { // the first line from `from` on that doesn't fit, its page's first baseline being at `top`
    let i = from;
    while (i < count && top + baselines[i] - (from ? baselines[from] : 0) + size * DESCENT <= limit) i++;
    return i;
  };
  let next = fitting(0, firstPage[1]);
  if (next === count) return below ? { starts: [], split: lowestGap(below.items, below.rect[1], grownBy, limit) } : null;
  const starts = [];
  while (next < count) {
    starts.push(next);
    next = Math.max(next + 1, fitting(next, contentTop + ascent)); // at least one line a page
  }
  return { starts, split: below ? below.rect[1] : null };
}

// ---------- layout ----------

/**
 * Greedy word wrap over ranges of `text`: `maxWidth(i)` is the room on line i and
 * `widthOf(start, end)` measures text.slice(start, end). Hard line breaks are kept.
 * `keptEnd(start)` may say where a line starting there must end.
 * @returns {[number, number][]} each line's [start, end)
 */
export function wrapRanges(text, maxWidth, widthOf, keptEnd = () => null) {
  const lines = [];
  let blockStart = 0;
  for (const block of text.split("\n")) {
    const blockEnd = blockStart + block.length;
    const after = (i, pattern) => { while (i < blockEnd && pattern.test(text[i])) i++; return i; };
    let start = after(blockStart, / /);
    if (start === blockEnd) lines.push([blockStart, blockStart]);
    while (start < blockEnd) {
      let end = keptEnd(start) ?? null;
      if (end === null) {
        end = after(start, /[^ ]/);
        for (let next; end < blockEnd; end = next) {
          next = after(after(end, / /), /[^ ]/);
          if (text[next - 1] === " " || widthOf(start, next) > maxWidth(lines.length)) break;
        }
      }
      lines.push([start, end]);
      start = after(end, / /);
    }
    blockStart = blockEnd + 1;
  }
  return lines;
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
    if (want.family && want.family !== familyOf(own.font.name)) {
      const font = fontIn(fontNames, want.family, want) ?? { ...(fontIn(fontNames, want.family, { bold: false, italic: false }) ?? own.font), ...want, rawName: null };
      return { ...own, font, chosen: font.rawName === null, spacing: { pairs: new Map(), track: 0, space: null } };
    }
    const fits = (f) => f.bold === want.bold && f.italic === want.italic;
    if (fits(own.font)) return own;
    const same = para.styles.find((s) => fits(s.font) && s.size === own.size && s.color.join() === own.color.join()
      && familyOf(s.font.name) === familyOf(own.font.name));
    if (same) return same;
    const sibling = fontIn(fontNames, familyOf(own.font.name), want);
    return { ...own, font: sibling ?? { ...own.font, ...want, rawName: null }, spacing: { ...own.spacing, pairs: new Map() } }; // another font kerns otherwise
  };
  const made = new Map(); // one style object per look, so each font is embedded once
  return runs.map(({ text, style = base, bold, italic, underline = false, color, family, size }) => {
    const own = para.styles[style] ?? para.styles[base];
    const want = { bold: bold ?? own.font.bold, italic: italic ?? own.font.italic, family };
    const key = [style, want.bold, want.italic, underline, color?.join(), family, size].join("|");
    if (!made.has(key)) {
      const styled = fontFor(own, want);
      const grow = size ? size / own.size : 1;
      made.set(key, underline || color || grow !== 1
        ? { ...styled, underline, color: color ?? styled.color, size: size ?? styled.size, rise: (styled.rise ?? 0) * grow, grow } : styled);
    }
    return { text, style: made.get(key) };
  });
}

/** Join runs into one string, dropping \r and spaces at line ends, tabs as spaces; `styleAt[i]` is the style of unit i. */
function flatten(runs) {
  const units = runs.flatMap(({ text, style }) => text.replace(/\r/g, "").replace(/\t/g, " ").split("").map((u) => ({ u, style })));
  const kept = [];
  let atLineEnd = true; // walking backwards: nothing but spaces since the last line break
  for (let i = units.length - 1; i >= 0; i--) {
    const { u } = units[i];
    if (u === "\n") atLineEnd = true;
    else if (u === " ") { if (atLineEnd) continue; }
    else atLineEnd = false;
    kept.push(units[i]);
  }
  kept.reverse();
  return { text: kept.map((x) => x.u).join(""), styleAt: kept.map((x) => x.style) };
}

/** Consecutive pieces of text that share a style, line breaks left out: [{text, style, at}]. */
function segments(text, styleAt) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") continue;
    if (i > 0 && text[i - 1] !== "\n" && out.at(-1)?.style === styleAt[i]) out.at(-1).text += text[i];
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
    if (n === lines.length - 1) return at(line.end) === text.length || text[at(line.end)] === "\n" ? line : null;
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
    out = { ...out, below: null, spaceBelow: Infinity, firstPage: [x + move[0] * a + move[1] * c, y + move[0] * b + move[1] * d] };
  }
  return out;
}

// ---------- public: replace ----------

/**
 * Replace the paragraph `para` (from findParagraph on the same bytes) with `content`: plain
 * text (written in the paragraph's main style), or runs [{text, style?, bold?, italic?, underline?, color?,
 * family?, size?}] where `style` indexes para.styles and the rest override it. `align` changes the alignment and
 * `move` ([x, y] in PDF user space) puts the paragraph elsewhere on the page. No text at all deletes the
 * paragraph; what's below stays where it is. When it grows, what's below it in its column moves down by the added lines (`pushed`, in
 * points); when it shrinks, it moves up by the removed lines (`pulled`), but never into
 * anything beside the paragraph. If growing would push content off the page, what no longer fits
 * (the last lines of the content below, or of the paragraph itself) runs on into the next page's text, or
 * continues on a new page inserted after this one (see textedit-flow.js). Where that can't be done (inside a box, a turned page) and the text doesn't fit the gap below,
 * it isn't written while allowOverflow is false: bytes is null and overflowLines says how
 * many lines too many it needs.
 * @returns {Promise<{bytes: Uint8Array|null, lines: number, usedOwnFont: boolean,
 *   fallbackChars: string[], overflows: boolean, overflowLines: number, pushed: number, pulled: number,
 *   newPage: number|null, lastPage: number|null}>} newPage: the index of the (first) page inserted for what no longer fit;
 *   lastPage: the last following page whose text moved to make room for it
 */
export async function replaceParagraph(bytes, para, content, { allowOverflow = true, align = para.layout.align, move = [0, 0] } = {}) {
  // 1. remove only the old letters; resolve the new text's styles and copy their embedded fonts
  const pdf = openPdf(bytes);
  setAside(pdf, para.pageIndex); // or removing letters takes the links over them too
  let removed, text, styleAt, styles, sources;
  try {
    const page = pdf.loadPage(para.pageIndex);
    let fonts = [];
    try { fonts = pageFonts(page); } catch { /* malformed resources: standard fonts */ }
    const runs = resolveStyles(para, typeof content === "string" ? [{ text: content }] : content, fonts.map((f) => f.name));
    ({ text, styleAt } = flatten(runs));
    styles = [...new Set(styleAt)];
    sources = styles.map((s) => collectFont(pdf, page, fonts, s.font.rawName, piecesIn(text, styleAt, s)));
    if (para.removeRects.length) {
      for (const r of para.removeRects) page.createAnnotation("Redact").setRect(r);
      page.applyRedactions(false, PDFPage.REDACT_IMAGE_NONE, PDFPage.REDACT_LINE_ART_NONE,
        PDFPage.REDACT_TEXT_REMOVE);
    }
    removed = pdf.saveToBuffer("garbage=compact").asUint8Array().slice();
  } finally {
    pdf.destroy();
  }
  if (!text.trim()) {
    const doc = await PDFDocument.load(removed);
    const page = doc.getPage(para.pageIndex);
    takeKeptFonts(page);
    putAnnotsBack(doc, { page, para, text: "", written: [], movedBy: () => null });
    return { bytes: await doc.save(), lines: 0, usedOwnFont: true, fallbackChars: [], overflows: false, overflowLines: 0, pushed: 0, pulled: 0, newPage: null, lastPage: null };
  }

  // 2. wrap the new text into the paragraph's column, measuring each style in its own font
  const layout = relaid(para, align, move);
  const { firstPage, firstLeft, bodyLeft, right, leading, dir, spaceBelow, below, columnLeft } = layout;
  const fromRight = align === "center" || align === "right"; // lines start where their width puts them
  const { source, keptLine } = unchangedParts(para, text, styleAt);
  // Bangla in another font than ours gets other widths, so its lines are broken anew
  const isRewritten = (from, to) => styleAt.slice(from, to).some((s, i) => BANGLA_LETTER.test(text[from + i]) && !s.font.name.startsWith(BANGLA_FAMILY));
  const keptEnd = (start) => {
    const line = keptLine(start);
    const end = line && start + line.end - line.start;
    return line && !isRewritten(start, end) ? end : null;
  };
  const layOut = async (from) => {
    const doc = await PDFDocument.load(from);
    const kept = takeKeptFonts(doc.getPage(para.pageIndex));
    const fonts = new Map();
    for (const [i, s] of styles.entries()) fonts.set(s, await pickFonts(doc, kept, sources[i], s.font, piecesIn(text, styleAt, s), BANGLA_LETTER.test(text)));
    const glyphs = glyphsOf(text, styleAt, fonts, para, source);
    const upTo = [0]; // upTo[i]: how far the text reaches before unit i
    for (const g of glyphs) for (let i = 0; i < g.text.length; i++) upTo[g.at + i + 1] = (upTo[g.at] ?? upTo.at(-1)) + g.advance;
    for (let i = 1; i <= text.length; i++) upTo[i] ??= upTo[i - 1]; // line breaks take no room
    const widthOf = (a, b) => upTo[b] - upTo[a];
    const room = (i) => right - (fromRight ? columnLeft : i === 0 ? firstLeft : bodyLeft);
    return { doc, fonts, glyphs, widthOf, room, lines: wrapRanges(text, (i) => room(i) + para.size * WRAP_SLACK, widthOf, keptEnd) };
  };
  let { doc, fonts, glyphs, lines, widthOf, room } = await layOut(removed);
  // where line i's baseline is, below the first line's old one: as in the PDF, then at the paragraph's line
  // spacing; a line whose text got larger or smaller takes more or less room
  const { baselines } = layout;
  const drop = (i) => baselines[i] ?? baselines.at(-1) + (i - baselines.length + 1) * leading;
  const growth = lines.map(([start, end]) => Math.max(...(end > start ? styleAt.slice(start, end) : [styleAt[start] ?? styles[0]]).map((s) => s.grow ?? 1)));
  const drops = [];
  growth.forEach((g, i) => drops.push(i ? drops[i - 1] + (drop(i) - drop(i - 1)) * g : layout.ascent * (g - 1)));
  const change = drops.at(-1) - baselines.at(-1) + para.size * DESCENT * (growth.at(-1) - 1);
  const grownBy = Math.abs(change) < 0.01 ? 0 : change;
  const pushed = grownBy > 0 && below && below.bottom + grownBy <= below.limit ? grownBy : 0;
  // all or nothing: a part-way pull would leave an odd-sized gap
  const pulled = grownBy < 0 && below && below.rect[1] + grownBy >= below.ceiling ? -grownBy : 0;
  const m = para.toUser; // page space (+y down) to user space
  // shortcut: decorations stretch, and text flows onto a new page, only on unrotated pages
  const upright = m[1] === 0 && m[2] === 0 && m[3] < 0;
  // what doesn't fit continues on the next page; a box around it can't be split, though
  // (only for real growth: something overlapping just below makes spaceBelow negative)
  const needsRoom = !pushed && grownBy > Math.max(0, spaceBelow);
  const plan = needsRoom && upright && !below?.deco ? flowPlan(para, layout, drops, grownBy) : null;
  const reachesOnlyMargin = upright && !below && !para.isNew; // no plan then means its lines do fit
  const overflows = needsRoom && !plan && !reachesOnlyMargin;
  const overflowLines = overflows ? Math.ceil((grownBy - spaceBelow) / leading) : 0;
  const wantedOwn = [...fonts].filter(([s]) => !s.chosen).map(([, f]) => f); // not a standard font the user picked
  const summary = {
    changedBangla: isRewritten(0, text.length) && BANGLA_LETTER.test(para.text),
    lines: lines.length,
    usedOwnFont: wantedOwn.every((f) => f.usedOwn),
    fallbackChars: [...new Set(wantedOwn.flatMap((f) => f.usedFallback))],
    overflows, overflowLines, pushed: plan ? grownBy : pushed, pulled, newPage: plan ? para.pageIndex + 1 : null, lastPage: null,
  };
  if (overflows && !allowOverflow) return { ...summary, bytes: null };

  // 3. make room (or close the gap): cut out the block below and draw it again lower (or higher),
  // as real (searchable) content
  const shift = plan ? 0 : pushed - pulled; // in page space, + is down
  const place = async (target, bytesOf, rect, options) => {
    const [l, b, r, t] = Rect.transform(rect, m);
    const source = (await PDFDocument.load(bytesOf)).getPage(para.pageIndex);
    target.drawPage(await doc.embedPage(source, { left: l, bottom: b, right: r, top: t }, [1, 0, 0, 1, 0, 0]), options(t));
  };
  const moveBy = (d) => () => ({ x: m[2] * d, y: m[3] * d });
  if (shift) {
    const { kept, block, top, topRect } = splitBlock(removed, para.pageIndex, below.rect, upright ? below.deco : null);
    ({ doc, glyphs, widthOf } = await layOut(kept));
    const page = doc.getPage(para.pageIndex);
    if (top) {
      // shrinking: the strip the lost lines took is dropped (pull-up checked nothing else is in it)
      await place(page, top, [topRect[0], topRect[1], topRect[2], topRect[3] + Math.min(0, shift)], moveBy(0));
      if (shift > 0) { // fill the gap with a thin slice from just above the cut, stretched (its top stays put)
        const k = (STRETCH + shift) / STRETCH;
        await place(page, top, [topRect[0], topRect[3] - STRETCH, topRect[2], topRect[3]], (t) => ({ x: 0, y: t * (1 - k), yScale: k }));
      }
    }
    await place(page, block, below.rect, moveBy(shift));
  }
  const inBlock = ([a, b, c, d], [x0, y0, x1, y1]) => (a + c) / 2 > x0 && (a + c) / 2 < x1 && (b + d) / 2 > y0 && (b + d) / 2 < y1;
  let movedBy = (box) => (shift && inBlock(box, below.rect) ? { page: doc.getPage(para.pageIndex), down: shift } : null);
  const added = []; // the new pages, when the edit flows over
  if (plan) {
    const { starts, split } = plan;
    const block = split === null ? null : splitBlock(removed, para.pageIndex, below.rect);
    if (block) ({ doc, glyphs, widthOf } = await layOut(block.kept));
    const { x, y, width, height } = doc.getPage(para.pageIndex).getMediaBox();
    // light text needs its dark paper; shortcut: only its colour, artwork behind the text isn't copied
    const { color } = para.styles[0];
    const isLight = color.length === 4 ? color.every((v) => v < 0.4) : color.every((v) => v > 0.6);
    const paper = isLight ? paperColor(removed, para.pageIndex, Rect.transform(para.rect, Matrix.invert(m))) : null;
    const addPage = () => {
      const page = insertPageLike(doc, doc.getPage(para.pageIndex), para.pageIndex + 1 + added.length);
      if (paper) page.drawRectangle({ x, y, width, height, color: rgb(...paper) });
      added.push(page);
    };
    starts.forEach(addPage);
    if (block) {
      const [x0, cut, x1, floor] = below.rect;
      if (split > cut) await place(doc.getPage(para.pageIndex), block.block, [x0, cut, x1, split], moveBy(grownBy));
      // the rest goes under the paragraph's last lines, spaced as before if there's room for that, or on top of a new page
      const tail = below.items.filter(([t]) => t >= split);
      const [tailTop, tailBottom] = [Math.min(...tail.map(([t]) => t)), Math.max(...tail.map(([, b]) => b))];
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
      await place(target, block.block, [x0, split, x1, floor], moveBy(startsAt - tailTop));
      movedBy = (box) => {
        if (inBlock(box, [x0, split, x1, floor])) return { page: target, down: startsAt - tailTop };
        return inBlock(box, [x0, cut, x1, split]) ? { page: doc.getPage(para.pageIndex), down: grownBy } : null;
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
    const kept = align === para.layout.align && keptEnd(start) === end ? keptLine(start) : null; // stays exactly as it was
    const spare = room(i) - widthOf(start, end);
    const shift = kept ? kept.left - firstLeft : fromRight ? columnLeft - firstLeft + (align === "center" ? spare / 2 : spare) : i === 0 ? 0 : bodyLeft - firstLeft;
    const at = (along, below) => apply(toUser, [ox + (shift + along) * dx + (down + below) * nx, oy + (shift + along) * dy + (down + below) * ny]);
    const onLine = glyphs.filter((g) => g.at >= start && g.at < end);
    // justified: the spare width goes between the words, except on a paragraph's last line
    const gaps = onLine.filter((g) => g.text === " ").length;
    const stretch = !kept && align === "justify" && gaps && i < lines.length - 1 && text[end] !== "\n" ? spare / gaps : 0;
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
    for (const run of groupBy(onLine, (g) => g.style)) {
      const { style } = run[0];
      const width = (glyphRun) => glyphRun.reduce((w, g) => w + advanceOnLine(g), 0);
      // the underline stops at the run's last letter, not its trailing space (as in Word)
      const inked = run.slice(0, run.findLastIndex((g) => g.text.trim()) + 1);
      if (style.underline && inked.length) {
        const below = style.size * UNDERLINE_DROP;
        page.drawLine({ start: point(at(from, below)), end: point(at(from + width(inked), below)),
          thickness: style.size * UNDERLINE_THICKNESS, color: pdfColor(style.color) });
      }
      from += width(run);
    }
  });
  putAnnotsBack(doc, { page: doc.getPage(para.pageIndex), para, text, written, movedBy });
  const out = await doc.save();
  // side by side columns keep a page of their own: their text would push the other columns down too
  if (!plan || !layout.alone) return { ...summary, bytes: out };
  const { bytes: flowed, newPage, lastPage } = await runOn(out, para.pageIndex + added.length);
  return { ...summary, bytes: flowed, newPage: added.length > 1 ? summary.newPage : newPage, lastPage };
}

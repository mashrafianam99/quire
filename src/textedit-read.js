// Reading the paragraph under a click, for textedit-pdf.js to write again: MuPDF reads the page's lines,
// findParagraph groups the clicked line with its neighbours and records the paragraph's styles, spacing,
// alignment and geometry, and what lies below it.
import * as mupdf from "mupdf";
import { BANGLA_LETTER, describeFont } from "./fontnames.js";
import { LIST_MARKER, LONE_MARKER, markerOf } from "./lists.js";
import { linksOver } from "./textedit-annots.js";
import { markKey, markLetters } from "./textedit-marks.js";
import { pageFonts } from "./textedit-fonts.js";

const { Matrix, Rect } = mupdf;
const MAX_BUSY_MS = 40;
const REMOVE_INSET = 0.4;        // how much of a letter's height is left out above and below the strip that removes it
const SAME_SIZE = 0.1;           // lines of one paragraph differ in font size by at most 10%
const LEADING_RANGE = [0.9, 2];  // baseline gap, in font sizes, for consecutive paragraph lines
const LEADING_SLACK = 0.2;       // ...and each gap matches the first one within 0.2 font sizes
const ALIGN_SLACK = 0.6;         // left edges align within 0.6 font sizes
const HANG_MAX = 4;              // a list item's text may start up to 4 font sizes right of its marker
const JOIN_GAP = 1.2;            // pieces on one baseline closer than this (font sizes) are one line; wider gaps are table cells
const SPACE_GAP = 0.25;          // a gap wider than this (in font sizes) between pieces is a space
const DEFAULT_LEADING = 1.2;

export const apply = ([a, b, c, d, e, f], [x, y]) => [x * a + y * c + e, x * b + y * d + f];
// a vowel sign twice in a row isn't Bangla: some PDFs list the one drawn for both halves of a joined letter
const isRepeatedSign = (c, last) => c === last && /[\u09be-\u09cc]/.test(c);
const INVISIBLE_LETTER = /[\u200b\ufeff]/; // zero-width spaces (Google Docs writes them): nothing to keep, and no font has them

export function openPdf(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  const pdf = doc.asPDF();
  if (!pdf) { doc.destroy(); throw new Error("Only PDF files can be edited."); }
  if (pdf.needsPassword()) { doc.destroy(); throw new Error("Quire can't edit password-protected PDFs yet."); }
  return pdf;
}

// ---------- reading lines ----------

/** Visual lines and image boxes of a page in MuPDF page space (top-left origin, y down). */
function readPage(page, text = page.toStructuredText("preserve-whitespace,preserve-images")) {
  const raw = [];
  const images = [];
  let line = null;
  text.walk({
    onImageBlock(bbox) { images.push(bbox); },
    beginLine(bbox, wmode, dir) { line = { bbox, wmode, dir, chars: [] }; },
    onChar(c, origin, font, size, quad, color) {
      if (INVISIBLE_LETTER.test(c) || isRepeatedSign(c, line.chars.at(-1)?.c)) return;
      line.chars.push({ c, origin, size, quad, color,
        font: describeFont(font.getName(), font.isBold(), font.isItalic(), font.isMono()) });
    },
    endLine() { if (line.chars.length) raw.push(finishLine(line)); line = null; },
  });
  return { lines: mergeBaselines(raw), images };
}

/** Whether a drawing reaches from one side of the page to the other, as page backgrounds do. */
export const edgeToEdge = ([x0, , x1], [px0, , px1]) => x0 <= px0 + 1 && x1 >= px1 - 1;

const isWhite = (color) => (color.length === 4 ? color.every((v) => v < 0.01) : color.every((v) => v > 0.99));

const RULE_HEIGHT = 5; // pt; a drawing no higher than this, and wider than it's high, may underline text

/** A device colour as grey, RGB or CMYK components, or null for the letters' own (spot colours and the like). */
const plainColor = (cs, color) => (cs.isGray() || cs.isRGB() || cs.isCMYK() ? [...color] : null);

/**
 * `drawings`: the page-space bounds of everything drawn (fills and strokes), cut to where it shows through its clips.
 * White from edge to edge is left out: it's the paper, which moved text brings a slice of. `rules`: the thin horizontal
 * ones, {rect, color}, which may be underlines.
 */
function readDrawings(page) {
  const drawings = [];
  const rules = [];
  const bounds = page.getBounds();
  const clips = [bounds];
  const cut = ([a, b, c, d]) => {
    const [x0, y0, x1, y1] = clips.at(-1);
    const r = [Math.max(a, x0), Math.max(b, y0), Math.min(c, x1), Math.min(d, y1)];
    return r[0] < r[2] && r[1] < r[3] ? r : null;
  };
  const add = (r) => { const shown = cut(r); if (shown) drawings.push(shown); };
  const addRule = (r, cs, color) => {
    if (r[3] - r[1] > RULE_HEIGHT || r[2] - r[0] < r[3] - r[1]) return;
    if (cut(r)?.every((v, i) => Math.abs(v - r[i]) < 0.5)) rules.push({ rect: r, color: plainColor(cs, color) }); // whole, not a sliver of something
  };
  const pushClip = (r) => clips.push(r ? (cut(r) ?? [0, 0, 0, 0]) : clips.at(-1));
  const device = new mupdf.Device({
    fillPath(path, evenOdd, ctm, cs, color, alpha) {
      const r = path.getBounds(null, ctm);
      if (alpha > 0.1 && !(isWhite(color) && edgeToEdge(r, bounds))) add(r);
      if (alpha === 1) addRule(r, cs, color);
    },
    strokePath(path, stroke, ctm, cs, color, alpha) {
      const r = path.getBounds(stroke, ctm);
      if (alpha > 0.1) add(r);
      if (alpha === 1 && !stroke.getDashes()?.length) addRule(r, cs, color);
    },
    clipPath(path, evenOdd, ctm) { pushClip(path.getBounds(null, ctm)); },
    clipStrokePath(path, stroke, ctm) { pushClip(path.getBounds(stroke, ctm)); },
    clipText() { pushClip(null); },
    clipStrokeText() { pushClip(null); },
    clipImageMask() { pushClip(null); },
    endMask() { pushClip(null); },
    popClip() { if (clips.length > 1) clips.pop(); },
  });
  try {
    page.run(device, Matrix.identity);
  } finally {
    device.close();
  }
  return { drawings, rules };
}

const DECORATION_SIDE = 2;    // a bar or box edge this many font sizes beside the paragraph belongs to it
const DECORATION_SHARE = 0.5; // a drawing over half the page is a background, not a decoration
export const STRETCH = 1;            // pt; the slice of a decoration stretched to fill the space a paragraph grows by...
const SLICE_MARGIN = 1;       // ...which drawings must cross with this much to spare above and below

/**
 * The drawings around a paragraph that should grow or shrink with it (a callout's box and accent
 * bar, a table cell's sides): they start at or above its top and reach below its bottom, beside or
 * behind it. Their union in page space, or null.
 */
function decorationsAround(drawings, para, [px0, py0, px1, py1]) {
  const size = para[0].size;
  const [top, bottom] = [Math.min(...para.map((l) => l.bbox[1])), Math.max(...para.map((l) => l.bbox[3]))];
  const [left, right] = [Math.min(...para.map((l) => l.bbox[0])), Math.max(...para.map((l) => l.bbox[2]))];
  const pageArea = (px1 - px0) * (py1 - py0);
  const around = drawings.filter(([a, b, c, d]) => b <= top + size && d > bottom + 0.5
    && c > left - size * DECORATION_SIDE && a < right + size * DECORATION_SIDE
    && (c - a) * (d - b) < pageArea * DECORATION_SHARE);
  if (!around.length) return null;
  return {
    rect: [Math.min(...around.map((r) => r[0])), Math.min(...around.map((r) => r[1])),
      Math.max(...around.map((r) => r[2])), Math.max(...around.map((r) => r[3]))],
    innerBottom: Math.min(...around.map((r) => r[3])), // the cut must stay inside all of them
  };
}

const MIN_RISE = 0.05; // a letter this many font sizes off its line's baseline is raised or lowered (x², H₂O)

const styleKey = (ch) => `${ch.font.rawName}|${ch.size.toFixed(1)}|${ch.color.join()}|${ch.rise ? ch.rise.toFixed(1) : ""}|${markKey(ch.underline)}|${markKey(ch.strike)}`;

/** The style most of a line's letters have (a line starting with a bold word is still body text). */
function dominantStyle(chars) {
  const counts = new Map();
  for (const ch of chars) if (ch.c.trim()) counts.set(styleKey(ch), (counts.get(styleKey(ch)) ?? 0) + 1);
  const best = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  return chars.find((ch) => styleKey(ch) === best) ?? chars[0];
}

const SIGN_BEFORE = /[\u09bf\u09c7\u09c8]/; // drawn left of its letter, typed after it
const CONSONANT = /[\u0995-\u09b9\u09ce\u09dc-\u09df\u09f0\u09f1]/;
const SHAPE_REACH = 0.1;    // font sizes; a letter goes when a box touches it at all
const NARROW_SIGN = 0.4;    // such a sign is narrower than this (font sizes)...
const NARROWER_THAN = 0.7;  // ...and than this much of the letter it goes with

/**
 * Some PDFs list Bangla in the order it's drawn, with a sign like ি before its letter. Then the sign has the narrow
 * width of its own shape; in typed order it has the letter's, or none. Only the letters change places here.
 * shortcut: a র্ drawn above the letters after it can't be told apart, so it stays where the PDF lists it
 */
function inTypedOrder(chars) {
  const widthOf = (ch) => ch.quad[2] - ch.quad[0];
  const letters = chars.map((ch) => ch.c);
  for (let i = 0; i + 1 < chars.length; i++) {
    const next = chars[i + 1];
    const width = widthOf(chars[i]);
    if (!SIGN_BEFORE.test(letters[i]) || !CONSONANT.test(letters[i + 1])) continue;
    if (i && chars[i].quad[0] < chars[i - 1].quad[0]) continue; // it was put left of the letter listed before it
    if (width <= 0.01 * next.size || width > NARROW_SIGN * next.size || width > NARROWER_THAN * widthOf(next)) continue;
    let last = i + 1; // the joined letters it stands before
    while (letters[last + 1] === "\u09cd" && CONSONANT.test(letters[last + 2] ?? "")) last += 2;
    letters.splice(i, last - i + 1, ...letters.slice(i + 1, last + 1), letters[i]);
    i = last;
  }
  return chars.map((ch, i) => (ch.c === letters[i] ? ch : { ...ch, c: letters[i] }));
}

/**
 * Whether a Bangla letter was listed without a width. A joined letter can be drawn as several shapes with only the
 * first one's text and width listed, so another shape may follow right after it.
 */
const hidesShape = (ch) => BANGLA_LETTER.test(ch.c) && Math.abs(ch.quad[2] - ch.quad[0]) + Math.abs(ch.quad[3] - ch.quad[1]) < 0.01 * ch.size;

function finishLine(read) {
  const l = { ...read, chars: inTypedOrder(read.chars) };
  const styled = dominantStyle(l.chars);
  const start = l.chars.findIndex((ch) => ch.c.trim());
  const end = l.chars.findIndex((ch, i) => i > start && !ch.c.trim());
  const lastOfWord = start === -1 ? null : l.chars[(end === -1 ? l.chars.length : end) - 1];
  const horizontal = l.wmode === 0 && Math.abs(l.dir[1]) < 0.01 && l.dir[0] > 0;
  const baseline = styled.origin[1];
  return {
    ...l,
    chars: horizontal ? l.chars.map((ch) => ({ ...ch, rise: riseOf(ch, baseline) })) : l.chars,
    firstWordEnd: lastOfWord ? lastOfWord.quad[2] : l.bbox[0], // right edge of the first word (none: blank line)
    text: l.chars.map((ch) => ch.c).join(""),
    size: styled.size, font: styled.font, color: styled.color,
    left: (l.chars[start] ?? l.chars[0]).origin[0], baseline, // spaces around a line don't count
    right: l.chars.findLast((ch) => ch.c.trim())?.quad[2] ?? l.bbox[2],
    horizontal,
  };
}

/** How far below the baseline a letter sits (page space; negative is raised), 0 when it's on it. */
function riseOf(ch, baseline) {
  const rise = ch.origin[1] - baseline;
  return Math.abs(rise) > ch.size * MIN_RISE ? rise : 0;
}

/** MuPDF may split one visual line into pieces (font changes, gaps); join close pieces. */
function mergeBaselines(lines) {
  const sorted = [...lines].sort((a, b) => a.baseline - b.baseline || a.left - b.left);
  const out = [];
  for (const l of sorted) {
    const prev = out.at(-1);
    const gap = prev ? l.bbox[0] - prev.bbox[2] : Infinity;
    if (prev && prev.horizontal && l.horizontal && Math.abs(l.baseline - prev.baseline) < prev.size * 0.3
      && gap > -prev.size && gap < prev.size * (LONE_MARKER.test(prev.text) ? HANG_MAX : JOIN_GAP)) {
      const last = prev.chars.at(-1);
      const [, y0, x0, , , y1] = last.quad; // the gap becomes a space as wide as it is
      const isShape = hidesShape(last) && gap < prev.size; // the gap is filled by the rest of a joined letter
      const space = gap > prev.size * SPACE_GAP && !/\s$/.test(prev.text) && !isShape
        ? [{ ...last, c: " ", origin: [x0, last.origin[1]], quad: [x0, y0, x0 + gap, y0, x0, y1, x0 + gap, y1] }] : [];
      out[out.length - 1] = {
        ...prev,
        text: prev.text + (space.length ? " " : "") + l.text,
        chars: [...prev.chars, ...space, ...l.chars.map((ch) => ({ ...ch, rise: riseOf(ch, prev.baseline) }))],
        ...(prev.text.trim() ? {} : { left: l.left, firstWordEnd: l.firstWordEnd }), // nothing but spaces before it
        right: l.text.trim() ? l.right : prev.right,
        bbox: [prev.bbox[0], Math.min(prev.bbox[1], l.bbox[1]), l.bbox[2], Math.max(prev.bbox[3], l.bbox[3])],
      };
    } else {
      out.push(l);
    }
  }
  return out;
}

// ---------- grouping lines into a paragraph ----------

const overlaps = (a, b) => a.bbox[0] < b.bbox[2] && b.bbox[0] < a.bbox[2];

/** The nearest line below (dir 1) or above (dir -1) `line` that shares horizontal space with it. */
function neighbour(lines, line, dir) {
  let best = null;
  for (const l of lines) {
    const d = (l.baseline - line.baseline) * dir;
    if (d > line.size * 0.3 && overlaps(l, line) && (!best || d < (best.baseline - line.baseline) * dir)) best = l;
  }
  return best;
}

/**
 * Whether `below` continues the paragraph that `above` belongs to, in a column ending at `right`.
 * `setting` is how the two are aligned with each other when that isn't on the left (see pairSetting).
 */
function continues(above, below, leading, right, setting) {
  if (!above.horizontal || !below.horizontal) return false;
  // If below's first word would have fit at the end of above, above ended its paragraph.
  const firstWord = below.firstWordEnd - below.left;
  const free = setting ? setting.room - (above.right - above.left) : right - above.right;
  if (above.size * SPACE_GAP + firstWord < free - 1) return false;
  if (Math.abs(above.size - below.size) > above.size * SAME_SIZE) return false;
  if (above.font.bold !== below.font.bold || above.font.family !== below.font.family) return false;
  if (LIST_MARKER.test(below.text)) return false; // a new list item starts a new paragraph
  const gap = below.baseline - above.baseline;
  if (gap < above.size * LEADING_RANGE[0] || gap > above.size * LEADING_RANGE[1]) return false;
  if (leading !== undefined && Math.abs(gap - leading) > above.size * LEADING_SLACK) return false;
  if (setting) return true;
  const shift = below.left - above.left;
  return Math.abs(shift) <= above.size * ALIGN_SLACK
    || (LIST_MARKER.test(above.text) && shift > 0 && shift < above.size * HANG_MAX);
}

function collectParagraph(lines, clicked, bounds, drawings) {
  if (!clicked.horizontal) return [clicked]; // shortcut: rotated/vertical text is edited one line at a time
  const rightOf = (line) => columnRight(lines, [line], bounds);
  const para = [clicked];
  let leading;
  for (let cur = clicked, next; (next = neighbour(lines, cur, 1))
    && continues(cur, next, leading, rightOf(cur), pairSetting(lines, drawings, cur, next)); cur = next) {
    leading ??= next.baseline - cur.baseline;
    para.push(next);
  }
  for (let cur = clicked, prev; !LIST_MARKER.test(cur.text) && (prev = neighbour(lines, cur, -1))
    && continues(prev, cur, leading, rightOf(prev), pairSetting(lines, drawings, prev, cur)); cur = prev) {
    leading ??= cur.baseline - prev.baseline;
    para.unshift(prev);
  }
  return para;
}

// ---------- alignment ----------

const CENTRE_SLACK = 0.3;  // centres (or a centre and its column's) agree within this many font sizes
const EDGE_SLACK = 0.5;    // pt; edges set flush agree this closely
const MIN_INDENT = 1.5;    // a line is only centred or right-aligned with this many font sizes free beside it
const SHARED_EDGE = 2;     // this many other lines with the same edge make it a margin, not a coincidence
const SHORT_LINE = 0.6;    // a lone right-aligned line fills at most this share of the text's width

const mid = (l) => (l.left + l.right) / 2;
const near = (a, b, slack = EDGE_SLACK) => Math.abs(a - b) <= slack;

/** How many other horizontal lines start where `line` does. */
const sameLeft = (lines, line) => lines.filter((l) => l !== line && l.horizontal && l.text.trim() && near(l.left, line.left)).length;

/** Left and right edge of all the page's text. */
function textEdges(lines) {
  const shown = lines.filter((l) => l.horizontal && l.text.trim());
  return [Math.min(...shown.map((l) => l.left)), Math.max(...shown.map((l) => l.right))];
}

/** The smallest drawing that holds all of `para` with room on both sides (a box, a button, a table cell). */
function boxAround(drawings, para) {
  const size = para[0].size;
  return drawings
    .filter(([x0, y0, x1, y1]) => para.every((l) => x0 < l.left && x1 > l.right && y0 < l.baseline && y1 > l.baseline - size / 2))
    .sort((a, b) => (a[2] - a[0]) * (a[3] - a[1]) - (b[2] - b[0]) * (b[3] - b[1]))[0] ?? null;
}

/** [left, right] around `centre` that `para` may fill: its box, else the text's margins, less any neighbour on its lines. */
function centredColumn(lines, drawings, para, centre) {
  const size = para[0].size;
  const box = boxAround(drawings, para);
  const [left, right] = box ? [box[0] + size / 2, box[2] - size / 2] : textEdges(lines);
  const beside = lines.filter((l) => !para.includes(l) && l.text.trim()
    && para.some((p) => l.bbox[1] < p.bbox[3] && p.bbox[1] < l.bbox[3]));
  const half = Math.min(centre - left, right - centre,
    ...beside.map((l) => (mid(l) < centre ? centre - l.right : l.left - centre) - size * SPACE_GAP * 2));
  const own = Math.max(...para.map((l) => l.right - l.left)) / 2;
  return [centre - Math.max(half, own), centre + Math.max(half, own)];
}

/** How far left a right-aligned `para` may reach: its neighbour on the left, else the text's left margin. */
function rightColumnStart(lines, para) {
  const own = Math.min(...para.map((l) => l.left));
  const beside = lines.filter((l) => !para.includes(l) && l.text.trim() && l.right <= own
    && para.some((p) => l.bbox[1] < p.bbox[3] && p.bbox[1] < l.bbox[3]));
  return Math.min(own, Math.max(textEdges(lines)[0], ...beside.map((l) => l.right + para[0].size * SPACE_GAP * 2)));
}

/**
 * When two lines are centred on each other, or flush right, rather than aligned on the left:
 * {align, room: how wide their column is}. A first line's indent isn't mistaken for either, since
 * the line under it starts at a margin other lines share.
 */
function pairSetting(lines, drawings, above, below) {
  if (!above.horizontal || !below.horizontal || near(above.left, below.left)) return null;
  if (LIST_MARKER.test(above.text) || [above, below].some((l) => sameLeft(lines, l) >= SHARED_EDGE)) return null;
  const apart = Math.abs(above.left - below.left) > above.size * ALIGN_SLACK; // else it may be left-aligned, not quite exactly
  if (apart && near(mid(above), mid(below), above.size * CENTRE_SLACK)) {
    const [left, right] = centredColumn(lines, drawings, [above, below], mid(above));
    return { align: "center", room: right - left };
  }
  if (near(above.right, below.right)) return { align: "right", room: above.right - rightColumnStart(lines, [above, below]) };
  return null;
}

/**
 * How the paragraph is set: "left", "center", "right" or "justify", with the column [left, right]
 * it's set in (page space; for left it's worked out by columnRight).
 */
function alignmentOf(lines, drawings, para, [px0, , px1]) {
  const [first] = para;
  if (!first.horizontal || !first.text.trim()) return { align: "left" };
  const { size } = first;
  const others = lines.filter((l) => !para.includes(l) && l.horizontal && l.text.trim());
  const lefts = para.slice(1).every((l) => near(l.left, para[1].left)); // all but a first line's indent
  if (para.length > 1 && !lefts || para.length === 2 && !near(first.left, para[1].left)) {
    // compared with the line that starts furthest from the first: nearly equal lines don't tell
    const far = para.reduce((a, b) => (Math.abs(b.left - first.left) > Math.abs(a.left - first.left) ? b : a));
    const setting = pairSetting(lines, drawings, first, far);
    if (setting?.align === "right") return { align: "right", column: [rightColumnStart(lines, para), first.right] };
    if (setting) return { align: "center", column: centredColumn(lines, drawings, para, mid(first)) };
  }
  // justified: lines that start together also end together, all but each paragraph's last
  const full = para.slice(0, -1);
  const bodyLeft = (para[1] ?? first).left;
  const edge = full.at(-1)?.right ?? first.right;
  const flush = [...full, ...others.filter((l) => near(l.left, bodyLeft))].filter((l) => near(l.right, edge));
  // (one line alone can't tell: cells of a column often end together too)
  if (full.length && full.every((l) => near(l.right, edge)) && flush.length > SHARED_EDGE) return { align: "justify", column: [bodyLeft, edge] };
  if (para.length > 1) return { align: "left" };

  // one line: judged by the box it's in, else by the page and the other lines
  const free = size * MIN_INDENT;
  const box = boxAround(drawings, para);
  if (box && first.left - box[0] > free && near(mid(first), (box[0] + box[2]) / 2, size * CENTRE_SLACK)) {
    return { align: "center", column: centredColumn(lines, drawings, para, (box[0] + box[2]) / 2) };
  }
  if (sameLeft(lines, first) >= SHARED_EDGE) return { align: "left" };
  // figures in a column that end together but start apart
  const flushRight = others.filter((l) => near(l.right, first.right) && overlaps(l, first));
  const [left, right] = textEdges(others.length ? others : para);
  const short = first.right - first.left < (right - left) * SHORT_LINE;
  if (short && first.left - left > free) {
    if (flushRight.filter((l) => !near(l.left, first.left)).length >= SHARED_EDGE || near(first.right, right)) {
      return { align: "right", column: [rightColumnStart(lines, para), first.right] };
    }
  }
  const centre = [(px0 + px1) / 2, (left + right) / 2].find((x) => near(mid(first), x, size * CENTRE_SLACK));
  if (centre !== undefined && first.left - left > free) {
    return { align: "center", column: centredColumn(lines, drawings, para, centre) };
  }
  return { align: "left" };
}

/**
 * Join a paragraph's lines into one string; returns the text, where each line starts in it (`starts`,
 * counting the spaces dropped before it), its style runs, and `original`: each line's [start, end) and
 * left edge, and for every unit of the text how far it is to the next letter (null across lines).
 */
function joinLines(para) {
  let text = "";
  const units = []; // one per UTF-16 unit of text
  const starts = [];
  const lines = [];
  para.forEach((l, i) => {
    const lead = l.text.length - l.text.trimStart().length;
    const piece = l.text.replace(/\s+$/, "").slice(lead);
    if (i > 0 && !text.endsWith("-")) { // keep hyphenated words joined as they were
      text += " ";
      units.push({ ch: units.at(-1)?.ch ?? l.chars[0], advance: null });
    }
    starts.push(text.length - lead);
    lines.push({ start: text.length, end: text.length + piece.length, left: l.left });
    text += piece;
    const own = l.chars.flatMap((ch, k) => Array.from({ length: ch.c.length }, () => ({ ch, advance: advanceOf(l, k) })));
    units.push(...own.slice(lead, lead + piece.length));
  });
  const original = { lines, advances: units.map((u) => u.advance),
    boxes: units.map(({ ch: { quad: q, origin }, advance }, i) => (advance === null && text[i] === " " ? null // a space for a line's end
      : [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7]), origin[1]])), // page space, and the baseline
    // the rest of a ligature: a letter without a width of its own
    joined: units.map(({ ch }) => Boolean(ch.c.trim()) && ch.quad[2] - ch.quad[0] === 0 && ch.quad[3] - ch.quad[1] === 0) };
  return { text, starts, original, ...styleRuns(text, units.map((u) => u.ch)) };
}

/** How far it is from letter `i` of a line to the next one, or null for the last. */
function advanceOf({ chars, dir: [dx, dy] }, i) {
  const [ch, next] = [chars[i], chars[i + 1]];
  return next ? (next.origin[0] - ch.origin[0]) * dx + (next.origin[1] - ch.origin[1]) * dy : null;
}

/** Split text into runs of one style: {runs: [{text, style}], styles: [{font, size, color, rise, key}]}. */
function styleRuns(text, charStyles) {
  const styles = [];
  const keys = [];
  const runs = [];
  [...text].reduce((i, ch) => {
    const key = styleKey(charStyles[i]);
    let style = keys.indexOf(key);
    if (style === -1) {
      const { font, size, color, rise = 0, underline, strike } = charStyles[i];
      style = styles.push({ font, size, color, rise, underline, strike, key }) - 1;
      keys.push(key);
    }
    if (runs.at(-1)?.style === style) runs.at(-1).text += ch;
    else runs.push({ text: ch, style });
    return i + ch.length;
  }, 0);
  return { runs, styles };
}

/**
 * Where the paragraph's column ends: the furthest right edge of lines aligned with it, but
 * never past text sitting to its right on the same lines (a neighbouring table cell or column).
 */
function columnRight(lines, para, pageBounds) {
  const left = para[0].left, size = para[0].size;
  const own = Math.max(...para.map((l) => l.bbox[2]));
  const aligned = lines.filter((l) => l.horizontal && !para.includes(l)
    && Math.abs(l.left - left) <= size * ALIGN_SLACK);
  const right = aligned.length
    ? Math.max(own, ...aligned.map((l) => l.bbox[2]))
    : Math.max(own, pageBounds[2] - (left - pageBounds[0])); // nothing aligned: mirror the left margin
  const neighbours = lines.filter((l) => !para.includes(l) && l.bbox[0] >= own
    && para.some((p) => l.bbox[1] < p.bbox[3] && p.bbox[1] < l.bbox[3])); // shares a line's height
  return Math.min(right, ...neighbours.map((l) => l.bbox[0] - size * SPACE_GAP * 2));
}

const AHEAD = 6;         // what stands beside the next few lines limits how wide new ones may be
const FULL_LINE = 0.6;   // a page whose longest line fills less of its width than this, and has no broken lines, doesn't show where its text ends

/**
 * How far right new words of a left-aligned paragraph may go: `right` (columnRight), or further where only short lines
 * start at this place, as in a list: to where the text around it ends. Never past what's beside the paragraph or the
 * lines it may grow by, nor past where its own lines were broken.
 */
function writingRight(lines, images, drawings, para, right, leading, [px0, , px1]) {
  const [first, last] = [para[0], para.at(-1)];
  const { size } = first;
  const own = Math.max(...para.map((l) => l.right));
  const shown = lines.filter((l) => l.horizontal && l.text.trim());
  const margin = Math.min(...shown.map((l) => l.left));
  const mirrored = px1 - Math.max(0, margin - px0);
  const around = shown.filter((l) => !para.includes(l) && l.left <= first.left + size * ALIGN_SLACK && l.right > first.left).map((l) => l.right);
  const widest = Math.max(right, ...around);
  const isBroken = (l) => { const next = neighbour(lines, l, 1); return next && continues(l, next, undefined, widest, null); };
  const edge = widest - margin < (mirrored - margin) * FULL_LINE && !shown.some(isBroken) ? mirrored : widest;
  // each line's next word didn't fit
  const broken = para.slice(1).map((l, i) => para[i].right + size * SPACE_GAP + l.firstWordEnd - l.left - 1);
  const [top, bottom] = [first.bbox[1], last.bbox[3] + leading * AHEAD];
  const beside = [...shown.filter((l) => !para.includes(l)).map((l) => l.bbox), ...images, ...drawings]
    .filter(([x0, y0, , y1]) => x0 >= own - 1 && y0 < bottom && y1 > top).map(([x0]) => x0 - size / 2);
  const box = boxAround(drawings, para);
  const inBox = box ? box[2] - Math.max(size * SPACE_GAP, Math.min(first.left - box[0], size)) : Infinity;
  return Math.max(right, Math.min(edge, inBox, ...broken, ...beside));
}

const MAX_KERN = 0.3;     // a letter moved further than this (font sizes) wasn't kerned but placed
const MIN_TRACKING = 0.005;
const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];

/**
 * How the PDF spaces the letters of one style, in font sizes: `pairs` ("AV" -> how much closer or
 * further than the letters' own widths), `track` (letter spacing: what most of the paragraph's pairs get) and
 * `space` (how wide a space is). Kerning is learned from the whole page, spaces from the
 * paragraph only (in justified text, from its last line: the others' are stretched).
 */
function spacingOf(key, lines, para, align) {
  const pairs = new Map();
  const spaces = [];
  const natural = align === "justify" ? para.slice(-1) : para;
  for (const line of [...para, ...lines.filter((l) => !para.includes(l))]) {
    const [dx, dy] = line.dir;
    const isOwn = para.includes(line);
    line.chars.forEach((ch, i) => {
      const next = line.chars[i + 1];
      if (!next || styleKey(ch) !== key) return;
      const advance = advanceOf(line, i) / ch.size;
      const width = ((ch.quad[2] - ch.quad[0]) * dx + (ch.quad[3] - ch.quad[1]) * dy) / ch.size;
      if (ch.c === " ") {
        if (natural.includes(line) && advance > 0) spaces.push(advance);
      } else if (Math.abs(advance - width) < MAX_KERN) {
        const pair = ch.c + next.c;
        const known = pairs.get(pair) ?? { isOwn, seen: [] };
        if (known.isOwn === isOwn) known.seen.push(advance - width); // the paragraph's own count first
        pairs.set(pair, known);
      }
    });
  }
  const kerns = new Map([...pairs].map(([pair, { seen }]) => [pair, median(seen)]));
  const own = [...pairs].filter(([, { isOwn }]) => isOwn).map(([pair]) => kerns.get(pair));
  const track = own.length ? median(own) : 0;
  return { pairs: kerns, track: Math.abs(track) < MIN_TRACKING ? 0 : track, space: spaces.length ? median(spaces) : null };
}

/** Line spacing for a one-line paragraph: the smallest normal gap to a same-size line nearby. */
export function nearbyLeading(lines, line) {
  const gaps = lines
    .filter((l) => l !== line && l.horizontal && Math.abs(l.size - line.size) <= line.size * SAME_SIZE)
    .map((l) => Math.abs(l.baseline - line.baseline))
    .filter((g) => g >= line.size * LEADING_RANGE[0] && g <= line.size * LEADING_RANGE[1]);
  return gaps.length ? Math.min(...gaps) : line.size * DEFAULT_LEADING;
}

/** Free space under the paragraph before the next text (or the page edge). */
function spaceBelow(lines, para, pageBounds) {
  const last = para.at(-1);
  const below = lines.filter((l) => !para.includes(l) && l.bbox[1] > last.bbox[1] && overlaps(l, last));
  const nextTop = Math.min(pageBounds[3], ...below.map((l) => l.bbox[1]));
  return nextTop - last.bbox[3];
}

const FOOTER_BAND = 0.12; // a running footer sits in the bottom 12% of the page...
const FOOTER_GAP = 2;     // ...with at least 2 of its line heights of space above it

/** The lines and pictures of the two pages before and after page `index`. */
export function neighbours(pdf, index) {
  const pages = [index - 2, index - 1, index + 1, index + 2].filter((i) => i >= 0 && i < pdf.countPages())
    .map((i) => readPage(pdf.loadPage(i)));
  return { lines: pages.flatMap((p) => p.lines), images: pages.flatMap((p) => p.images) };
}

const NEAR = 2; // pt
const unnumbered = (line) => line.text.replace(/\d+/g, "#").trim();

/** Whether a line repeats at the same height on a neighbouring page, but for its numbers, as headers and footers do. */
export function isRunning(line, nearby) {
  const text = unnumbered(line);
  return /^#$|\p{L}{3}/u.test(text) && nearby.lines.some((o) => Math.abs(o.baseline - line.baseline) < NEAR && unnumbered(o) === text);
}

/** Top of the page's running footer (page number, "Prepared by …"), or null when it has none. */
export function footerTop(lines, [, py0, , py1], nearby) {
  const bandTop = py1 - (py1 - py0) * FOOTER_BAND;
  if (nearby) { // the lowest lines, if the pages around have them too
    const upwards = lines.filter((l) => l.text.trim() && l.bbox[1] > bandTop).sort((a, b) => b.baseline - a.baseline);
    const count = upwards.findIndex((l) => !isRunning(l, nearby));
    const running = count === -1 ? upwards : upwards.slice(0, count);
    if (running.length) { // with what's beside them
      const highest = Math.min(...running.map((l) => l.bbox[1]));
      return Math.min(...lines.filter((l) => (l.bbox[1] + l.bbox[3]) / 2 >= highest).map((l) => l.bbox[1]));
    }
  }
  const [lowest, ...rest] = [...lines].sort((a, b) => b.bbox[3] - a.bbox[3]);
  if (!lowest) return null;
  let top = lowest.bbox[1];
  let height = lowest.bbox[3] - lowest.bbox[1];
  for (const l of rest) {
    if (top < bandTop) return null; // the bottom cluster reaches up into the body: no footer
    if (top - l.bbox[3] >= height * FOOTER_GAP) return top;
    top = Math.min(top, l.bbox[1]);
    height = Math.max(height, l.bbox[3] - l.bbox[1]);
  }
  return null; // the whole page is one cluster
}

const CLEAR = 0.5; // pt; a letter a cut only touches would be lost
const TIGHT = 0.3; // tightly set lines overlap by at most this many font sizes

/**
 * The block that has to move down when the paragraph grows: from the paragraph's bottom to the
 * running footer (or the page's bottom), as wide as the gap to any column beside it. Null when
 * nothing is below. `bottom` is the lowest text or image in it; `limit` is how low it may go.
 */
function blockBelow(lines, images, drawings, para, bounds, footer, withDecorations = true) {
  const [px0, py0, px1, py1] = bounds;
  const top = para.at(-1).bbox[3];
  const floor = footer !== null && footer > top ? footer : py1;
  const colLeft = Math.min(...para.map((l) => l.bbox[0]));
  const colRight = Math.max(...para.map((l) => l.bbox[2]));
  // (tightly set lines overlap a little, so a line is below when most of it is)
  const under = lines.filter((l) => !para.includes(l) && (l.bbox[1] + l.bbox[3]) / 2 >= top && l.bbox[1] < floor);
  const leftOf = under.filter((l) => l.bbox[2] <= colLeft).map((l) => l.bbox[2]);
  const rightOf = under.filter((l) => l.bbox[0] >= colRight).map((l) => l.bbox[0]);
  let x0 = leftOf.length ? (Math.max(...leftOf) + colLeft) / 2 : px0;
  let x1 = rightOf.length ? (Math.min(...rightOf) + colRight) / 2 : px1;
  // Widen until no line in the block crosses a side (a wide line or a table row would be cut in two); true when it did.
  const widen = (inBlock) => {
    const [was0, was1] = [x0, x1];
    for (let widened = true; widened;) {
      widened = false;
      for (const { bbox: [a, , c] } of inBlock) {
        if (a < x0 && c > x0 && x0 > px0) { x0 = Math.max(px0, a - 1); widened = true; }
        if (a < x1 && c > x1 && x1 < px1) { x1 = Math.min(px1, c + 1); widened = true; }
      }
    }
    // with no text beyond a side the block goes on to the page's edge, so what's drawn behind its text isn't cut
    if (x0 !== was0 && !inBlock.some((l) => l.bbox[2] <= x0)) x0 = px0;
    if (x1 !== was1 && !inBlock.some((l) => l.bbox[0] >= x1)) x1 = px1;
    return x0 !== was0 || x1 !== was1;
  };
  widen(under);
  // a box or bar around the paragraph grows with it, if the block holds it whole across
  const found = withDecorations ? decorationsAround(drawings, para, bounds) : null;
  const deco = found && found.rect[0] >= x0 - 1 && found.rect[2] <= x1 + 1 && found.rect[3] <= floor ? found : null;
  // shortcut: other vector drawings aren't measured for the off-page check (they are for splitting it)
  // (the box around the paragraph starts above it; everything else counts only if it starts below)
  const contentNow = () => [...under.map((l) => l.bbox), ...images.filter((r) => r[1] >= top), ...(deco ? [deco.rect] : [])]
    .filter((r) => r[1] < floor && r[0] < x1 && r[2] > x0);
  let content = contentNow();
  if (!content.length) return null;
  // cut mid-gap, not along the text's edge: decorations reaching just past the paragraph (an accent
  // bar, an underline) stay whole above the cut instead of a sliver of them moving down; a box
  // around it is cut inside, so its bottom moves with what's below
  // ...but above any line beside the paragraph that reaches across it, so that line moves whole
  // (repeat: raising the cut can make it cross another line)
  const nextTop = Math.min(...content.map((b) => (b === deco?.rect ? Infinity : b[1])));
  let cut = Math.min((top + nextTop) / 2, deco ? (top + deco.innerBottom) / 2 : Infinity);
  let clear = 0; // how much of the block's top is empty for sure
  for (let raised = true; raised;) {
    raised = false;
    for (const l of lines) {
      const [a, b, c, d] = l.bbox;
      if (!para.includes(l) && b < cut && d > cut && a < x1 && c > x0) {
        cut = b - CLEAR;
        clear = CLEAR;
        raised = true;
      }
    }
    // (lines beside the paragraph that move now too)
    if (raised && widen(lines.filter((l) => !para.includes(l) && l.bbox[1] >= cut && l.bbox[1] < floor))) content = contentNow();
  }
  // the slice that gets stretched must be plain: everything crossing it runs straight through (a
  // box's sides, a bar, a fill), not a divider or an arrowhead that starts or ends there
  const [sx0, , sx1] = deco?.rect ?? [];
  const plain = deco && drawings.every(([a, b, c, d]) => !(a < sx1 && c > sx0 && b < cut && d > cut - STRETCH)
    || (b < cut - STRETCH - SLICE_MARGIN && d > cut + SLICE_MARGIN));
  // not plain: the decoration isn't used, so neither is the cut it moved (the block is as without it)
  if (deco && !plain) return blockBelow(lines, images, drawings, para, bounds, footer, false);
  // how high the block may rise when the paragraph shrinks: not into anything above the cut
  // that isn't the paragraph (a figure or a column beside it)
  const above = [...lines.filter((l) => !para.includes(l)).map((l) => l.bbox), ...images]
    .filter(([a, b, c]) => b < cut && a < x1 && c > x0);
  const lowest = Math.max(...content.map((b) => b[3]));
  return {
    rect: [x0, cut, x1, floor],
    bottom: lowest,
    limit: floor === py1 ? lowestText(lowest, contentTop(lines, images, bounds), bounds) : floor - para.at(-1).size, // keep a line's space above the footer
    ceiling: Math.max(py0, ...above.map((b) => b[3])) - Math.min(TIGHT * para.at(-1).size, Math.max(0, top - nextTop)) - clear, // (tightly set lines may overlap as they did)
    deco: deco?.rect ?? null, // page space; its part above the cut is redrawn, a slice of it stretched
    items: blockItems(under.filter(({ bbox: [a, b, c] }) => b >= cut && a < x1 && c > x0),
      [...content, ...drawings.filter(([a, b, c, d]) => d <= floor && a < x1 && c > x0)].filter(([, b]) => b >= cut)),
  };
}

const HEADING_SIZE = 1.1;

/**
 * What's in a block, [top, bottom, isHeading] each, so it can be split between two pages at a gap. A heading (a line
 * larger or bolder than the one after it) stays with what follows it.
 */
export function blockItems(lines, boxes) {
  const shown = lines.filter((l) => l.text.trim()).sort((a, b) => a.baseline - b.baseline);
  const isHeading = (l, next) => Boolean(next) && !/[.,;]\s*$/.test(l.text)
    && (l.size > next.size * HEADING_SIZE || (l.font.bold && !next.font.bold));
  return [...lines.filter((l) => !shown.includes(l)).map((l) => [l.bbox[1], l.bbox[3], false]),
    ...shown.map((l, i) => [l.bbox[1], l.bbox[3], isHeading(l, shown.slice(i + 1).find((n) => n.bbox[1] >= l.baseline))]),
    ...boxes.map((b) => [b[1], b[3], false])];
}

const MAX_MARGIN = 72;

/** How low text may go on a page without a footer: its own lowest text, or as far from the edge as its first line. */
export const lowestText = (lowest, firstTop, [, py0, , py1]) => Math.max(lowest, py1 - Math.min(MAX_MARGIN, Math.max(0, firstTop - py0)));

/** Where the page's content starts: the top of its highest text or picture (page space). */
export function contentTop(lines, images, [, py0]) {
  const tops = [...lines.map((l) => l.bbox[1]), ...images.map((b) => b[1]).filter((t) => t > py0 + 5)]; // not artwork at the edge
  return tops.length ? Math.min(...tops) : py0;
}

// ---------- public: find ----------

/** Everything read from a page that finding its paragraphs needs. */
export function readAll(page) {
  let fonts = [];
  try { fonts = [...new Set(pageFonts(page).map((f) => f.name))]; } catch { /* malformed resources: standard fonts */ }
  const { lines: plain, images } = readPage(page);
  const { drawings, rules } = readDrawings(page);
  const lines = markLetters(plain, rules);
  const fields = page.getWidgets().map((w) => w.getBounds()); // they move and take room like pictures do
  return { lines, images: [...images, ...fields], pictures: images.length, bounds: page.getBounds(), drawings, toUser: Matrix.invert(page.getTransform()), fonts };
}

const inside = ([x0, y0, x1, y1], [x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1;

/**
 * The paragraph of text under `point` ([x, y] in PDF user space) on page `pageIndex` (0-based).
 * Coordinates named *Page are MuPDF page space; `rect` is PDF user space for drawing the editor.
 * @returns {null | object}
 */
export function findParagraph(bytes, pageIndex, point) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(pageIndex);
    const p = apply(page.getTransform(), point);
    const read = readAll(page);
    const clicked = read.lines.find((l) => inside(l.bbox, p));
    if (!clicked) return null;
    if (clicked.wmode !== 0) throw new Error("Vertical text can't be edited yet.");
    return describeParagraph({ ...read, page, nearby: neighbours(pdf, pageIndex) }, pageIndex, clicked, p);
  } finally {
    pdf.destroy();
  }
}

/**
 * `para` as it is in `bytes`, where only what's below it was edited since it was read: its own lines are found again,
 * whatever they'd now be grouped with, for what's below them.
 */
export function readAgain(bytes, para) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(para.pageIndex);
    const read = { ...readAll(page), page, nearby: neighbours(pdf, para.pageIndex) };
    const own = para.starts.map(([x, y]) => read.lines.find((l) => near(l.left, x) && near(l.baseline, y)));
    if (!own.every(Boolean)) throw new Error("The text there changed meanwhile. Undo, then try again.");
    const now = describeParagraph(read, para.pageIndex, own[0], own[0].chars[0].origin, own);
    const { below, spaceBelow: space, limit, contentTop: top, alone, above } = now.layout;
    // a font without a name goes by its number in the file, which changes when that's saved
    // shortcut: not for words from another paragraph, whose nameless symbols are then refused
    const [from] = para.ownStyles ?? [0];
    const styles = para.styles.map((s, i) => (now.styles[i - from] ? { ...s, font: now.styles[i - from].font } : s));
    return { ...para, styles, links: now.links, layout: { ...para.layout, below, spaceBelow: space, limit, contentTop: top, alone, above } };
  } finally {
    pdf.destroy();
  }
}

/** Every paragraph of page `pageIndex` that runs straight across, top to bottom, as findParagraph gives them. */
export function paragraphsOn(bytes, pageIndex) {
  const pdf = openPdf(bytes);
  try {
    if (pageIndex >= pdf.countPages()) return [];
    const page = pdf.loadPage(pageIndex);
    const read = { ...readAll(page), page, nearby: neighbours(pdf, pageIndex) };
    const seen = new Set();
    const out = [];
    for (const line of read.lines) {
      if (seen.has(line) || !line.horizontal || !line.text.trim()) continue;
      const own = collectParagraph(read.lines, line, read.bounds, read.drawings);
      if (own.some((l) => seen.has(l))) { seen.add(line); continue; }
      for (const l of own) seen.add(l);
      const { quad: q } = line.chars.find((ch) => ch.c.trim());
      out.push(describeParagraph(read, pageIndex, line, [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4], own));
    }
    return out;
  } finally {
    pdf.destroy();
  }
}

/**
 * Boxes that remove a line's letters. A letter goes when a box touches it at all, so each is a thin strip through
 * the middle of letters of one height: neighbouring lines stay, even where they overlap this one. A strip reaches to
 * the next one: what's drawn between a line's letters is part of them (see hidesShape).
 */
function removalRects({ chars, dir }) {
  const across = Math.abs(dir[1]) > Math.abs(dir[0]) ? 0 : 1; // the line runs down the page: its neighbours are left and right
  const rects = [];
  for (const ch of chars) {
    const { quad: q } = ch;
    const box = [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])];
    if (hidesShape(ch)) box[3 - across] += ch.size * SHAPE_REACH;
    const last = rects.at(-1);
    if (last && dir[1 - across] > 0) last[3 - across] = Math.max(last[3 - across], box[1 - across]);
    if (last && Math.abs(last[across] - box[across]) < 0.1 && Math.abs(last[across + 2] - box[across + 2]) < 0.1) {
      last[1 - across] = Math.min(last[1 - across], box[1 - across]);
      last[3 - across] = Math.max(last[3 - across], box[3 - across]);
    } else {
      rects.push(box);
    }
  }
  return rects.map((r) => {
    const inset = (r[across + 2] - r[across]) * REMOVE_INSET;
    return across ? [r[0], r[1] + inset, r[2], r[3] - inset] : [r[0] + inset, r[1], r[2] - inset, r[3]];
  });
}

const MAX_GAP = 3; // two paragraphs further apart than this many line spacings don't follow each other

/** How far `para`'s last baseline is from the next paragraph's first in the same column and size (or as with the one before), else its line spacing. */
function gapAfter(lines, para, leading) {
  const [first, last] = [para[0], para.at(-1)];
  const gaps = [[last, neighbour(lines, last, 1)], [first, neighbour(lines, first, -1)]]
    .filter(([own, l]) => l && Math.abs(l.size - own.size) <= own.size * SAME_SIZE)
    .map(([own, l]) => Math.abs(l.baseline - own.baseline)).filter((gap) => gap >= leading * 0.9 && gap <= leading * MAX_GAP);
  return gaps.length ? Math.min(...gaps) : leading;
}

/** Where a list item's text starts after its marker, or null when the paragraph isn't one. */
function textAfterMarker(first) {
  const marker = first.horizontal ? markerOf(first.text) : null;
  return marker ? first.chars[[...first.text].findIndex((c, i, all) => all.slice(0, i).join("").length >= marker.length)]?.origin[0] ?? null : null;
}

/** The paragraph the line `clicked` belongs to, with everything replaceParagraph needs; `p` is the click (page space). */
function describeParagraph({ lines, images, bounds, drawings, toUser, fonts, nearby, page }, pageIndex, clicked, p, para = collectParagraph(lines, clicked, bounds, drawings)) {
  const { text, starts, original, runs, styles } = joinLines(para);
  const [dx, dy] = clicked.dir;
  const along = ([x, y]) => x * dx + y * dy;
  const caretInLine = clicked.chars.filter((ch) => {
    const q = ch.quad;
    return along([(q[0] + q[2]) / 2, (q[1] + q[3]) / 2]) < along(p);
  }).length;
  const lineIndex = para.indexOf(clicked);
  const caret = Math.min(text.length, Math.max(0, starts[lineIndex] + caretInLine));

  const first = para[0];
  const leading = para.length > 1
    ? (para.at(-1).baseline - first.baseline) / (para.length - 1) : nearbyLeading(lines, first);
  const { align, column } = alignmentOf(lines, drawings, para, bounds);
  const right = column?.[1] ?? (first.horizontal ? writingRight(lines, images, drawings, para, columnRight(lines, para, bounds), leading, bounds) : Infinity);
  const itemLeft = textAfterMarker(first);
  const bodyLeft = para[1]?.left ?? itemLeft ?? first.left; // (a one-line item hangs like others do)
  const editLeft = Math.min(first.left, bodyLeft, column?.[0] ?? Infinity);
  const top = Math.min(...para.map((l) => l.bbox[1]));
  const bottom = Math.max(...para.map((l) => l.bbox[3]));
  const editRight = Number.isFinite(right) ? right : Math.max(...para.map((l) => l.bbox[2]));
  const [ux, uy] = [toUser[0] * dx + toUser[2] * dy, toUser[1] * dx + toUser[3] * dy];
  const footer = footerTop(lines, bounds, nearby);
  const below = first.horizontal ? blockBelow(lines, images, drawings, para, bounds, footer) : null;
  const limit = below?.limit ?? (footer !== null && footer > bottom ? footer - first.size : lowestText(bottom, contentTop(lines, images, bounds), bounds));

  const marks = [...new Set(para.flatMap((l) => l.chars.flatMap((ch) => [...(ch.underline?.parts ?? []), ...(ch.strike?.parts ?? [])])))];
  const place = { text, original, size: first.size, toUser, layout: { dir: clicked.dir } };

  return {
    pageIndex,
    text,
    caret,
    point: apply(toUser, p), // finds it again
    starts: para.map((l) => [l.left, l.baseline]), // each line's, page space
    fonts, // the raw names of the page's fonts
    lineCount: para.length,
    rect: Rect.transform([editLeft, top, editRight, bottom], toUser),
    removeRects: para.flatMap(removalRects),
    removeMarks: marks, // the lines that underline it or strike it through; they're drawn again
    links: linksOver(page, place), // [{annot, range, url}]
    layout: {
      firstPage: first.horizontal ? [first.left, first.baseline] : first.chars[0].origin, // first baseline start, page space
      firstLeft: first.left, bodyLeft, right, leading, dir: clicked.dir,
      baselines: first.horizontal ? para.map((l) => l.baseline - first.baseline) : [0], // each line's, below the first
      itemLeft, // where the text after a list marker starts
      gap: gapAfter(lines, para, leading), // from its last line to a next paragraph like it
      above: neighbour(lines, first, -1)?.bbox[3] ?? null, // the bottom of what's above it
      align, columnLeft: column?.[0], // "left", "center", "right" or "justify"; where a centred or right column starts
      spaceBelow: below ? spaceBelow(lines, para, bounds) : Math.min(spaceBelow(lines, para, bounds), limit - bottom),
      below,
      // for flowing onto a new page: how low text may go, where a page's content starts, and how
      // far the first baseline sits below the paragraph's top
      limit,
      contentTop: contentTop(lines, images, bounds),
      // nothing beside it on the page, so what doesn't fit can run on into the next page
      alone: below ? below.rect[0] <= bounds[0] && below.rect[2] >= bounds[2]
        : !lines.some((l) => l.text.trim() && !para.includes(l) && l.bbox[1] < bottom && l.bbox[3] > top && (l.bbox[2] < editLeft || l.bbox[0] > first.right)),
      ascent: first.chars[0].origin[1] - first.bbox[1],
    },
    toUser,
    angle: (Math.atan2(uy, ux) * 180) / Math.PI,
    size: first.size,
    color: first.color,
    font: first.font,
    runs, // [{text, style}] covering `text`; style indexes `styles`
    original, // where the text's lines and letters are now (see joinLines), so unchanged lines can stay exactly so
    styles: styles.map((s) => ({ ...s, spacing: spacingOf(s.key, lines, para, align) })), // [{font, size, color, rise, spacing}]
  };
}

const NEW_TEXT = { size: 12, color: [0], font: { ...describeFont("Helvetica"), rawName: null } };
const NEW_TEXT_MARGIN = 36;    // pt; new text wraps this far from the page's edge...
const NEW_TEXT_MIN_WIDTH = 6;  // ...but gets at least this many font sizes of room
const ASCENT = 0.8;            // a letter reaches about this many font sizes above its baseline
const DEPTH = 0.25;            // ...and this many below

/**
 * An empty paragraph to type new text into, starting at `point` (PDF user space) and looking like the text
 * nearest to it. Same shape as findParagraph's result. `isPicture`: the page shows pictures but no text (a scan).
 */
export function newParagraph(bytes, pageIndex, point) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(pageIndex);
    const [x, y] = apply(page.getTransform(), point);
    const { lines, images, pictures, bounds, toUser, fonts } = readAll(page);
    const shown = lines.filter((l) => l.horizontal && l.text.trim());
    const away = ({ bbox: [x0, y0, x1, y1] }) => Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(y0 - y, 0, y - y1));
    const model = shown.length ? shown.reduce((a, b) => (away(b) < away(a) ? b : a)) : null;
    const isIcon = model?.font.name.startsWith("Type3 (");
    const { size, color, font } = model && !isIcon ? model : { ...NEW_TEXT, ...(model && { size: model.size, color: model.color }) };
    const baseline = y + size * (ASCENT - DEPTH) / 2; // the click is the middle of the line
    const [top, bottom] = [baseline - size * ASCENT, baseline + size * DEPTH];
    const beside = shown.filter((l) => l.left > x && l.bbox[1] < bottom && l.bbox[3] > top).map((l) => l.left - size / 2);
    const right = Math.min(bounds[2], Math.max(x + size * NEW_TEXT_MIN_WIDTH, Math.min(bounds[2] - NEW_TEXT_MARGIN, ...beside)));
    const nextTop = Math.min(bounds[3], ...shown.filter((l) => l.bbox[1] > y && l.bbox[0] < right && l.bbox[2] > x).map((l) => l.bbox[1]));
    const [ux, uy] = [toUser[0], toUser[1]];
    return {
      pageIndex, text: "", caret: 0, fonts, isNew: true, isPicture: !shown.length && pictures > 0,
      lineCount: 1,
      rect: Rect.transform([x, top, right, bottom], toUser),
      point, starts: [], removeRects: [], removeMarks: [], links: [],
      layout: {
        itemLeft: null, gap: size * DEFAULT_LEADING, above: null,
        firstPage: [x, baseline], firstLeft: x, bodyLeft: x, right, dir: [1, 0], baselines: [0],
        leading: model ? nearbyLeading(lines, model) : size * DEFAULT_LEADING,
        align: "left", columnLeft: undefined, spaceBelow: nextTop - bottom, below: null,
        limit: bounds[3], contentTop: contentTop(lines, images, bounds), ascent: size * ASCENT,
      },
      toUser, angle: (Math.atan2(uy, ux) * 180) / Math.PI,
      size, color, font,
      runs: [], original: { lines: [], advances: [], joined: [], boxes: [] },
      styles: [{ font, size, color, rise: 0, spacing: { pairs: new Map(), track: 0, space: null } }],
    };
  } finally {
    pdf.destroy();
  }
}

/**
 * Every paragraph of the document that can be edited, page by page, top to bottom:
 * [{pageIndex, text, runs, point}]. `point` (PDF user space) finds it again with findParagraph.
 * A long document takes seconds, so it pauses now and then to keep the app responsive.
 */
export async function allParagraphs(bytes) {
  const pdf = openPdf(bytes);
  try {
    const out = [];
    let since = performance.now();
    for (let pageIndex = 0; pageIndex < pdf.countPages(); pageIndex++) {
      if (performance.now() - since > MAX_BUSY_MS) {
        await new Promise((resolve) => setTimeout(resolve));
        since = performance.now();
      }
      const page = pdf.loadPage(pageIndex);
      // only what the page itself draws: words in notes and form fields aren't page text
      const { lines } = readPage(page, page.toDisplayList(false).toStructuredText("preserve-whitespace"));
      const [bounds, { drawings }, toUser] = [page.getBounds(), readDrawings(page), Matrix.invert(page.getTransform())];
      const seen = new Set();
      for (const line of lines) {
        if (seen.has(line) || line.wmode !== 0 || !line.text.trim()) continue;
        const para = collectParagraph(lines, line, bounds, drawings);
        // grouping from another line can reach lines already listed; those words must not be found twice
        const own = para.some((l) => seen.has(l)) ? [line] : para;
        for (const l of own) seen.add(l);
        const { quad: q } = line.chars.find((ch) => ch.c.trim());
        const { text, runs } = joinLines(own);
        out.push({ pageIndex, text, runs, point: apply(toUser, [(q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4]) });
      }
    }
    return out;
  } finally {
    pdf.destroy();
  }
}

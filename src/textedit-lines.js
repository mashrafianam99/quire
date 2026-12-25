// Reading what's on a page with MuPDF: its lines of text, letter by letter, its pictures, and the bounds of its drawings.
import * as mupdf from "mupdf";
import { PDFDocument, ParseSpeeds } from "pdf-lib";
import { BANGLA_LETTER, describeFont } from "./fontnames.js";
import { LONE_MARKER } from "./lists.js";
import { bytesOf, freeing, listen, once, openDocument } from "./mupdf-memory.js";
import { markKey } from "./textedit-marks.js";

const { Matrix, Rect } = mupdf;
export const HANG_MAX = 4;       // a list item's text may start up to 4 font sizes right of its marker
const JOIN_GAP = 1.2;            // pieces on one baseline closer than this (font sizes) are one line; wider gaps are table cells...
const COLUMN_GAP = 0.9;          // ...or already this wide, where the lines near it start as well: columns that nearly touch
const COLUMN_WIDTH = 10;         // font sizes at least; what's narrower is a mark or a label before its text
const NEAR_LINES = 4;            // font sizes up or down
export const SPACE_GAP = 0.25;   // a gap wider than this (in font sizes) between pieces is a space

export const apply = ([a, b, c, d, e, f], [x, y]) => [x * a + y * c + e, x * b + y * d + f];
// a vowel sign twice in a row isn't Bangla: some PDFs list the one drawn for both halves of a joined letter
const isRepeatedSign = (c, last) => c === last && /[\u09be-\u09cc]/.test(c);
/** How high (font sizes) a letter can really be: more than this is what a maths font says its letters are. */
export const TALLEST = 2.5;
const LETTER_BOX = [0.9, 0.25];  // font sizes above and below the baseline: the box such a letter gets
const INVISIBLE_LETTER = /[\u200b\ufeff]/; // zero-width spaces (Google Docs writes them): nothing to keep, and no font has them

export function openPdf(bytes) {
  const pdf = openDocument(bytes);
  if (!pdf.isPDF()) { pdf.destroy(); throw new Error("Only PDF files can be edited."); }
  if (pdf.needsPassword()) { pdf.destroy(); throw new Error("Quire can't edit password-protected PDFs yet."); }
  return pdf;
}

/**
 * The changed document `pdf`, without what isn't used any more. Not "garbage=compact": that renumbers the references in a dictionary
 * once for each place it's used in, and a page's new resources share theirs with the old ones other pages still use. The soft mask of
 * a shadow then points to something else.
 */
export const saved = (pdf) => bytesOf(pdf.saveToBuffer("garbage,compress,compress-images"));

/** The document for pdf-lib to write into, and its bytes again. All at once: by itself pdf-lib waits for a timer after every 50 objects or so. */
export const loadDoc = (bytes, options) => PDFDocument.load(bytes, { ...options, parseSpeed: ParseSpeeds.Fastest });
export const saveDoc = (doc) => doc.save({ objectsPerTick: Infinity });

// ---------- reading lines ----------

/** How high the box of a letter is. */
export const heightOf = ([x0, y0, , , x1, y1]) => Math.hypot(x0 - x1, y0 - y1);
/** The box around letters. */
export const boxAround = (chars) => [0, 1, 2, 3].map((i) => (i < 2 ? Math.min : Math.max)(...chars.flatMap(({ quad: q }) => [q[i % 2], q[2 + i % 2], q[4 + i % 2], q[6 + i % 2]])));

/** `quad`, a letter's box, made as high as letters are when it's too high to be true. */
function asHighAsLetters(quad, [x, y], size) {
  const height = heightOf(quad);
  if (height <= size * TALLEST) return quad;
  const [x0, y0, , , left, bottom, right, end] = quad;
  const [ux, uy] = [(x0 - left) / height, (y0 - bottom) / height]; // up from the baseline
  const baseline = (x - left) * ux + (y - bottom) * uy;
  const at = (px, py, up) => [px + ux * (baseline + up * size), py + uy * (baseline + up * size)];
  const [above, below] = LETTER_BOX;
  return [...at(left, bottom, above), ...at(right, end, above), ...at(left, bottom, -below), ...at(right, end, -below)];
}

const OFF = 0.01; // pt; how differently a letter's place may be read
const keyOf = ([x, y]) => `${Math.round(x * 10)} ${Math.round(y * 10)}`;
/** The keys of a place, among them that of any place at most OFF away. */
const keysOf = ([x, y]) => new Set([-OFF, OFF].flatMap((dx) => [-OFF, OFF].map((dy) => keyOf([x + dx, y + dy]))));

/** Whether `text` is one letter of a font that draws its letters itself (Type 3). */
function isDrawnLetter(text) {
  const fonts = [];
  text.walk(freeing({ showGlyph(font) { fonts.push(font.getName()); } }));
  return fonts.length === 1 && fonts[0].startsWith("Type3 (");
}

/**
 * Tells `onText(text, ctm, isHidden)` about all the text a page draws. `isHidden`: its letters aren't drawn themselves. They're invisible or
 * see-through, as text recognition lays words over a scan, or only cut a shape out of a gradient, as browsers write a heading that shows as one.
 * `onDrawn({box, isPicture})` is told what else shows: pictures, what's filled, and gradients (as if they were all over the page).
 * shortcut: words under a picture count as seen, since many show through it; tell the others apart when a scan with its words under it turns up
 */
function listenToText(page, onText, onDrawn) {
  const bounds = page.getBounds();
  let masks = 0; // how many it's in
  let hasShape = false; // whether anything smaller than the page was drawn since the last text
  const text = (t, ctm, isHidden) => { onText(t, ctm, isHidden || masks > 0); hasShape = false; };
  const drawn = (box, isPicture = false) => {
    hasShape ||= !coversPage(box, bounds);
    if (!masks) onDrawn({ box, isPicture });
  };
  const picture = (image, ctm) => drawn(Rect.transform([0, 0, 1, 1], ctm), true);
  listen({
    fillText(t, ctm, cs, color, alpha) { text(t, ctm, alpha === 0); },
    strokeText(t, stroke, ctm, cs, color, alpha) { text(t, ctm, alpha === 0); },
    clipText(t, ctm) { text(t, ctm, false); },
    clipStrokeText(t, stroke, ctm) { text(t, ctm, false); },
    ignoreText(t, ctm) { text(t, ctm, !(hasShape && isDrawnLetter(t))); }, // (MuPDF draws some of those shape by shape, and then tells about the letter as invisible)
    beginMask() { masks++; },
    endMask() { masks--; },
    ...(onDrawn && {
      fillPath(path, evenOdd, ctm) { drawn(path.getBounds(null, ctm)); }, strokePath() { hasShape = true; },
      fillShade() { drawn(bounds); }, fillImage: picture, fillImageMask: picture,
    }),
  }, (device) => page.runPageContents(device, Matrix.identity));
}

/** What tells a page's hidden words (see listenToText): {places: key -> whether the letter there is hidden, drawn: what else shows, the last on top}. Null when it has none. */
function hiddenOn(page) {
  let isAny = false; // (a quick look, without what else is drawn: most pages have none)
  listenToText(page, (text, ctm, isHidden) => { isAny ||= isHidden; });
  if (!isAny) return null;
  const places = new Map();
  const drawn = [];
  listenToText(page, (text, ctm, isHidden) => text.walk(freeing({
    // (some draw the same words twice: those show)
    showGlyph(font, trm) { for (const key of keysOf(apply(ctm, [trm[4], trm[5]]))) places.set(key, isHidden && places.get(key) !== false); },
  })), (thing) => drawn.push(thing));
  return { places, drawn };
}

/** A line's pieces that show and those that are hidden, as {...line, isHidden}. A space, or a letter that isn't found, is like the one before it. */
function splitHidden(line, places) {
  const known = line.chars.map((ch) => (ch.c.trim() ? places.get(keyOf(ch.origin)) : undefined));
  let isHidden = known.find((is) => is !== undefined) ?? false;
  const pieces = [{ ...line, isHidden, chars: [] }];
  line.chars.forEach((ch, i) => {
    if ((known[i] ?? isHidden) !== isHidden) { isHidden = known[i]; pieces.push({ ...line, isHidden, chars: [] }); }
    pieces.at(-1).chars.push(ch);
  });
  return pieces.length > 1 ? pieces.map((l) => ({ ...l, bbox: boxAround(l.chars) })) : pieces;
}

/** The box of the picture that a hidden line's words are in, or null when something else shows there. */
function pictureAt({ bbox: [x0, y0, x1, y1] }, drawn) {
  const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
  const shown = drawn.findLast(({ box: [a, b, c, d] }) => x > a && x < c && y > b && y < d);
  return shown?.isPicture ? shown.box : null;
}

/**
 * Visual lines and image boxes of a page in MuPDF page space (top-left origin, y down). `hidden` are the lines whose letters aren't drawn (see
 * listenToText), which can't be edited: something else shows there, and `on` is its box if that's a picture. `tellApart` gets the letters the PDF
 * has no text for (\ufffd), if there are any, and may give them another `c`. `text`, the page's StructuredText, is freed.
 */
export function readPage(page, tellApart = () => {}, text = page.toStructuredText("preserve-whitespace,preserve-images")) {
  const raw = [];
  const images = [];
  let line = null;
  once(text, () => text.walk(freeing({
    onImageBlock(bbox) { images.push(bbox); },
    beginLine(bbox, wmode, dir) { line = { bbox, wmode, dir, chars: [] }; },
    onChar(c, origin, font, size, quad, color) {
      if (INVISIBLE_LETTER.test(c) || isRepeatedSign(c, line.chars.at(-1)?.c)) return;
      const box = asHighAsLetters(quad, origin, size);
      line.isCut ||= box !== quad;
      line.chars.push({ c, origin, size, quad: box, color,
        font: describeFont(font.getName(), font.isBold(), font.isItalic(), font.isMono()) });
    },
    endLine() {
      const { chars, isCut, ...read } = line;
      if (chars.length) raw.push({ ...read, chars, bbox: isCut ? boxAround(chars) : line.bbox });
      line = null;
    },
  })));
  // (Bangla is set in another font when it's edited, so its shapes can't be kept)
  const nameless = raw.filter((l) => !l.chars.some((ch) => BANGLA_LETTER.test(ch.c))).flatMap((l) => l.chars).filter((ch) => ch.c === "\ufffd");
  if (nameless.length) tellApart(nameless);
  const hiding = hiddenOn(page);
  if (!hiding) return { lines: mergeBaselines(raw.map(finishLine)), hidden: [], images };
  const pieces = raw.flatMap((l) => splitHidden(l, hiding.places));
  const [lines, hidden] = [false, true].map((is) => mergeBaselines(pieces.filter((l) => l.isHidden === is).map(finishLine)));
  return { lines, hidden: hidden.map((l) => ({ ...l, on: pictureAt(l, hiding.drawn) })), images };
}

/** Whether a page with these `lines`, hidden ones among them, is a scan with its words recognized: they're over a picture that covers it. */
export const isScan = (lines, bounds) => lines.some(({ on }) => on && coversPage(on, bounds));

/** Whether a drawing reaches from one side of the page to the other, as page backgrounds do. */
export const edgeToEdge = ([x0, , x1], [px0, , px1]) => x0 <= px0 + 1 && x1 >= px1 - 1;

const isWhite = (color) => (color.length === 4 ? color.every((v) => v < 0.01) : color.every((v) => v > 0.99));

export const areaOf = ([x0, y0, x1, y1]) => (x1 - x0) * (y1 - y0);
export const BACKDROP_SHARE = 0.5; // a drawing over more of the page than this is behind what's on it, not around it
const BACKGROUND_SHARE = 0.95;     // ...and one over this much of it is the page's background
/** Whether something is the page's background. */
export const coversPage = ([x0, y0, x1, y1], bounds) => {
  const [a, b, c, d] = bounds;
  return Math.max(0, Math.min(x1, c) - Math.max(x0, a)) * Math.max(0, Math.min(y1, d) - Math.max(y0, b)) > areaOf(bounds) * BACKGROUND_SHARE;
};

const RULE_HEIGHT = 5; // pt; a drawing no higher than this, and wider than it's high, may underline text

/** A device colour as grey, RGB or CMYK components, or null for the letters' own (spot colours and the like). */
const plainColor = (cs, color) => (cs.isGray() || cs.isRGB() || cs.isCMYK() ? [...color] : null);

/**
 * `drawings`: the page-space bounds of everything drawn (fills and strokes), cut to where it shows through its clips.
 * White from edge to edge, or over most of the page, is left out: it's the paper, which moved text brings a slice of. `rules`: the thin horizontal
 * ones, {rect, color}, which may be underlines.
 */
export function readDrawings(page) {
  const drawings = [];
  const rules = [];
  const bounds = page.getBounds();
  const isPaper = (r) => edgeToEdge(r, bounds) || areaOf(r) > areaOf(bounds) * BACKDROP_SHARE;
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
  listen({
    fillPath(path, evenOdd, ctm, cs, color, alpha) {
      const r = path.getBounds(null, ctm);
      if (alpha > 0.1 && !(isWhite(color) && isPaper(r))) add(r);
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
  }, (device) => page.run(device, Matrix.identity));
  return { drawings, rules };
}

const MIN_RISE = 0.05; // a letter this many font sizes off its line's baseline is raised or lowered (x², H₂O)

export const styleKey = (ch) => `${ch.font.rawName}|${ch.size.toFixed(1)}|${ch.color.join()}|${ch.rise ? ch.rise.toFixed(1) : ""}|${markKey(ch.underline)}|${markKey(ch.strike)}`;

/** The style most of a line's letters have (a line starting with a bold word is still body text). */
function dominantStyle(chars) {
  const counts = new Map();
  for (const ch of chars) if (ch.c.trim()) counts.set(styleKey(ch), (counts.get(styleKey(ch)) ?? 0) + 1);
  const best = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  return chars.find((ch) => styleKey(ch) === best) ?? chars[0];
}

const SIGN_BEFORE = /[\u09bf\u09c7\u09c8]/; // drawn left of its letter, typed after it
const CONSONANT = /[\u0995-\u09b9\u09ce\u09dc-\u09df\u09f0\u09f1]/;
export const SHAPE_REACH = 0.1; // font sizes; a letter goes when a box touches it at all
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
export const hidesShape = (ch) => BANGLA_LETTER.test(ch.c) && Math.abs(ch.quad[2] - ch.quad[0]) + Math.abs(ch.quad[3] - ch.quad[1]) < 0.01 * ch.size;

const finishLine = (read) => measured({ ...read, chars: inTypedOrder(read.chars) });

/** A line with where its text is and what it looks like, from its letters. */
export function measured(l) {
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

/** Whether a line shows anything: not only spaces, or characters without a width. */
export const isVisible = ({ text }) => /[^\s\u200b-\u200d\u2060\ufeff]/.test(text);

export const LEVEL = 0.3; // font sizes; baselines of texts on one line are at most this far apart

/** MuPDF may split one visual line into pieces (font changes, gaps); join close pieces. */
function mergeBaselines(lines) {
  const sorted = [...lines].sort((a, b) => a.baseline - b.baseline || a.left - b.left);
  const out = [];
  for (const l of sorted) {
    const prev = out.at(-1);
    const gap = prev ? l.bbox[0] - prev.bbox[2] : Infinity;
    const isMarked = prev && LONE_MARKER.test(prev.text);
    const isColumn = () => prev.right - prev.left > prev.size * COLUMN_WIDTH && l.left - prev.right > prev.size * COLUMN_GAP && lines.some((o) => o !== l && Math.abs(o.left - l.left) < 1
      && Math.abs(o.baseline - l.baseline) < l.size * NEAR_LINES);
    if (prev && prev.horizontal && l.horizontal && Math.abs(l.baseline - prev.baseline) < prev.size * LEVEL
      && gap > -prev.size && gap < prev.size * (isMarked ? HANG_MAX : JOIN_GAP) && !isColumn()) {
      const last = prev.chars.at(-1);
      const [, y0, x0, , , y1] = last.quad; // the gap becomes a space as wide as it is
      const isShape = hidesShape(last) && gap < prev.size; // the gap is filled by the rest of a joined letter
      const space = gap > prev.size * SPACE_GAP && !/\s$/.test(prev.text) && !isShape
        ? [{ ...last, c: " ", origin: [x0, last.origin[1]], quad: [x0, y0, x0 + gap, y0, x0, y1, x0 + gap, y1] }] : [];
      const chars = [...prev.chars, ...space, ...l.chars.map((ch) => ({ ...ch, rise: riseOf(ch, prev.baseline) }))];
      const { size, font, color } = dominantStyle(chars);
      out[out.length - 1] = {
        ...prev, chars, size, font, color,
        text: prev.text + (space.length ? " " : "") + l.text,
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

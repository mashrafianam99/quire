// Which letters a PDF's font draws where its list of letters has gaps: each shape is compared with the letters of the standard
// fonts, and the words they're in decide between those that look alike (l and I). A suggestion only: the user checks it.
import * as mupdf from "mupdf";
import { UNNAMED, UNNAMED_LETTER, describeFont } from "./fontnames.js";
import { once } from "./mupdf-memory.js";
import { canName, pageFonts, walkLetters } from "./textedit-fonts.js";
import { openPdf } from "./textedit-lines.js";

const LETTERS = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,:;!?'\"()[]{}/&%+=@#$*-–—“”‘’•ﬁﬂ"];
// (Courier's capitals are as low as other fonts' small letters, so it's only for fonts like it)
const MONOSPACED = ["Courier", "Courier-Bold"];
const OTHERS = ["Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic"];

const EM = 48;   // px a letter is drawn at to look at it
const GRID = 12; // rows and columns its ink is compared in
const SCALES = Array.from({ length: 17 }, (_, i) => 0.8 + i / 32); // a font may draw all its letters larger or smaller than others do
const WRONG = 0.45;    // a letter whose shape is this much nearer to another one has the wrong text...
const DOUBTFUL = 0.25; // ...or this much, in a font that has one of those
const FAR = 0.5;   // a shape this far from every letter isn't any of them
const REACH = 0.4; // letters this much further than the nearest are tried too: the words they're in may show that one of them is meant
const SENSE = 0.6; // how much further a letter may be when all words it's in exist with it, and none with the nearest

/** What a glyph of a MuPDF font looks like, in ems: how far it reaches above and below the line, its width, and where its ink is. Null without any. */
function shapeOf(font, glyph) {
  const [width, height, left, base] = [3 * EM, 2 * EM, EM / 2, 1.25 * EM];
  return once(new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, width, height], false), (pix) => {
    pix.clear(255);
    once(new mupdf.Text(), (text) => {
      text.showGlyph(font, [EM, 0, 0, -EM, left, base], glyph, 32);
      once(new mupdf.DrawDevice(mupdf.Matrix.identity, pix), (device) => {
        device.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, [0], 1);
        device.close();
      });
    });
    const [px, stride] = [pix.getPixels(), pix.getStride()];
    const inkAt = (x, y) => 255 - px[y * stride + x];
    let [x0, y0, x1, y1] = [width, height, 0, 0];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (inkAt(x, y) > 127) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
      }
    }
    if (!x1) return null;
    const [w, h] = [(x1 - x0) / GRID, (y1 - y0) / GRID];
    const parts = Array.from({ length: GRID * GRID }, (_, i) => {
      const [fromX, fromY] = [Math.floor(x0 + (i % GRID) * w), Math.floor(y0 + Math.floor(i / GRID) * h)];
      const [toX, toY] = [Math.max(fromX + 1, x0 + (i % GRID + 1) * w), Math.max(fromY + 1, y0 + (Math.floor(i / GRID) + 1) * h)];
      let [ink, count] = [0, 0];
      for (let y = fromY; y < toY; y++) for (let x = fromX; x < toX; x++) { ink += inkAt(x, y); count++; }
      return ink / count;
    });
    const all = parts.reduce((a, b) => a + b, 0) / parts.length; // against this, so a bold letter is like a light one
    return { top: (base - y0) / EM, bottom: (y1 - base) / EM, width: (x1 - x0) / EM, parts: parts.map((ink) => ink / all) };
  });
}

const known = new Map(); // "a true" (monospaced) -> what that letter looks like in each of the standard fonts
function shapesFor(letter, isMono) {
  const key = `${letter} ${isMono}`;
  if (!known.has(key)) {
    known.set(key, (isMono ? MONOSPACED : OTHERS).flatMap((name) => once(new mupdf.Font(name), (font) => {
      const glyph = font.encodeCharacter(letter.codePointAt(0));
      return (glyph > 0 && shapeOf(font, glyph)) || [];
    })));
  }
  return known.get(key);
}

const heightsApart = (a, b, scale) => Math.abs(a.top / scale - b.top) + Math.abs(a.bottom / scale - b.bottom);
function distance(a, b, scale) {
  let ink = 0;
  for (let i = 0; i < a.parts.length; i++) ink += Math.abs(a.parts[i] - b.parts[i]);
  return 0.45 * ink / a.parts.length + heightsApart(a, b, scale) + 0.5 * Math.abs(Math.log(a.width / scale / b.width));
}

/** For each of a font's shapes how far every letter is from it, nearest first: [[letter, distance]]. `given`, what the PDF says it is, is among them. */
function rank(shapes, isMono) {
  const all = LETTERS.flatMap((letter) => shapesFor(letter, isMono).map((shape) => ({ letter, shape })));
  const costOf = (scale) => shapes.reduce((sum, { shape }) => sum + all.reduce((nearest, other) => (
    heightsApart(shape, other.shape, scale) < nearest ? Math.min(nearest, distance(shape, other.shape, scale)) : nearest), FAR), 0);
  const [[scale]] = SCALES.map((s) => [s, costOf(s)]).sort((a, b) => a[1] - b[1]);
  return shapes.map(({ shape, given }) => {
    const letters = new Set(given ? [...LETTERS, given] : LETTERS);
    return [...letters].map((letter) => [letter.normalize("NFKC"), Math.min(...shapesFor(letter, isMono).map((other) => distance(shape, other, scale)))])
      .filter(([, d]) => d < Infinity).sort((a, b) => a[1] - b[1]);
  });
}

/** The glyphs page `pageIndex` draws in each of these fonts: raw name -> [{glyph, given, shape}], `given` being its text, null without any. */
function drawnIn(bytes, pageIndex, rawNames) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(pageIndex);
    const onPage = pageFonts(page);
    const fonts = new Map(rawNames.filter((rawName) => canName(onPage, rawName)).map((rawName) => [rawName, new Map()]));
    let last = null;
    walkLetters(page, (font, at, glyph, unicode) => {
      const glyphs = fonts.get(font.getName());
      if (glyph < 0) { if (last) last.isJoined = true; return; } // a ligature: its text is more than one letter
      if (glyphs && !glyphs.has(glyph)) {
        const given = unicode > 0 && unicode !== 0xfffd ? String.fromCodePoint(unicode) : null;
        glyphs.set(glyph, { glyph, given, shape: glyph && given !== " " ? shapeOf(font, glyph) : null }); // (0: the font has no such letter itself)
      }
      last = glyphs?.get(glyph) ?? null;
    });
    return new Map([...fonts].map(([rawName, glyphs]) => [rawName, [...glyphs.values()].filter((g) => g.shape && !g.isJoined)]));
  } finally {
    pdf.destroy();
  }
}

/**
 * The letters in `paras` (findParagraph's, of one page) that the PDF has no text for, and in the same fonts those with the wrong
 * one: [{rawName, glyph, given, is}] in the order they come. `given` is the wrong text, or null; `is`, what it looks like, is "" when
 * it isn't like any letter.
 * `isKnown` tells whether a word exists.
 */
export function suggestLetters(bytes, paras, isKnown = () => false) {
  const pieces = paras.flatMap(({ runs, styles }) => [...runs.flatMap((r) => [...r.text].map((c) => ({ c, rawName: styles[r.style].font.rawName }))), { c: " " }]);
  const rawNames = [...new Set(pieces.filter(({ c }) => UNNAMED_LETTER.test(c)).map(({ rawName }) => rawName))];
  if (!rawNames.length) return [];

  const asked = new Map(); // font and letter as it's read -> {rawName, glyph, given, is, letters}
  for (const [rawName, glyphs] of drawnIn(bytes, paras[0].pageIndex, rawNames)) {
    const ranked = rank(glyphs, describeFont(rawName).family === "mono");
    const off = glyphs.map(({ given }, i) => (given ? (ranked[i].find(([letter]) => letter === given.normalize("NFKC"))?.[1] ?? 0) - ranked[i][0][1] : Infinity));
    const limit = off.some((d) => d > WRONG && d < Infinity) ? DOUBTFUL : WRONG;
    glyphs.forEach(({ glyph, given }, i) => {
      if (off[i] > limit) asked.set(`${rawName} ${given ?? String.fromCodePoint(UNNAMED + glyph)}`, { rawName, glyph, given, is: ranked[i][0][0], letters: ranked[i] });
    });
  }

  const read = pieces.map((p) => ({ ...p, letter: asked.get(`${p.rawName} ${p.c}`) }));
  const words = [];
  for (const piece of read) {
    if (!piece.letter && /[\s–—/-]/.test(piece.c)) words.push([]);
    else (words.at(-1) ?? words[words.push([]) - 1]).push(piece);
  }
  /** Whether a word looks like one: 1 when it exists, or is a number or a sign like "&", 0 with digits or capitals inside it ("l1ttle", "MAlL"), else a half. */
  const sense = (word) => {
    const text = word.map(({ c, letter }) => letter?.is ?? c).join("");
    const bare = text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (/^\p{N}+([.,:]\p{N}+)*$/u.test(bare) || /^[&+=•*–—-]$/.test(text)) return 1;
    if (!/^(\p{Lu}?\p{Ll}+|\p{Lu}+)$/u.test(bare.replace(/['’]/g, ""))) return 0;
    return isKnown(bare) && (bare.length > 1 || /[aAI]/.test(bare)) ? 1 : 0.5;
  };
  const found = [...new Set(read.map(({ letter }) => letter).filter(Boolean))];
  // those that look like just one letter first; again, as the ones after them count too
  const byCertainty = found.toSorted((a, b) => (b.letters[1][1] - b.letters[0][1]) - (a.letters[1][1] - a.letters[0][1]));
  for (const letter of [...byCertainty, ...byCertainty]) {
    const own = words.filter((word) => word.some((piece) => piece.letter === letter));
    const tried = letter.letters.filter(([, d]) => d < letter.letters[0][1] + REACH).map(([is, d]) => {
      letter.is = is;
      const makes = own.reduce((sum, word) => sum + sense(word), 0) / own.length;
      return { is: d < FAR || makes === 1 ? is : "", cost: d - SENSE * makes };
    });
    letter.is = tried.reduce((best, t) => (t.cost < best.cost ? t : best)).is;
  }
  return found.filter(({ given, is }) => is !== given).map(({ rawName, glyph, given, is }) => ({ rawName, glyph, given, is }));
}

// The fonts edited text is written with. For each letter, the first of these that has it:
// 1. the PDF's own font, by the character codes it already uses: identical letters, nothing added to the
//    file, and it works for fonts nothing else can reuse (no letter map, Type 1, Type 3 icons);
// 2. the font file embedded in the PDF, for letters it holds that the PDF gives no code;
// 3. the closest standard font.
import * as mupdf from "mupdf";
import { PDFDict, PDFHexString, PDFName, StandardFonts } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { BANGLA_LETTER, UNNAMED, UNNAMED_LETTER } from "./fontnames.js";
import { bytesOf, freeing, inBuffer, listen, once } from "./mupdf-memory.js";
import { TALLEST, apply, heightOf, openPdf, saved } from "./textedit-lines.js";
import { codesInCMap, isWanted, toUnicode } from "./tounicode.js";

// ---------- the page's fonts ----------

const FZ_NAME_MAX = 31; // MuPDF cuts font names to this length

/**
 * Every font the page can draw with: [{name, ref}], `ref` being the PDF font object. Text that was moved
 * by an earlier edit sits in a form XObject with fonts of its own, so those are searched too.
 */
export function pageFonts(page) {
  const found = new Map(); // object number (or name, for a direct object) -> font
  const seen = new Set();
  const search = (resources) => {
    if (!resources.isDictionary()) return;
    const fonts = resources.get("Font");
    if (fonts.isDictionary()) {
      fonts.forEach((ref) => {
        if (!ref.isDictionary()) return;
        const base = ref.get("BaseFont");
        // a Type 3 font may have no name; MuPDF calls it by its object number
        const name = ref.get("Subtype").asName() === "Type3" ? `Type3 (${ref.asIndirect()} 0 R)` : base.isName() ? base.asName() : null;
        if (name) found.set(ref.isIndirect() ? ref.asIndirect() : name, { name, ref });
      });
    }
    const forms = resources.get("XObject");
    if (!forms.isDictionary()) return;
    forms.forEach((ref) => {
      if (ref.isIndirect() && seen.has(ref.asIndirect())) return;
      seen.add(ref.asIndirect());
      // never ref.resolve() here: MuPDF.js then saves a picture without its data
      if (ref.get("Subtype").asName() === "Form") search(ref.get("Resources"));
    });
  };
  search(page.getObject().getInheritable("Resources"));
  return [...found.values()];
}

const isNamed = (name, rawName) => name === rawName || (rawName.length >= FZ_NAME_MAX && name.startsWith(rawName));

const descriptorOf = (font) => (font.get("Subtype").asName() === "Type0" ? font.get("DescendantFonts").get(0) : font).get("FontDescriptor");

/**
 * MuPDF removes a letter when a box touches it at all, and how high it is comes from its font. A maths font (Word's Cambria
 * Math) says several lines, so such letters would go with the text above and below them. Without its file and measures a
 * font is as high as others, so those are taken out of the page's tall fonts; the function returned puts them back, before saving.
 */
export function hideTallFonts(page, fonts) {
  const tall = new Set();
  once(page.toStructuredText("preserve-whitespace"), (text) => text.walk(freeing({
    onChar(c, origin, font, size, quad) { if (heightOf(quad) > size * TALLEST) tall.add(font.getName()); },
  })));
  const taken = [];
  for (const { name, ref } of fonts) {
    // (without its file, a font's letters are as wide as the PDF says, if it does)
    if (![...tall].some((rawName) => isNamed(name, rawName)) || (ref.get("Subtype").asName() !== "Type0" && !ref.get("Widths").isArray())) continue;
    const descriptor = descriptorOf(ref);
    if (!descriptor.isDictionary()) continue;
    for (const key of ["FontFile", "FontFile2", "FontFile3", "Ascent", "Descent", "FontBBox"]) {
      const value = descriptor.get(key);
      if (value.isNull()) continue;
      taken.push(() => descriptor.put(key, value));
      descriptor.delete(key);
    }
  }
  if (taken.length) mupdf.emptyStore(); // it has the fonts as they were
  return () => taken.forEach((putBack) => putBack());
}

/** The embedded TrueType/OpenType file of a PDF font object, if it has one. */
function embeddedFontFile(font) {
  const desc = descriptorOf(font);
  if (!desc.isDictionary()) return null;
  const ttf = desc.get("FontFile2");
  const otf = desc.get("FontFile3");
  if (ttf.isStream()) return bytesOf(ttf.readStream());
  if (otf.isStream() && otf.get("Subtype").asName() === "OpenType") return bytesOf(otf.readStream());
  return null; // bare CFF and Type 1 can't be embedded again; their letters are reached by code
}

// ---------- letters the PDF has no text for ----------

const codeOf = (glyph) => glyph.toString(16).padStart(4, "0");

/** Whether the codes of a PDF font are the numbers of its glyphs. */
const hasGlyphCodes = (font) => font.get("Subtype").asName() === "Type0" && String(font.get("Encoding")) === "/Identity-H"
  && font.get("DescendantFonts", 0, "Subtype").asName() === "CIDFontType2" && !font.get("DescendantFonts", 0, "CIDToGIDMap").isStream();

/** Calls `each(font, place, glyph, code point)` for every letter `page` draws; the glyph is -1 for the rest of a ligature. */
export function walkLetters(page, each) {
  const see = (text, ctm) => text.walk(freeing({
    showGlyph(font, trm, glyph, unicode) { each(font, apply(ctm, [trm[4], trm[5]]), glyph, unicode); },
  }));
  const seeStroked = (text, stroke, ctm) => see(text, ctm);
  listen({ fillText: see, strokeText: seeStroked, clipText: see, clipStrokeText: seeStroked, ignoreText: see }, (device) => page.run(device, mupdf.Matrix.identity));
}

/** The page's font called `rawName`, if there's just one and its codes are its glyphs' numbers. */
function glyphCodedFont(fonts, rawName) {
  const own = fonts.filter(({ name }) => isNamed(name, rawName));
  return own.length === 1 && hasGlyphCodes(own[0].ref) ? own[0].ref : null;
}

/** Tells the letters of a page that are read as \ufffd apart: `c` of each of `letters` becomes its private-use character, if its font (one of the page's `fonts`) allows it. */
export function tellApart(page, fonts, letters) {
  const glyphs = [];
  walkLetters(page, (font, at, glyph) => { if (glyph >= 0) glyphs.push({ glyph, at, rawName: font.getName() }); });
  for (const ch of letters) {
    const { rawName } = ch.font;
    const found = glyphs.find(({ at, rawName: name }) => name === rawName && Math.hypot(at[0] - ch.origin[0], at[1] - ch.origin[1]) < 0.01);
    if (found && glyphCodedFont(fonts, rawName)) ch.c = String.fromCodePoint(UNNAMED + found.glyph);
  }
}

/** The list of letters of a page's font as [[code, text]], if its letters can be given names. */
const listOf = (font) => (font?.get("ToUnicode").isStream() ? codesInCMap(once(font.get("ToUnicode").readStream(), (b) => b.asString())) : null);

/** Whether letters of the page's font `rawName` can be given names (see nameLetters). shortcut: only in a font that has a list, else the letters named by other means would lose theirs. */
export const canName = (fonts, rawName) => Boolean(listOf(glyphCodedFont(fonts, rawName)));

/**
 * Letters the PDF has no text for, or the wrong one, get it: `names` is [{rawName, glyph, is}] for fonts on page `pageIndex`. The font's own
 * list is written anew, so they can be searched, copied and typed wherever the document uses it.
 */
export function nameLetters(bytes, pageIndex, names) {
  const pdf = openPdf(bytes);
  try {
    const fonts = pageFonts(pdf.loadPage(pageIndex));
    for (const [rawName, letters] of Map.groupBy(names, (n) => n.rawName)) {
      const font = glyphCodedFont(fonts, rawName);
      const list = listOf(font);
      if (!list) continue; // nothing on the page is in it any more
      const named = new Map([...list.map(([code, text]) => [code.toLowerCase(), text]), ...letters.map(({ glyph, is }) => [codeOf(glyph), is])]);
      font.put("ToUnicode", inBuffer(toUnicode([...named]), (b) => pdf.addStream(b, {})));
    }
    return saved(pdf);
  } finally {
    pdf.destroy();
  }
}

// ---------- which code draws which letter ----------

const PROBE_SIZE = 100;   // font size of the test page's letters
const PROBE_CELL = 400;   // each letter gets its own cell this big, so none touch
const PROBE_COLUMNS = 16;
const PROBE_SCALE = 0.1;  // drawn this small to see which codes leave ink

/**
 * What each code really draws, found by drawing it: a throwaway page in the same document shows one
 * code per cell; MuPDF reads the letters back with their widths, and codes that leave no ink (letters cut
 * out of a subset font) are dropped. Returns a Map: letter or ligature -> {code, width per point of size, scale}.
 * `unnamed`: which letter a code is that the PDF has no text for.
 */
function probe(pdf, ref, codes, unnamed = new Map()) {
  const rows = Math.ceil(codes.length / PROBE_COLUMNS);
  const at = (i) => [(i % PROBE_COLUMNS + 0.25) * PROBE_CELL, (Math.floor(i / PROBE_COLUMNS) + 0.5) * PROBE_CELL];
  const [width, height] = [PROBE_COLUMNS * PROBE_CELL, rows * PROBE_CELL];
  const contents = codes.map((code, i) => `BT /F ${PROBE_SIZE} Tf 1 0 0 1 ${at(i).join(" ")} Tm <${code}> Tj ET`).join("\n");
  const [fonts, resources] = [pdf.newDictionary(), pdf.newDictionary()];
  fonts.put("F", ref);
  resources.put("Font", fonts);
  pdf.insertPage(-1, inBuffer(contents, (b) => pdf.addPage([0, 0, width, height], 0, resources, b)));
  const last = pdf.countPages() - 1;
  try {
    const page = pdf.loadPage(last);
    const cells = new Map(); // cell -> what was read in it
    once(page.toStructuredText("preserve-whitespace"), (text) => text.walk(freeing({
      onChar(c, [x, y], font, size, q) {
        const i = Math.round(x / PROBE_CELL - 0.25) + Math.round((height - y) / PROBE_CELL - 0.5) * PROBE_COLUMNS;
        const advance = q[2] - q[0];
        // past the cell's start: the rest of a ligature (no width of its own), or a space MuPDF put between cells
        if (!codes[i] || (Math.abs(at(i)[0] - x) > 1 && advance > 0.01)) return;
        cells.set(i, [...(cells.get(i) ?? []), { c, size, advance }]);
      },
    })));
    const pix = page.toPixmap(mupdf.Matrix.scale(PROBE_SCALE, PROBE_SCALE), mupdf.ColorSpace.DeviceGray, false);
    const [px, stride, cell] = [pix.getPixels(), pix.getStride(), PROBE_CELL * PROBE_SCALE];
    const inked = (i) => {
      const left = (i % PROBE_COLUMNS) * cell;
      const top = (rows - 1 - Math.floor(i / PROBE_COLUMNS)) * cell;
      for (let y = top; y < top + cell; y++) for (let x = left; x < left + cell; x++) if (px[y * stride + x] < 250) return true;
      return false;
    };
    const letters = new Map();
    for (const [i, read] of cells) {
      const [{ size }] = read;
      const c = unnamed.get(codes[i]) ?? read.map((r) => r.c).join("");
      const advance = read.reduce((w, r) => w + r.advance, 0);
      if (c.includes("\ufffd") || advance <= 0 || letters.has(c) || (c.trim() && !inked(i))) continue;
      letters.set(c, { code: codes[i], width: advance / size, scale: PROBE_SIZE / size });
    }
    pix.destroy();
    return letters;
  } finally {
    pdf.deletePage(last);
  }
}

const ALL_BYTES = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

/** The letters of `wanted` the PDF font `ref` can draw by its own codes. */
function lettersOf(pdf, font, wanted) {
  if (font.get("Subtype").asName() !== "Type0") return probe(pdf, font, ALL_BYTES);
  const map = font.get("ToUnicode");
  const unnamed = new Map(hasGlyphCodes(font) ? [...wanted].filter((c) => UNNAMED_LETTER.test(c)).map((c) => [codeOf(c.codePointAt(0) - UNNAMED), c]) : []);
  // shortcut: a Type0 font without ToUnicode is only reused through its file; its codes would need its CMap
  const isListed = map.isStream() && !/-V$/.test(font.get("Encoding").isName() ? font.get("Encoding").asName() : "");
  const codes = [...(isListed ? codesInCMap(once(map.readStream(), (b) => b.asString()), wanted).map(([code]) => code) : []), ...unnamed.keys()];
  return codes.length ? probe(pdf, font, codes, unnamed) : new Map();
}

const KEEP_KEY = "QuireFonts"; // on the page while it's edited, so the fonts survive removing their text

/** Tie a font to the page under a key of its own, which is returned. */
function tie(pdf, page, { name, ref }) {
  const pageObject = page.getObject();
  if (!pageObject.get(KEEP_KEY).isDictionary()) pageObject.put(KEEP_KEY, pdf.newDictionary());
  const key = `F${ref.asIndirect() || name}`;
  pageObject.get(KEEP_KEY).put(key, ref);
  return key;
}

/** Tie the fonts called `rawNames` to the page, for words of theirs that another paragraph will get: their keys. */
export const tieFonts = (pdf, page, fonts, rawNames) => fonts.filter((f) => rawNames.some((raw) => raw && isNamed(f.name, raw))).map((f) => tie(pdf, page, f));

/** Give the page the fonts tied to it under `keys`, so they stay although nothing is written in them yet. */
export function leaveOnPage(page, kept, keys) {
  for (const key of keys) if (kept.has(key)) page.node.setFontDictionary(PDFName.of(`Quire${key}`), kept.get(key));
}

/**
 * What's needed to write `pieces` of text in the font `rawName` after its old letters are gone: which of the
 * page's fonts has which letter, and the font file for the rest. Also ties those fonts to the page. `had`: the text that was in this font;
 * a letter without a name is only one of its own if it's in there.
 * @returns {{own: {key: string, letters: Map}[], file: Uint8Array|null}}
 */
export function collectFont(pdf, page, fonts, rawName, pieces, had) {
  const wanted = new Set([...pieces.join("")].filter((c) => !UNNAMED_LETTER.test(c) || had.includes(c)));
  const own = [];
  let file = null;
  if (!rawName) return { own, file };
  // several fonts may share a name, each holding different letters
  for (const { name, ref } of fonts) {
    if (!isNamed(name, rawName)) continue;
    try {
      const letters = new Map([...lettersOf(pdf, ref, wanted)].filter(([c]) => isWanted(c, wanted)));
      if (letters.size) {
        own.push({ key: tie(pdf, page, { name, ref }), letters });
        for (const c of letters.keys()) wanted.delete(c);
      }
    } catch { /* malformed font: its file or a standard font is the designed fallback */ }
    try { file ??= embeddedFontFile(ref); } catch { /* same */ }
    if (!wanted.size) break;
  }
  return { own, file };
}

/** The fonts `collectFont` tied to the page: {key: pdf-lib ref}. The tie itself is undone. */
export function takeKeptFonts(page) {
  const kept = page.node.lookupMaybe(PDFName.of(KEEP_KEY), PDFDict);
  page.node.delete(PDFName.of(KEEP_KEY));
  return new Map((kept?.entries() ?? []).map(([key, ref]) => [key.decodeText(), ref]));
}

/** A font of the PDF, written with by its own codes; same shape as the parts of pdf-lib's PDFFont used here. */
const codedFont = (ref, key, letters) => ({
  ref,
  name: `Quire${key}`,
  letters,
  encodeText: (text) => PDFHexString.of(letters.get(text).code), // one letter or ligature at a time
  widthOfTextAtSize: (text, size) => letters.get(text).width * size,
  scale: letters.values().next().value.scale, // the Tf size for text MuPDF measures as size 1
});

// ---------- font files and standard fonts ----------

// Fonts cut out of PDFs often lack tables pdf-lib reads (name, OS/2, post): give those values
// safe defaults instead of failing. Only metadata; the glyphs and widths come from the font itself.
const FONT_DEFAULTS = {
  postscriptName: () => "EmbeddedFont",
  italicAngle: () => 0,
  capHeight: (f) => f.ascent * 0.7,
  xHeight: (f) => f.ascent * 0.5,
  post: () => ({ isFixedPitch: 0 }), // pdf-lib's font flags read post.isFixedPitch
};
const tolerantFontkit = {
  create(data, postscriptName) {
    const font = fontkit.create(data, postscriptName);
    for (const [key, fallback] of Object.entries(FONT_DEFAULTS)) {
      let ok;
      try { ok = font[key] !== undefined; } catch { ok = false; }
      if (!ok) Object.defineProperty(font, key, { value: fallback(font) });
    }
    // pdf-lib measures every glyph when embedding a whole font; in a subset, the cut-away ones
    // throw. Their width comes straight from the width table instead (they are never drawn).
    const getGlyph = font.getGlyph.bind(font);
    font.getGlyph = (id, codePoints) => {
      const glyph = getGlyph(id, codePoints);
      try { void glyph.advanceWidth; } catch {
        let width = 0;
        try { const m = font.hmtx.metrics; width = m.get(Math.min(id, m.length - 1))?.advance ?? 0; } catch { /* 0 */ }
        Object.defineProperty(glyph, "advanceWidth", { value: width });
      }
      return glyph;
    };
    return font;
  },
};

/** Whether fontkit can map characters to glyphs and lay out text with this font file. */
function usableFont(file) {
  try {
    const font = tolerantFontkit.create(file);
    return font.characterSet.length > 0 && font.layout("a").glyphs.length > 0;
  } catch {
    return false; // damaged or cmap-less font: a standard font is the designed fallback
  }
}

function standardFont({ family, bold, italic }) {
  const styles = {
    mono: ["Courier", "CourierBold", "CourierOblique", "CourierBoldOblique"],
    sans: ["Helvetica", "HelveticaBold", "HelveticaOblique", "HelveticaBoldOblique"],
    serif: ["TimesRoman", "TimesRomanBold", "TimesRomanItalic", "TimesRomanBoldItalic"],
  }[family];
  return StandardFonts[styles[(bold ? 1 : 0) + (italic ? 2 : 0)]];
}

/** The letters of `wanted` a font file can draw, or none if the file can't be used. */
function lettersInFile(file, wanted) {
  if (!file || !usableFont(file)) return new Set();
  const font = tolerantFontkit.create(file);
  const known = new Set(font.characterSet);
  return new Set(wanted.filter((ch) => {
    if (!known.has(ch.codePointAt(0))) return false;
    // a subset font may map a letter to a glyph whose outline was cut away
    try { return Boolean(font.glyphForCodePoint(ch.codePointAt(0)).cbox); } catch { return false; }
  }));
}

const LONGEST_LIGATURE = 3; // "ffi"

/**
 * Fonts to write `pieces` of text in `style` with, in the pdf-lib document `doc`; `kept` is from
 * takeKeptFonts, and `sources` from collectFont, with `spare` like its `own` for the font the text had; `withBangla`: whether the text these pieces are from has any. `glyphs(piece)` splits a piece into [{text, font, drawn?}], one per glyph.
 */
export async function pickFonts(doc, kept, sources, style, pieces, withBangla) {
  if (!withBangla) return pickLetterFonts(doc, kept, sources, style, pieces);
  const { BANGLA, banglaFonts } = await import("./bangla.js");
  const parts = (piece) => { // Bangla words and what's between them
    const out = [];
    let from = 0;
    for (const { 0: word, index } of piece.matchAll(BANGLA)) {
      if (index > from) out.push({ text: piece.slice(from, index) });
      out.push({ text: word, isBangla: true });
      from = index + word.length;
    }
    return from < piece.length ? [...out, { text: piece.slice(from) }] : out;
  };
  const all = pieces.flatMap(parts);
  const syllables = await banglaFonts(doc, all.filter((p) => p.isBangla).map((p) => p.text), style.bold);
  const others = await pickLetterFonts(doc, kept, sources, style, all.filter((p) => !p.isBangla).map((p) => p.text));
  return { ...others, glyphs: (piece) => parts(piece).flatMap(({ text, isBangla }) => (isBangla ? syllables(text) : others.glyphs(text))) };
}

async function pickLetterFonts(doc, kept, { own, file, spare = [] }, style, pieces) {
  const coded = (sources) => { // letter or ligature -> font
    const out = new Map();
    for (const { key, letters } of sources) {
      if (!kept.has(key)) continue;
      const font = codedFont(kept.get(key), key, letters);
      for (const c of letters.keys()) if (!out.has(c)) out.set(c, font);
    }
    return out;
  };
  const codedFor = coded(own);
  const spareFor = coded(spare); // what the letters were written in: a symbol no other font has stays as it was
  const split = (text) => {
    const units = [...text];
    const out = [];
    for (let i = 0; i < units.length;) {
      let n = Math.min(LONGEST_LIGATURE, units.length - i);
      while (n > 1 && !codedFor.has(units.slice(i, i + n).join(""))) n--;
      out.push(units.slice(i, i + n).join(""));
      i += n;
    }
    return out;
  };
  const letters = [...new Set(pieces.flatMap(split))];
  const inFile = lettersInFile(file, letters.filter((c) => !codedFor.has(c)));
  let filed = null;
  if ([...inFile].some((c) => c.trim())) { // not just for a space
    doc.registerFontkit(tolerantFontkit);
    // No ligatures: a subset font's "ffi"/"fl" glyphs often have no letter mapping, which breaks
    // search and copy (and the glyph itself may be missing).
    filed = await doc.embedFont(file, { subset: false, features: { liga: false, clig: false, dlig: false } });
  }
  const fromOwn = (c) => codedFor.get(c) ?? (filed && inFile.has(c) ? filed : null);
  const missing = letters.filter((c) => !fromOwn(c));
  const fallback = missing.length ? await doc.embedFont(standardFont(style)) : null;
  const fallbackSet = new Set(fallback?.getCharacterSet() ?? []);
  const isSpare = (c) => !fallbackSet.has(c.codePointAt(0)) && spareFor.has(c);
  const unsupported = missing.filter((c) => !fallbackSet.has(c.codePointAt(0)) && !isSpare(c));
  if (unsupported.length) {
    throw Object.assign(new Error(unsupported.some((c) => c === "\ufffd" || UNNAMED_LETTER.test(c))
      ? "This PDF doesn't say which letter stands where you see \ufffd. Type the right letter over it first."
      : `These characters can't be typed here yet: ${unsupported.join("")}`), { unsupported });
  }
  const inked = letters.filter((c) => c.trim());
  return {
    glyphs: (piece) => split(piece).map((text) => ({ text, font: fromOwn(text) ?? (isSpare(text) ? spareFor.get(text) : fallback) })),
    usedOwn: !inked.length || inked.some(fromOwn),
    usedFallback: missing.filter((c) => c.trim() && !isSpare(c)),
  };
}

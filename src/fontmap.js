// Which letters the fonts of a page draw, and changing which ones a font file (TrueType or OpenType) has.
import { BANGLA_LETTER, UNNAMED } from "./fontnames.js";

const TABLE_RECORD = 16;
const FORMAT_12_HEADER = 28; // the cmap's own header and one subtable record come to 12, format 12's to 16

/**
 * Which glyph of which font each letter on a page is drawn with, from pdf.js's operator list and its `OPS`:
 * font -> letter -> pdf.js's private code for it. A letter without text (see tellApart) goes by its code in the font.
 */
export function lettersDrawn({ fnArray, argsArray }, OPS) {
  const fonts = new Map();
  let font = null;
  const saved = [];
  fnArray.forEach((fn, i) => {
    if (fn === OPS.save) saved.push(font);
    else if (fn === OPS.restore) font = saved.pop() ?? font;
    else if (fn === OPS.setFont) [font] = argsArray[i];
    else if (fn === OPS.showText && font) {
      if (!fonts.has(font)) fonts.set(font, new Map());
      const letters = fonts.get(font);
      for (const glyph of argsArray[i][0]) {
        if (!glyph?.fontChar || glyph.isInFont === false) continue;
        const [drawn, unnamed] = [glyph.fontChar.codePointAt(0), UNNAMED + glyph.originalCharCode];
        if (glyph.originalCharCode <= 0xffff && !letters.has(unnamed)) letters.set(unnamed, drawn);
        if ([...(glyph.unicode ?? "")].length === 1 && !BANGLA_LETTER.test(glyph.unicode)) letters.set(glyph.unicode.codePointAt(0), drawn);
      }
    }
  });
  return fonts;
}

/** The font file `data` with a new letter map: `glyphs` is [[code point, glyph id]]. */
export function withLetterMap(data, glyphs) {
  const sorted = [...glyphs].sort((a, b) => a[0] - b[0]);
  const length = FORMAT_12_HEADER + 12 * sorted.length;
  const start = Math.ceil(data.length / 4) * 4; // tables start at a multiple of 4
  const out = new Uint8Array(start + length);
  out.set(data);
  const view = new DataView(out.buffer);
  const tables = view.getUint16(4);
  for (let at = 12, i = 0; i < tables; i++, at += TABLE_RECORD) {
    if (String.fromCharCode(...out.subarray(at, at + 4)) !== "cmap") continue;
    view.setUint32(at + 8, start);
    view.setUint32(at + 12, length);
  }
  view.setUint16(start + 2, 1);  // one subtable...
  view.setUint16(start + 4, 3);  // ...for Windows...
  view.setUint16(start + 6, 10); // ...all of Unicode...
  view.setUint32(start + 8, 12); // ...right after this record
  view.setUint16(start + 12, 12);
  view.setUint32(start + 16, length - 12);
  view.setUint32(start + 24, sorted.length);
  sorted.forEach(([code, glyph], i) => {
    const at = start + FORMAT_12_HEADER + 12 * i;
    view.setUint32(at, code);
    view.setUint32(at + 4, code);
    view.setUint32(at + 8, glyph);
  });
  return out;
}

// Bangla text: its letters join, stack and change places, so it's shaped by HarfBuzz with Noto Sans Bengali. It goes
// into the PDF as a font with one glyph per syllable, each saying which text it is, so searching and copying give
// back what was typed (a glyph per shape would read back in the order the shapes are drawn).
import { PDFName } from "pdf-lib";
import { BANGLA_FILES } from "./bangla-font.js";
import { BANGLA_FAMILY } from "./fontnames.js";

export const BANGLA = /[\u0980-\u09ff\u0964\u0965][\u0980-\u09ff\u0964\u0965\u200c\u200d]*/g; // with the danda and the (non-)joiners
const GLYPHS_PER_FONT = 255;

async function readFont(url) {
  if (url.protocol === "file:") { // the tests, in Node
    const fs = "node:fs/promises";
    return new Uint8Array(await (await import(/* @vite-ignore */ fs)).readFile(url));
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error("The Bangla font couldn't be loaded.");
  return new Uint8Array(await response.arrayBuffer());
}

const loaded = new Map(); // "Regular" | "Bold" -> its HarfBuzz font, once
function loadFont(weight) {
  if (!loaded.has(weight)) {
    const font = (async () => {
      const [hb, bytes] = await Promise.all([import("harfbuzzjs"), readFont(BANGLA_FILES[weight])]);
      return { hb, font: new hb.Font(new hb.Face(new hb.Blob(bytes), 0)) };
    })();
    font.catch(() => loaded.delete(weight)); // try again next time
    loaded.set(weight, font);
  }
  return loaded.get(weight);
}

/** The syllables of a Bangla word: [{text, glyphs: [{id, x, y}], width}] in font units (1000 to the font size). */
function shape({ hb, font }, word) {
  const buffer = new hb.Buffer();
  buffer.addText(word);
  buffer.guessSegmentProperties();
  hb.shape(font, buffer);
  const syllables = [];
  for (const g of buffer.getGlyphInfosAndPositions()) {
    let last = syllables.at(-1);
    if (last?.start !== g.cluster) syllables.push(last = { start: g.cluster, glyphs: [], width: 0 });
    last.glyphs.push({ id: g.codepoint, x: last.width + g.xOffset, y: g.yOffset });
    last.width += g.xAdvance;
  }
  // a sign without a width of its own (as after a typed space) goes with the syllable before it
  return syllables.map(({ start, ...rest }, i) => ({ ...rest, text: word.slice(start, syllables[i + 1]?.start) }));
}

const num = (v) => String(Math.round(v * 100) / 100);

/** PDF drawing instructions for an SVG path ("M..L..Q..C..Z") moved by [dx, dy], and the points in it. */
function toPdfPath(svg, dx, dy) {
  const out = [];
  const points = [];
  let [x, y] = [0, 0];
  for (const [, op, args] of svg.matchAll(/([MLQCZ])([^MLQCZ]*)/g)) {
    const v = (args.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map((n, i) => Number(n) + (i % 2 ? dy : dx));
    for (let i = 0; i < v.length; i += 2) points.push([v[i], v[i + 1]]);
    if (op === "M") out.push(`${v.map(num).join(" ")} m`);
    else if (op === "L") out.push(`${v.map(num).join(" ")} l`);
    else if (op === "C") out.push(`${v.map(num).join(" ")} c`);
    else if (op === "Q") { // as a cubic curve
      const [cx, cy, ex, ey] = v;
      out.push(`${[x + (cx - x) * 2 / 3, y + (cy - y) * 2 / 3, ex + (cx - ex) * 2 / 3, ey + (cy - ey) * 2 / 3, ex, ey].map(num).join(" ")} c`);
    } else out.push("h");
    if (v.length) [x, y] = v.slice(-2);
  }
  return { path: out.join("\n"), points };
}

const hex = (n, digits) => n.toString(16).padStart(digits, "0").toUpperCase();
const utf16 = (text) => Array.from({ length: text.length }, (_, i) => hex(text.charCodeAt(i), 4)).join("");

function toUnicode(syllables) {
  const lines = syllables.map(({ text }, i) => `<${hex(i + 1, 2)}> <${utf16(text)}>`);
  const blocks = [];
  for (let i = 0; i < lines.length; i += 100) blocks.push(`${Math.min(100, lines.length - i)} beginbfchar\n${lines.slice(i, i + 100).join("\n")}\nendbfchar`);
  return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
${blocks.join("\n")}
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
}

/** A PDF font whose glyphs are these syllables, coded 1, 2, ... */
function makeFont(doc, { hb, font }, syllables, weight) {
  const { context } = doc;
  const { ascender, descender } = font.hExtents();
  const procs = {};
  const widths = [];
  const all = [[0, descender], [0, ascender]];
  syllables.forEach(({ glyphs, width }, i) => {
    const drawn = glyphs.map((g) => toPdfPath(font.glyphToPath(g.id), g.x, g.y));
    const points = drawn.flatMap((d) => d.points);
    all.push(...points);
    const box = points.length ? [0, 1].map((k) => Math.min(...points.map((p) => p[k]))).concat([0, 1].map((k) => Math.max(...points.map((p) => p[k])))) : [0, 0, 0, 0];
    procs[`s${i + 1}`] = context.register(context.flateStream(`${num(width)} 0 ${box.map(num).join(" ")} d1\n${drawn.map((d) => d.path).join("\n")}\nf`));
    widths.push(width);
  });
  const name = PDFName.of(`${BANGLA_FAMILY}-${weight}`);
  const box = [0, 1].map((k) => Math.min(...all.map((p) => p[k]))).concat([0, 1].map((k) => Math.max(...all.map((p) => p[k]))));
  return context.register(context.obj({
    Type: "Font", Subtype: "Type3", Name: name, FontBBox: box, FontMatrix: [0.001, 0, 0, 0.001, 0, 0], Resources: {},
    FirstChar: 1, LastChar: syllables.length, Widths: widths, CharProcs: procs,
    Encoding: { Type: "Encoding", Differences: [1, ...syllables.map((_, i) => PDFName.of(`s${i + 1}`))] },
    ToUnicode: context.register(context.flateStream(toUnicode(syllables))),
    FontDescriptor: context.register(context.obj({ Type: "FontDescriptor", FontName: name, Flags: 32, FontBBox: box, ItalicAngle: 0,
      Ascent: ascender, Descent: descender, CapHeight: ascender, StemV: weight === "Bold" ? 140 : 80, FontWeight: weight === "Bold" ? 700 : 400 })),
  }));
}

const keyOf = ({ text, glyphs }) => `${text}|${glyphs.map((g) => `${g.id},${g.x},${g.y}`).join(";")}`;

/**
 * Fonts in `doc` for these Bangla words. Gives a function: word -> [{text, font, drawn}], one per syllable, `drawn`
 * being what to hand the font's encodeText and widthOfTextAtSize (the same text can have several shapes).
 */
export async function banglaFonts(doc, words, bold) {
  // shortcut: Noto Sans Bengali has no slanted letters, so italic Bangla is upright
  const weight = bold ? "Bold" : "Regular";
  const shaper = await loadFont(weight);
  const byWord = new Map([...new Set(words)].map((word) => [word, shape(shaper, word)]));
  const syllables = [...new Map([...byWord.values()].flat().map((s) => [keyOf(s), s])).entries()];
  const fontOf = new Map();
  for (let i = 0; i < syllables.length; i += GLYPHS_PER_FONT) {
    const part = syllables.slice(i, i + GLYPHS_PER_FONT);
    const codes = new Map(part.map(([key, { width }], n) => [key, { hex: hex(n + 1, 2), width }]));
    const font = {
      ref: makeFont(doc, shaper, part.map(([, s]) => s), weight),
      name: "QuireBangla",
      isShaped: true,
      encodeText: (key) => ({ asString: () => codes.get(key).hex }),
      widthOfTextAtSize: (key, size) => codes.get(key).width / 1000 * size,
    };
    for (const [key] of part) fontOf.set(key, font);
  }
  return (word) => byWord.get(word).map((s) => ({ text: s.text, font: fontOf.get(keyOf(s)), drawn: keyOf(s) }));
}

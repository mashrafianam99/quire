// Letters a PDF has no text for: broken font lists say "nothing", or the wrong letter, for some of the shapes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFRawStream, StandardFonts, decodePDFRawStream } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import * as mupdf from "mupdf";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { findAll, replaceAll } from "../src/findreplace.js";
import { UNNAMED } from "../src/fontnames.js";
import { lettersDrawn, withLetterMap } from "../src/fontmap.js";
import { suggestLetters } from "../src/lettershapes.js";
import { nameLetters } from "../src/textedit-fonts.js";
import { findParagraph, replaceParagraph } from "../src/textedit-pdf.js";
import { hasSameLines, withNames } from "../src/textedit-group.js";
import { codesInCMap, toUnicode } from "../src/tounicode.js";
import { FONT, TEXT, page } from "./unnamed.mjs";

const HIDDEN = { h: "0000", f: "0000" };
const paraOf = (bytes) => findParagraph(bytes, 0, [60, 124]);
function pixels(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  return Buffer.from(doc.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceGray, false).getPixels());
}
/** The letters of the broken page's text as they're read there: {letter: what it's read as}. */
const readAs = (para, text = TEXT) => Object.fromEntries([...text].map((c, i) => [c, [...para.text][i]]));

test("letters without text stay as they are when the words around them change", async () => {
  const [bytes, intact] = [await page(HIDDEN), await page()];
  const para = paraOf(bytes);
  assert.equal([...para.text].length, TEXT.length);
  const { h, f } = readAs(para);
  assert.notEqual(h, f, "each shape is a letter of its own");
  const now = (text) => text.replace("it is", "it is not so near").replace("and", "under");
  const { bytes: out, usedOwnFont, fallbackChars } = await replaceParagraph(bytes, para, now(para.text));
  assert.deepEqual([usedOwnFont, fallbackChars], [true, []]);
  assert.equal(paraOf(out).text, now(para.text), "it's read as before");
  const { bytes: expected } = await replaceParagraph(intact, paraOf(intact), now(TEXT));
  assert.ok(pixels(out).equals(pixels(expected)), "it looks as with the right list");
});

test("a letter without text can be put in again elsewhere in its font", async () => {
  const [bytes, intact] = [await page(HIDDEN), await page()];
  const para = paraOf(bytes);
  const { h } = readAs(para);
  const { bytes: out } = await replaceParagraph(bytes, para, `${para.text} ${h}a${h}a`);
  const { bytes: expected } = await replaceParagraph(intact, paraOf(intact), `${TEXT} haha`);
  assert.ok(pixels(out).equals(pixels(expected)));
});

test("a letter without text keeps its own font when the rest gets another", async () => {
  const bytes = await page(HIDDEN);
  const para = paraOf(bytes);
  const { h, f } = readAs(para);
  const { bytes: out } = await replaceParagraph(bytes, para, [{ text: para.text, family: "Times" }]);
  const now = paraOf(out);
  assert.equal(now.text, para.text);
  const fontOf = (c) => now.styles[now.runs.find((r) => r.text.includes(c)).style].font.name;
  assert.deepEqual([h, f].map(fontOf), [para.font.name, para.font.name]);
  assert.match(fontOf("a"), /Times/);
});

test("a letter without text isn't taken for one of another font", async () => {
  const withOther = await page(HIDDEN, TEXT, async (p, doc) => p.drawText("Another line.", { x: 40, y: 60, size: 16, font: await doc.embedFont(FONT.subarray(), { subset: false, customName: "Other" }) }));
  const { h } = readAs(paraOf(withOther));
  const other = findParagraph(withOther, 0, [60, 64]);
  await assert.rejects(replaceParagraph(withOther, other, `${other.text} ${h}`), (err) => err.unsupported && /which letter/.test(err.message));
});

test("words beside letters without text can be found and replaced", async () => {
  const [bytes, intact] = [await page(HIDDEN), await page()];
  const [out, expected] = await Promise.all([bytes, intact].map(async (b) => replaceAll(b, await findAll(b, "it is"), "it is not so near")));
  assert.deepEqual([out.replaced, out.problems], [1, []]);
  assert.ok(pixels(out.bytes).equals(pixels(expected.bytes)));
});

test("the edit box shows letters without text in their own shapes", async () => {
  const bytes = await page(HIDDEN);
  const { h, f } = readAs(paraOf(bytes));
  const task = getDocument({ data: bytes.slice(), fontExtraProperties: true });
  const shown = await (await task.promise).getPage(1);
  const [[id, letters]] = lettersDrawn(await shown.getOperatorList(), OPS);
  const { data } = await new Promise((resolve) => shown.commonObjs.get(id, resolve));
  const drawn = fontkit.create(data);
  const font = fontkit.create(withLetterMap(data, [...letters].map(([code, own]) => [code, drawn.glyphForCodePoint(own).id])));
  await task.destroy();
  const shapeOf = (from, c) => from.glyphForCodePoint(c.codePointAt(0)).path.toSVG();
  const real = fontkit.create(FONT);
  assert.deepEqual([h, f, "o"].map((c) => shapeOf(font, c)), ["h", "f", "o"].map((c) => shapeOf(real, c)));
});

// ---------- naming them ----------

const suggested = (bytes, isKnown) => suggestLetters(bytes, [paraOf(bytes)], isKnown).map(({ is }) => is).join("");

test("letters without text are recognised by their shapes", async () => {
  assert.equal(suggested(await page(HIDDEN)), "hf");
});

test("where some letters have no text, those with the wrong one are found too", async () => {
  assert.equal(suggested(await page({ h: "0000", t: "00AB", e: "0070" })), "het");
  assert.equal(suggested(await page({ t: "00AB", e: "0070" })), "", "a list without gaps is left alone");
});

test("letters of the same shape are told apart by the words they're in", async () => {
  const text = "I will call all of it a little lilac.";
  const words = new Set(text.toLowerCase().match(/[a-z]+/g));
  assert.equal(suggested(await page({ l: "0000", I: "0000" }, text), (word) => words.has(word.toLowerCase())), "Il");
  assert.equal(suggested(await page({ 1: "0000", 7: "0000" }, "Take 1 or 2.7 of it"), (word) => /^(i|of|or|take|it)$/i.test(word)), "17", "a number is a word too");
  assert.equal(suggested(await page({ I: "0000" }, "MAIL TO ALL"), (word) => /^(mail|mall|to|all)$/i.test(word)), "I", "MAlL isn't one, though mall is");
  assert.equal(suggested(await page({ "&": "0000" }, "Red & blue"), (word) => /^(red|a|blue)$/i.test(word)), "&", "a sign can stand alone, as A can");
});

test("letters get the names they're given, and can be typed from then on", async () => {
  const [bytes, intact] = [await page(HIDDEN), await page()];
  const named = nameLetters(bytes, 0, suggestLetters(bytes, [paraOf(bytes)]));
  assert.equal(paraOf(named).text, TEXT);
  assert.ok(pixels(named).equals(pixels(bytes)));
  const longer = `${TEXT} Then half of the height`;
  const { bytes: out, usedOwnFont, fallbackChars } = await replaceParagraph(named, paraOf(named), longer);
  assert.deepEqual([usedOwnFont, fallbackChars], [true, []]);
  assert.ok(pixels(out).equals(pixels((await replaceParagraph(intact, paraOf(intact), longer)).bytes)));
});

test("a list says one thing for each code after letters in it got names", async () => { // readers differ in which of two they take
  const bytes = await page({ h: "0000", t: "00AB" });
  const codesIn = async (file) => {
    const doc = await PDFDocument.load(file);
    const [list, ...more] = doc.context.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFRawStream).map(([, o]) => Buffer.from(decodePDFRawStream(o).decode()).toString("latin1")).filter((t) => t.includes("beginbfchar"));
    assert.deepEqual(more, []);
    return codesInCMap(list).map(([code]) => code.toLowerCase()).sort();
  };
  assert.deepEqual(await codesIn(nameLetters(bytes, 0, suggestLetters(bytes, [paraOf(bytes)]))), await codesIn(bytes));
});

test("what was typed before letters got their names is written in the PDF's own letters", async () => {
  const bytes = await page({ h: "0000", t: "00AB" }); // no text, and the wrong one
  const para = paraOf(bytes);
  const names = suggestLetters(bytes, [para]);
  const typed = [[{ align: "left", runs: [{ text: `${para.text} Then half of the height`, style: 0 }] }], null];
  const [[{ align, runs }], untouched] = withNames(typed, [para], names);
  assert.deepEqual([align, untouched], ["left", null]);
  const named = nameLetters(bytes, 0, names);
  const { bytes: out, usedOwnFont, fallbackChars } = await replaceParagraph(named, findParagraph(named, para.pageIndex, para.point), runs);
  assert.deepEqual([usedOwnFont, fallbackChars], [true, []]);
  assert.equal(paraOf(out).text, `${TEXT} Then half of the height`);
});

for (const [what, was, typed, now] of [
  ["added", /$/, " keep up", `${TEXT} keep up`],
  ["at the end of a word", /\.$/, ", perhaps.", TEXT.replace(/\.$/, ", perhaps.")],
  ["put for another word", /\S+$/, "plenty", TEXT.replace(/\S+$/, "plenty")],
]) {
  test(`letters get names, but not the ones that were typed meanwhile: ${what}`, async () => {
    const bytes = await page({ h: "0000", e: "0070" }); // no text, and the wrong one: "p"
    const para = paraOf(bytes);
    const edits = [[{ align: "left", runs: [{ text: para.text.replace(was, typed), style: 0 }] }]];
    const names = [...suggestLetters(bytes, [para]), { rawName: para.styles[0].font.rawName, glyph: 0, given: "p", is: "e" }];

    const [[{ runs: [{ text }] }]] = withNames(edits, [para], names);

    assert.equal(text, now);
  });
}

test("it's noticed when names turn one text into several, which what was typed no longer fits", async () => {
  const bytes = await page({ "•": "0000" }, "• Tea with some milk\n• Coffee");
  const para = paraOf(bytes);
  const [glyph] = [...para.text].map((c) => c.codePointAt(0) - UNNAMED).filter((n) => n >= 0);
  const readWith = (is) => paraOf(nameLetters(bytes, 0, [{ rawName: para.styles[0].font.rawName, glyph, is }]));
  assert.deepEqual(["x", "•"].map((is) => hasSameLines(para, readWith(is))), [true, false]);
});

test("a list that gives its letters in one byte each is read, and kept when it's written anew", () => {
  const list = codesInCMap("2 beginbfchar <0003> <20> <0004> <41> endbfchar 1 beginbfrange <0005> <0006> <42> endbfrange");
  assert.deepEqual(list, [["0003", " "], ["0004", "A"], ["0005", "B"], ["0006", "C"]]);
  assert.deepEqual(codesInCMap(toUnicode(list)), list);
});

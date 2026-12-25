// MuPDF's memory never shrinks while Quire is open, and by itself MuPDF.js frees an object only when the browser cleans up, which can take long.
// So whatever an operation reads or makes has to be freed by it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument } from "pdf-lib";
import { page as brokenPage } from "./unnamed.mjs";

const module = (globalThis.$libmupdf_wasm_Module = {}); // MuPDF.js uses this object for its module when it's loaded, so only now:
const { findParagraph, paragraphsOn, replaceParagraph } = await import("../src/textedit-pdf.js");
const { findAll, replaceAll } = await import("../src/findreplace.js");
const { redactPdf } = await import("../src/redact-pdf.js");
const { buildReport, compareDocuments } = await import("../src/compare.js");
const { pdfToDocx } = await import("../src/pdf-to-docx.js");
const { toPdfA } = await import("../src/pdfa.js");
const { compressPdf } = await import("../src/compress-pdf.js");
const { changePicture, findPicture } = await import("../src/pdf-pictures.js");
const { suggestLetters } = await import("../src/lettershapes.js");
const { nameLetters } = await import("../src/textedit-fonts.js");

/** What MuPDF.js has made and nobody has freed yet: token -> class. What's in a PDF (PDFObject) and what a drawing is made of is small, and left to it. */
const alive = new Map();
const SMALL = ["PDFObject", "Path", "StrokeState", "ColorSpace", "Link", "PDFAnnotation", "PDFWidget"];
const { register, unregister } = FinalizationRegistry.prototype;
FinalizationRegistry.prototype.register = function (object, pointer, token) {
  alive.set(token, object.constructor.name);
  return register.call(this, object, pointer, token);
};
FinalizationRegistry.prototype.unregister = function (token) {
  alive.delete(token);
  return unregister.call(this, token);
};
const left = () => Object.fromEntries(Object.entries(Object.groupBy(alive.values(), (name) => name)).filter(([name]) => !SMALL.includes(name)).map(([name, all]) => [name, all.length]));

const [WIDTH, HEIGHT, STEP] = [400, 800, 26];
/** Pages with so many lines each, in a font that's in the file. The last one has a box and a picture under them. */
async function made(...counts) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(readFileSync("node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf"), { subset: false });
  const picture = await doc.embedPng(readFileSync("build/icon.png"));
  for (const count of counts) {
    const page = doc.addPage([WIDTH, HEIGHT]);
    for (let i = 0; i < count; i++) page.drawText(`Item ${i} of this list, with some words.`, { x: 50, y: 740 - i * STEP, size: 12, font });
  }
  doc.getPages().at(-1).drawRectangle({ x: 50, y: 300, width: 50, height: 50 });
  doc.getPages().at(-1).drawImage(picture, { x: 50, y: 200, width: 50, height: 50 });
  return doc.save();
}
const [bytes, other] = [await made(26, 10), await made(25, 11)];
const para = findParagraph(bytes, 0, [60, 743]);
const broken = await brokenPage({ h: "0000" });
const brokenPara = findParagraph(broken, 0, [60, 124]);
const runOn = () => replaceParagraph(bytes, para, `${para.text}${"\nNew line.".repeat(4)}`);

const OPERATIONS = {
  "finding a paragraph": () => findParagraph(bytes, 0, [60, 743]),
  "listing a page's paragraphs": () => paragraphsOn(bytes, 0),
  "editing text": () => replaceParagraph(bytes, para, "Something else."),
  "editing text that runs on into the next page": async () => assert.equal((await runOn()).lastPage, 1),
  "finding and replacing": async () => replaceAll(bytes, await findAll(bytes, "Item"), "Thing"),
  "recognising letters without text": () => assert.equal(suggestLetters(broken, [brokenPara])[0].is, "h"),
  "giving letters their names": () => nameLetters(broken, 0, [{ rawName: brokenPara.styles[0].font.rawName, glyph: 2, is: "h" }]),
  "moving a picture": async () => changePicture(bytes, await findPicture(bytes, 1, [70, 220]), { box: [200, 200, 250, 250] }),
  "redacting": () => redactPdf(bytes, [{ page: 0, rect: [40, 730, 200, 760] }]),
  "comparing": async () => buildReport(other, bytes, await compareDocuments(other, bytes), ["old", "new"]),
  "converting to Word": () => pdfToDocx(bytes),
  "converting to PDF/A": () => toPdfA(bytes),
  "compressing": () => compressPdf(bytes),
};

for (const [name, run] of Object.entries(OPERATIONS)) {
  test(`${name} frees what it has read`, async () => {
    alive.clear();
    await run();
    assert.deepEqual(left(), {});
  });
}

test("many edits in a row, without a break, need no more memory than a few", async () => {
  const memory = () => module.HEAPU8.length / 2 ** 20; // MB
  for (let i = 0; i < 3; i++) await runOn();
  const before = memory();
  for (let i = 0; i < 25; i++) await runOn();
  assert.ok(memory() - before < 10, `from ${before.toFixed()} to ${memory().toFixed()} MB`);
});

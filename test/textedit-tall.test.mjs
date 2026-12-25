// Maths fonts (Word writes formulas in Cambria Math) say that their letters are several lines high.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import * as mupdf from "mupdf";
import { findParagraph, replaceParagraph } from "../src/textedit-pdf.js";

/** A real font whose letters are said to be five times as high as they are. */
function tallFont() {
  const data = new Uint8Array(readFileSync("node_modules/@expo-google-fonts/noto-sans-bengali/400Regular/NotoSansBengali_400Regular.ttf"));
  const view = new DataView(data.buffer);
  for (let i = 0; i < view.getUint16(4); i++) {
    const entry = 12 + i * 16;
    const [tag, at] = [String.fromCharCode(...data.subarray(entry, entry + 4)), view.getUint32(entry + 8)];
    if (tag === "hhea") { view.setInt16(at + 4, 2900); view.setInt16(at + 6, -2300); }
    if (tag === "OS/2") for (const [offset, value] of [[68, 2900], [70, -2300], [74, 2900], [76, 2300]]) view.setInt16(at + offset, value);
  }
  return data;
}

/** Three paragraphs of a line each, close together, the middle one ending in letters of that font. */
async function formulaPdf(rotate = 0) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const [helvetica, tall, page] = [await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(tallFont()), doc.addPage([600, 800])];
  page.setRotation(degrees(rotate));
  page.drawText("The first one is here.", { x: 72, y: 700, size: 14, font: helvetica });
  page.drawText("(1) so", { x: 72, y: 680, size: 11, font: helvetica });
  page.drawText("X=Y+Z", { x: 106, y: 680, size: 11, font: tall });
  page.drawText("The last one is here.", { x: 72, y: 660, size: 14, font: helvetica });
  return doc.save();
}
const textOf = (bytes) => {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try { return doc.loadPage(0).toStructuredText("preserve-whitespace").asText().replace(/\s+/g, " ").trim(); } finally { doc.destroy(); }
};

for (const rotate of [0, 90]) {
  test(`letters that are said to be several lines high stay when the text beside them is edited (page turned ${rotate}°)`, async () => {
    const before = await formulaPdf(rotate);
    const { bytes } = await replaceParagraph(before, findParagraph(before, 0, [80, 703]), "The changed one is here.");
    const after = textOf(bytes);
    for (const part of ["The changed one is here.", "(1) so", "X=Y+Z", "The last one is here."]) assert.ok(after.includes(part), after);
  });

  test(`such letters can be edited themselves, in a box as high as they are (page turned ${rotate}°)`, async () => {
    const before = await formulaPdf(rotate);
    const para = findParagraph(before, 0, [110, 683]);
    assert.equal(para.text, "(1) so X=Y+Z");
    const [x0, y0, x1, y1] = para.rect;
    assert.ok(y1 - y0 < 20 && x1 - x0 > 50, `${para.rect}`);
    const { bytes } = await replaceParagraph(before, para, "(1) so X=Z");
    const after = textOf(bytes);
    for (const part of ["The first one is here.", "(1) so X=Z", "The last one is here."]) assert.ok(after.includes(part), after);
    assert.ok(!after.includes("+"), after);
  });
}

// Stage 2 of text editing: font, size, alignment, moving, deleting and adding text, and find & replace.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PDFDocument, PDFString, StandardFonts, degrees, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import * as mupdf from "mupdf";
import { findParagraph, newParagraph, replaceParagraph } from "../src/textedit-pdf.js";
import { familiesOf, familyOf, fontIn } from "../src/fontnames.js";
import { findAll, matchesIn, replaceAll, replaceInRuns } from "../src/findreplace.js";

const near = (a, b, tol = 0.5) => assert.ok(Math.abs(a - b) <= tol, `${a} is within ${tol} of ${b}`);

/** Every line of a page: {text, left, right, y (from the top), size, font, color}. */
function linesOf(bytes, pageIndex = 0) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const out = [];
    let chars;
    doc.loadPage(pageIndex).toStructuredText("preserve-whitespace").walk({
      beginLine() { chars = []; },
      onChar(c, origin, font, size, q, color) { chars.push({ c, x: origin[0], y: origin[1], right: q[2], size, color, font: font.getName().replace(/^[A-Z]{6}\+/, "") }); },
      endLine() {
        const inked = chars.filter((ch) => ch.c.trim());
        if (inked.length) out.push({ ...inked[0], text: chars.map((ch) => ch.c).join("").trim(), left: inked[0].x, right: inked.at(-1).right });
      },
    });
    return out.sort((a, b) => a.y - b.y || a.left - b.left);
  } finally {
    doc.destroy();
  }
}
const lineWith = (bytes, text, page) => linesOf(bytes, page).find((l) => l.text.includes(text)) ?? assert.fail(`no line with "${text}"`);
const pageCount = (bytes) => { const d = mupdf.Document.openDocument(bytes, "application/pdf"); const n = d.countPages(); d.destroy(); return n; };

const BODY = ["The first line of a paragraph that runs over three", "lines, so that there is a leading to keep and finally", "something at the end."];
/** 600 x 800: a three-line paragraph at x 72 from y 700 (14 apart), "Below" at y 600, a footer-free page. */
async function page({ rotate = 0, draw } = {}) {
  const doc = await PDFDocument.create();
  const p = doc.addPage([600, 800]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  if (rotate) p.setRotation(degrees(rotate));
  BODY.forEach((t, i) => p.drawText(t, { x: 72, y: 700 - i * 14, size: 12, font }));
  p.drawText("Below", { x: 72, y: 600, size: 12, font });
  await draw?.(p, font, doc);
  return doc.save();
}
const onBody = [100, 703];

test("an edit that needs no more lines is written even when the next text overlaps a little", async () => {
  const bytes = await page({ draw: (p, font) => {
    p.drawText("A tight line", { x: 72, y: 500, size: 12, font });
    p.drawText("Heading", { x: 72, y: 488, size: 20, font });
  } });
  const para = findParagraph(bytes, 0, [80, 503]);
  assert.ok(para.layout.spaceBelow < 0);

  const result = await replaceParagraph(bytes, para, "A tidy line", { allowOverflow: false });

  assert.equal(result.overflows, false);
  lineWith(result.bytes, "A tidy line");
});

test("removing a line leaves lines that overlap it alone, and takes its raised letters too", async () => {
  const bytes = await page({ draw: (p, font) => {
    p.drawText("Task:", { x: 72, y: 514.5, size: 12, font });
    p.drawText("Tight", { x: 72, y: 504, size: 12, font, color: rgb(1, 0, 0) });
    p.drawText("2", { x: 100, y: 508, size: 7, font, color: rgb(1, 0, 0) });
    p.drawText("After", { x: 72, y: 493.5, size: 12, font });
  } });
  const para = findParagraph(bytes, 0, [80, 505]);
  assert.equal(para.text.replace(/\s/g, ""), "Tight2");

  const { bytes: out } = await replaceParagraph(bytes, para, "");

  const left = linesOf(out).filter((l) => l.y > 250).map((l) => l.text);
  assert.deepEqual(left, ["Task:", "After"]);
});

test("flowing onto a new page never cuts through a line set tightly under the paragraph", async () => {
  const doc = await PDFDocument.create();
  const p = doc.addPage([600, 200]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  p.drawText("Grows", { x: 72, y: 60, size: 12, font });
  p.drawText("tight, egg", { x: 90, y: 47, size: 14, font });
  p.drawText("last, egg", { x: 90, y: 28, size: 14, font });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [80, 63]);
  assert.equal(para.text, "Grows");

  const { bytes: out, newPage } = await replaceParagraph(bytes, para, "Grows\nand grows\nand grows");

  assert.equal(newPage, 1);
  assert.deepEqual([...linesOf(out, 0), ...linesOf(out, 1)].map((l) => l.text), ["Grows", "and grows", "and grows", "tight, egg", "last, egg"]);
});

// ---------- font and size ----------

test("a word can be set in another family", async () => {
  const bytes = await page();
  const para = findParagraph(bytes, 0, [80, 603]);

  const result = await replaceParagraph(bytes, para, [{ text: "Be", style: 0 }, { text: "low", style: 0, family: "Times", italic: true }]);

  const fonts = [];
  mupdf.Document.openDocument(result.bytes, "application/pdf").loadPage(0).toStructuredText().walk({ onChar(c, o, f) { if (Math.abs(o[1] - 200) < 1) fonts.push(f.getName()); } });
  assert.deepEqual(fonts, ["Helvetica", "Helvetica", "Times-Italic", "Times-Italic", "Times-Italic"]);
  assert.equal(result.usedOwnFont, true, "a font the user picked isn't reported as a stand-in");
});

test("a larger paragraph gets larger line spacing, keeps its top and pushes what's below down", async () => {
  const bytes = await page();
  const para = findParagraph(bytes, 0, onBody);

  const { bytes: out, pushed } = await replaceParagraph(bytes, para, [{ text: para.text, style: 0, size: 18 }]);

  const lines = linesOf(out);
  const own = lines.filter((l) => Math.abs(l.size - 18) < 0.1);
  assert.ok(own.length > 3, "wraps onto more lines");
  own.slice(1).forEach((l, i) => near(l.y - own[i].y, 21));
  assert.ok(own[0].y > 100 && own[0].y < 107, `the first line moves down by what its letters grew (${own[0].y})`);
  near(lineWith(out, "Below").y - 200, pushed);
  assert.ok(pushed > 21);
});

test("one larger word only makes its own line taller", async () => {
  const bytes = await page();
  const para = findParagraph(bytes, 0, onBody);
  const at = para.text.indexOf("leading");

  const { bytes: out } = await replaceParagraph(bytes, para, [{ text: para.text.slice(0, at), style: 0 },
    { text: "leading", style: 0, size: 18 }, { text: para.text.slice(at + 7), style: 0 }]);

  const [first, second, third] = linesOf(out);
  near(first.y, 100, 0.01);
  near(second.y - first.y, 21);
  near(third.y - second.y, 14, 7.1); // 14, or 21 if "leading" wrapped onto it
});

test("smaller text pulls what's below up", async () => {
  const bytes = await page();
  const para = findParagraph(bytes, 0, onBody);

  const { bytes: out, pulled } = await replaceParagraph(bytes, para, [{ text: para.text, style: 0, size: 6 }]);

  assert.ok(pulled > 0);
  near(lineWith(out, "Below").y, 200 - pulled);
});

test("font families: names of one family go together, and plain bold is preferred", () => {
  assert.equal(familyOf("TimesNewRomanPS-BoldMT"), familyOf("TimesNewRomanPSMT"));
  assert.deepEqual(familiesOf(["AAAAAA+Poppins-SemiBold", "BBBBBB+Poppins-Regular", "Type3 (12 0 R)", "Helvetica-Bold"]), ["Poppins", "Helvetica", "Times", "Courier"]);
  assert.equal(fontIn(["AAAAAA+Poppins-SemiBold", "CCCCCC+Poppins-Bold"], "Poppins", { bold: true, italic: false }).name, "Poppins-Bold");
  assert.equal(fontIn([], "Poppins", { bold: true, italic: false }), null);
  assert.equal(fontIn([], "Courier", { bold: true, italic: false }).family, "mono");
});

// ---------- alignment ----------

test("a left-aligned paragraph can be centred, right-aligned or justified, and back", async () => {
  const bytes = await page({ draw: (p, font) => p.drawText("A line that sets how wide the column of this page is", { x: 72, y: 650, size: 12, font }) });
  const para = findParagraph(bytes, 0, onBody);
  assert.equal(para.layout.align, "left");
  const { right } = para.layout;
  const own = async (b, p, align) => linesOf((await replaceParagraph(b, p, p.runs, { align })).bytes).slice(0, p.lineCount);

  for (const l of await own(bytes, para, "center")) near((l.left + l.right) / 2, (72 + right) / 2, 1);
  for (const l of await own(bytes, para, "right")) near(l.right, right, 1);
  const justified = await own(bytes, para, "justify");
  near(justified[0].left, 72);
  near(justified[0].right, right, 1);
  assert.ok(justified[2].right < right - 50, "the last line isn't stretched");

  const { bytes: centred } = await replaceParagraph(bytes, para, para.runs, { align: "center" });
  const again = findParagraph(centred, 0, [(72 + right) / 2, 703]);
  assert.equal(again.layout.align, "center");
  const lefts = (await own(centred, again, "left")).map((l) => l.left);
  for (const x of lefts) near(x, lefts[0], 0.1);
});

// ---------- moving, deleting, adding ----------

for (const rotate of [0, 90]) {
  test(`a paragraph can be moved${rotate ? " on a turned page" : ""}; nothing else moves`, async () => {
    const bytes = await page({ rotate });
    const para = findParagraph(bytes, 0, onBody);

    const { bytes: out, pushed, pulled } = await replaceParagraph(bytes, para, para.runs, { move: [40, -300] });

    const read = findParagraph(out, 0, [140, 403]);
    assert.equal(read.text, para.text);
    near(read.rect[0], para.rect[0] + 40, 1);
    near(read.rect[3], para.rect[3] - 300, 1);
    assert.equal(findParagraph(out, 0, onBody), null, "the old place is empty");
    assert.equal(findParagraph(out, 0, [80, 603]).text, "Below");
    assert.deepEqual([pushed, pulled], [0, 0]);
  });
}

test("no text at all deletes the paragraph and leaves the rest", async () => {
  const bytes = await page();

  const result = await replaceParagraph(bytes, findParagraph(bytes, 0, onBody), []);

  assert.deepEqual(linesOf(result.bytes).map((l) => l.text), ["Below"]);
  assert.equal(result.newPage, null);
});

test("new text looks like the text nearest to it and starts where it was clicked", async () => {
  const bytes = await page({ draw: async (p, font, doc) => p.drawText("Red heading", { x: 300, y: 400, size: 20, color: rgb(1, 0, 0), font: await doc.embedFont(StandardFonts.TimesRomanBold) }) });

  const para = newParagraph(bytes, 0, [100, 380]);
  const { bytes: out, usedOwnFont } = await replaceParagraph(bytes, para, "Added here");

  const line = lineWith(out, "Added here");
  near(line.left, 100);
  near(line.y, 420 + 20 * 0.275);
  near(line.size, 20);
  assert.equal(line.font, "Times-Bold");
  assert.deepEqual(line.color, [1, 0, 0]);
  assert.equal(usedOwnFont, true);
  assert.equal(linesOf(out).length, 6, "nothing else changed");
});

test("new text can be added to an empty page, wraps, and reads upright on a turned one", async () => {
  for (const rotate of [0, 90]) {
    const doc = await PDFDocument.create();
    doc.addPage([300, 400]).setRotation(degrees(rotate));
    const bytes = await doc.save();

    const para = newParagraph(bytes, 0, [150, 200]);
    const { bytes: out } = await replaceParagraph(bytes, para, "Some new words that are too long for one line of this page and wrap");

    const lines = linesOf(out);
    assert.ok(lines.length > 1);
    for (const l of lines) near(l.left, rotate ? 200 : 150, 0.5);
    assert.ok(lines[1].y > lines[0].y);
  }
});

// ---------- find and replace ----------

test("matches ignore case and line breaks unless asked, and whole words can be required", () => {
  assert.deepEqual(matchesIn("Cat concat cat", "cat"), [[0, 3], [7, 10], [11, 14]]);
  assert.deepEqual(matchesIn("Cat concat cat", "cat", { matchCase: true, wholeWords: true }), [[11, 14]]);
  assert.deepEqual(matchesIn("naïve naïvely", "naïve", { wholeWords: true }), [[0, 5]]);
  assert.deepEqual(matchesIn("a\u00a0b and a  b", "a b"), [[0, 3], [8, 12]]);
  assert.deepEqual(matchesIn("1+1 (x) $5", "(x) $"), [[4, 9]]);
  assert.deepEqual(matchesIn("an e-mail / memo", "e-mail /"), [[3, 11]]);
  assert.deepEqual(matchesIn("anything", "  "), []);
});

test("a replacement takes the style of the first letter it replaces, also across styles", () => {
  const runs = [{ text: "one two", style: 0 }, { text: " three", style: 1 }, { text: " four", style: 0 }];

  assert.deepEqual(replaceInRuns(runs, [[4, 13]], "X"), [{ text: "one X", style: 0 }, { text: " four", style: 0 }]);
  assert.deepEqual(replaceInRuns(runs, [[0, 3], [8, 13]], "Z"), [{ text: "Z two", style: 0 }, { text: " Z", style: 1 }, { text: " four", style: 0 }]);
});

test("replaces across pages and line ends, leaving unchosen matches and everything else alone", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let n = 0; n < 2; n++) {
    const p = doc.addPage([600, 800]);
    BODY.forEach((t, i) => p.drawText(t, { x: 72, y: 700 - i * 14, size: 12, font }));
    p.drawText("Another paragraph with three words of its own.", { x: 72, y: 600, size: 12, font });
  }
  const bytes = await doc.save();
  const found = await findAll(bytes, "three");
  assert.deepEqual(found.map((m) => [m.pageIndex, m.match]), [[0, "three"], [0, "three"], [1, "three"], [1, "three"]]);
  assert.equal((await findAll(bytes, "three lines")).length, 2, "over a line's end");

  const result = await replaceAll(bytes, found.filter((_, i) => i !== 1), "a great many more than three or four or even five of the");

  assert.equal(result.replaced, 3);
  assert.equal(result.lookalikes, 0);
  assert.deepEqual(result.problems, []);
  assert.deepEqual((await findAll(result.bytes, "a great many more")).map((m) => m.pageIndex), [0, 1, 1]);
  assert.equal((await findAll(result.bytes, "with three words")).length, 1);
  assert.equal(pageCount(result.bytes), 2);
});

test("replacing keeps the page's links, pictures and other pages, and doesn't copy fonts over and over", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.registerFontkit(fontkit);
  const big = await doc.embedFont(readFileSync("node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf"), { subset: false });
  const png = await doc.embedPng(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  for (let n = 0; n < 3; n++) {
    const p = doc.addPage([600, 800]);
    for (let i = 0; i < 8; i++) p.drawText(`Item ${i} of the old list`, { x: 72, y: 700 - i * 40, size: 12, font: big });
    p.drawImage(png, { x: 400, y: 100, width: 100, height: 100 });
    p.node.addAnnot(doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: [72, 695, 200, 712], Border: [0, 0, 0], A: { S: "URI", URI: PDFString.of("https://example.org/") } })));
    p.drawText("End", { x: 72, y: 60, size: 12, font });
  }
  const bytes = await doc.save();

  const { bytes: out, replaced } = await replaceAll(bytes, (await findAll(bytes, "old")).filter((m) => m.pageIndex !== 1), "very new");

  assert.equal(replaced, 16);
  assert.ok(out.length < bytes.length * 1.2, `${bytes.length} -> ${out.length} bytes`);
  const [a, b] = [bytes, out].map((x) => mupdf.Document.openDocument(x, "application/pdf"));
  for (let n = 0; n < 3; n++) {
    assert.equal(b.loadPage(n).getLinks().length, 1);
    const [before, after] = [a, b].map((d) => d.loadPage(n).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false));
    const at = (650 * before.getStride()) + 450 * 3; // inside the picture
    assert.deepEqual([...after.getPixels().slice(at, at + 3)], [...before.getPixels().slice(at, at + 3)]);
  }
  assert.deepEqual(linesOf(out, 1).map((l) => l.text), linesOf(bytes, 1).map((l) => l.text));
});

test("text that no longer fits after replacing continues on a new page in the right place", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const name of ["one", "two"]) {
    const p = doc.addPage([400, 300]);
    p.drawText(`Page ${name} says word`, { x: 40, y: 250, size: 12, font });
    p.drawText(`The bottom of page ${name}`, { x: 40, y: 45, size: 12, font });
  }
  const bytes = await doc.save();

  const { bytes: out } = await replaceAll(bytes, await findAll(bytes, "word"), "a lot more than fits on just the one line it had before this edit was made to it, ".repeat(6));

  assert.equal(pageCount(out), 4);
  assert.ok(lineWith(out, "bottom of page one", 1));
  assert.ok(lineWith(out, "Page two says", 2));
  assert.ok(lineWith(out, "bottom of page two", 3));
});

test("a replacement that can't be typed is reported and the others still happen", async () => {
  const bytes = await page();

  const result = await replaceAll(bytes, await findAll(bytes, "Below"), "漢字");

  assert.equal(result.replaced, 0);
  assert.match(result.problems[0], /can't be typed/);
  assert.equal(result.bytes, bytes);
});

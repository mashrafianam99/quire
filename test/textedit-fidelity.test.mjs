// Edits that don't show: alignment, the PDF's own letters and spacing, and nothing else on the page touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PDFDocument, PDFName, StandardFonts, degrees, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import * as mupdf from "mupdf";
import { findParagraph, replaceParagraph } from "../src/textedit-pdf.js";
import { codesInCMap } from "../src/textedit-fonts.js";
import { inkChange, look } from "../scripts/edit-score.mjs";

const near = (a, b, tol = 0.5) => assert.ok(Math.abs(a - b) <= tol, `${a} is within ${tol} of ${b}`);
const LIBERATION = readFileSync("node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf");

/** Every line of page 1: {text, left, right, y (from the page's top), fonts}, spaces around it left out. */
function linesOf(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const out = [];
    let chars;
    doc.loadPage(0).toStructuredText("preserve-whitespace").walk({
      beginLine() { chars = []; },
      onChar(c, origin, font, size, q) { chars.push({ c, x: origin[0], y: origin[1], right: q[2], font: font.getName().replace(/^[A-Z]{6}\+/, "") }); },
      endLine() {
        const inked = chars.filter((ch) => ch.c.trim());
        if (inked.length) out.push({ text: chars.map((ch) => ch.c).join("").trim(), left: inked[0].x, right: inked.at(-1).right, y: inked[0].y, chars, fonts: [...new Set(inked.map((ch) => ch.font))] });
      },
    });
    return out;
  } finally {
    doc.destroy();
  }
}
const lineWith = (bytes, text) => linesOf(bytes).find((l) => l.text.includes(text)) ?? assert.fail(`no line with "${text}"`);

/** How much of the page's ink changed, 0 to 1. */
function pageChange(a, b) {
  const { ink, changed } = inkChange(look(a, 0), look(b, 0), [-Infinity, -Infinity, Infinity, Infinity]);
  return changed / ink;
}

/** A 600 pt wide page with body text from 72 to 528, plus whatever `draw(page, font, doc)` adds. */
async function pageWith(draw) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  const wide = "Body text that runs from margin to margin, so the page's text has a clear left and right";
  const size = (456 / font.widthOfTextAtSize(wide, 1));
  page.drawText(wide, { x: 72, y: 100, size, font });
  await draw(page, font, doc);
  return doc.save();
}
/** Width as drawn: pdf-lib's own measure of a string counts kerning that it doesn't draw. */
const widthOf = (font, text, size) => [...text].reduce((w, c) => w + font.widthOfTextAtSize(c, size), 0);
const centred = (page, font, text, y, size = 12) => page.drawText(text, { x: 300 - widthOf(font, text, size) / 2, y, size, font });

// ---------- alignment ----------

test("a centred line stays centred when it gets shorter or longer", async () => {
  const bytes = await pageWith((page, font) => centred(page, font, "A centred heading", 700));
  const para = findParagraph(bytes, 0, [300, 703]);
  assert.equal(para.layout.align, "center");

  for (const text of ["Short", "A centred heading that says quite a bit more"]) {
    const line = lineWith((await replaceParagraph(bytes, para, text)).bytes, text);
    near((line.left + line.right) / 2, 300);
  }
});

test("centred lines that wrap are one paragraph, and each new line is centred", async () => {
  const [first, second] = ["A long centred title that fills the whole width of the page and then", "carries on below"];
  const bytes = await pageWith((page, font) => { centred(page, font, first, 700, 15); centred(page, font, second, 682, 15); });
  const para = findParagraph(bytes, 0, [300, 703]);
  assert.equal(para.lineCount, 2);
  assert.equal(para.text, `${first} ${second}`);

  const { bytes: out } = await replaceParagraph(bytes, para, `${first} ${second} with more words`);

  for (const l of linesOf(out).filter((l) => l.y < 200)) near((l.left + l.right) / 2, 300);
});

test("centred lines that end early on purpose stay separate", async () => {
  const bytes = await pageWith((page, font) => { centred(page, font, "Ada Lovelace", 700); centred(page, font, "ada@example.org", 685); });

  assert.equal(findParagraph(bytes, 0, [300, 703]).text, "Ada Lovelace");
});

test("text centred in a box is centred on the box, not the page", async () => {
  const bytes = await pageWith((page, font) => {
    page.drawRectangle({ x: 100, y: 690, width: 120, height: 30, color: rgb(0.8, 0.9, 1) });
    page.drawText("Total", { x: 160 - font.widthOfTextAtSize("Total", 12) / 2, y: 700, size: 12, font });
  });

  const { bytes: out } = await replaceParagraph(bytes, findParagraph(bytes, 0, [160, 703]), "Grand total");

  const line = lineWith(out, "Grand total");
  near((line.left + line.right) / 2, 160);
});

test("right-aligned figures keep their right edge", async () => {
  const bytes = await pageWith((page, font) => ["1,250.00", "75.50", "9.99"].forEach((t, i) =>
    page.drawText(t, { x: 450 - widthOf(font, t, 12), y: 700 - i * 30, size: 12, font })));

  const para = findParagraph(bytes, 0, [445, 673]);
  const { bytes: out } = await replaceParagraph(bytes, para, "12,375.50");

  assert.equal(para.layout.align, "right");
  near(lineWith(out, "12,375.50").right, 450);
});

test("figures of nearly the same width, one under the other, aren't taken for a paragraph", async () => {
  const bytes = await pageWith((page, font) => ["1,250.00", "75.50", "9.99"].forEach((t, i) =>
    page.drawText(t, { x: 500 - widthOf(font, t, 14), y: 520 - i * 24, size: 14, font })));

  const para = findParagraph(bytes, 0, [495, 499]);

  assert.equal(para.text, "75.50");
  assert.equal(para.layout.align, "right");
});

test("a justified paragraph stays justified, except its last line", async () => {
  const lines = ["Every line of this paragraph but the last one ends at", "the same right edge because the spaces between words", "were stretched to fill it, as they are in many printed", "books."];
  const bytes = await pageWith((page, font) => lines.forEach((text, i) => {
    const words = text.split(" ");
    const extra = i < lines.length - 1 ? (456 - widthOf(font, text, 16)) / (words.length - 1) : 0;
    let x = 72;
    for (const w of words) { page.drawText(`${w} `, { x, y: 700 - i * 20, size: 16, font }); x += widthOf(font, `${w} `, 16) + extra; }
  }));
  const para = findParagraph(bytes, 0, [80, 703]);
  assert.equal(para.layout.align, "justify");

  const { bytes: out } = await replaceParagraph(bytes, para, para.text.replace("Every line", "Each and every single line"));

  const written = linesOf(out).filter((l) => l.y < 200);
  assert.ok(written.length >= 4);
  for (const l of written.slice(0, -1)) near(l.right, 528);
  assert.ok(written.at(-1).right < 500);
});

test("left-aligned text is still found as left-aligned", async () => {
  const bytes = await pageWith((page, font) => {
    ["Name: Ada", "City: London", "Year: 1843"].forEach((t, i) => page.drawText(t, { x: 72, y: 700 - i * 40, size: 12, font }));
  });

  assert.equal(findParagraph(bytes, 0, [80, 663]).layout.align, "left");
});

// ---------- the PDF's own letters ----------

/** Text in an embedded font as most PDFs have it: a subset, with ligatures. */
async function subsetPdf(draw) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(LIBERATION, { subset: true, features: { liga: true } });
  await draw(doc.addPage([600, 800]), font, doc);
  return doc.save();
}

test("rewriting a paragraph unchanged leaves the page's pixels as they were", async () => {
  const bytes = await subsetPdf((page, font) => {
    page.drawText("The first office file was filed; AVATAR To. We flew", { x: 72, y: 700, size: 12, font });
    page.drawText("five offices away.", { x: 72, y: 685, size: 12, font });
  });
  const para = findParagraph(bytes, 0, [100, 703]);

  const { bytes: out } = await replaceParagraph(bytes, para, para.runs);

  assert.ok(pageChange(bytes, out) < 0.01, `changed ${pageChange(bytes, out)}`);
});

test("ligatures are neither doubled nor mistaken for single letters", async () => {
  const bytes = await subsetPdf((page, font) => page.drawText("The office filed five flat files for four fine folk", { x: 72, y: 700, size: 12, font }));
  const para = findParagraph(bytes, 0, [100, 703]);

  const { bytes: out } = await replaceParagraph(bytes, para, "Four office folk filed for five fine flat files");

  assert.equal(linesOf(out)[0].text, "Four office folk filed for five fine flat files");
});

test("an edit adds no second copy of the font to the file", async () => {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.addPage([600, 800]).drawText("Plain words in an embedded font", { x: 72, y: 700, size: 12, font: await doc.embedFont(LIBERATION, { subset: false }) });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [100, 703]);

  const result = await replaceParagraph(bytes, para, "Plain words in an odd embedded font");

  assert.equal(result.usedOwnFont, true);
  assert.ok(result.bytes.length < bytes.length * 1.1, `${bytes.length} -> ${result.bytes.length}`);
});

test("text that an earlier edit moved keeps its font when it's edited too", async () => {
  const bytes = await subsetPdf((page, font) => {
    page.drawText("This paragraph is going to grow", { x: 72, y: 700, size: 12, font });
    page.drawText("This other paragraph moves down", { x: 72, y: 640, size: 12, font });
  });
  const long = "This paragraph is going to grow ".repeat(6).trim();
  const moved = await replaceParagraph(bytes, findParagraph(bytes, 0, [100, 703]), long);
  assert.ok(moved.pushed > 0);
  const { y } = lineWith(moved.bytes, "This other");

  const result = await replaceParagraph(moved.bytes, findParagraph(moved.bytes, 0, [100, 800 - y + 3]), "This other paragraph is moving down");

  assert.equal(result.usedOwnFont, true);
  assert.deepEqual(lineWith(result.bytes, "This other").fonts.map((f) => f.replace(/-\d+$/, "")), ["LiberationSans"]);
});

/** "▶ Play": a drawn icon from a Type 3 font, then a word in Helvetica. */
async function iconPdf() {
  const doc = await PDFDocument.create();
  const { context } = doc;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  const cmap = "/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <00> <ff> endcodespacerange 1 beginbfchar <41> <25b6> endbfchar endcmap end";
  const icon = context.register(context.obj({
    Type: "Font", Subtype: "Type3", FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    CharProcs: { play: context.register(context.flateStream("1000 0 0 0 1000 1000 d1 100 0 m 900 400 l 100 800 l f")) },
    Encoding: { Type: "Encoding", Differences: [0x41, "play"] }, FirstChar: 0x41, LastChar: 0x41, Widths: [1000],
    Resources: {}, ToUnicode: context.register(context.flateStream(cmap)),
  }));
  page.node.setFontDictionary(PDFName.of("Icon"), icon);
  page.node.addContentStream(context.register(context.flateStream("BT /Icon 12 Tf 72 700 Td (A) Tj ET")));
  page.drawText(" Play the film", { x: 84, y: 700, size: 12, font });
  return doc.save();
}

test("a paragraph with an icon from a drawn (Type 3) font can be edited, and keeps the icon", async () => {
  const bytes = await iconPdf();
  const para = findParagraph(bytes, 0, [100, 703]);
  assert.equal(para.text, "▶ Play the film");
  const runs = para.runs.map((r) => ({ ...r, text: r.text.replace("film", "whole film") }));

  const { bytes: out } = await replaceParagraph(bytes, para, runs);

  assert.equal(linesOf(out)[0].text, "▶ Play the whole film");
  assert.match(linesOf(out)[0].chars[0].font, /Type3/);
});

test("a raised letter stays raised, and letter spacing stays as wide", async () => {
  const bytes = await pageWith((page, font) => {
    page.drawText("Area in m", { x: 72, y: 700, size: 12, font });
    page.drawText("2", { x: 72 + font.widthOfTextAtSize("Area in m", 12), y: 703, size: 8, font });
    let x = 72;
    for (const c of "SPACED") { page.drawText(c, { x, y: 600, size: 12, font }); x += font.widthOfTextAtSize(c, 12) + 1.2; }
  });

  const area = findParagraph(bytes, 0, [100, 703]);
  const raised = await replaceParagraph(bytes, area, area.runs.map((r) => ({ ...r, text: r.text.replace("Area", "The area") })));
  const line = lineWith(raised.bytes, "The area in m2");
  const m = line.chars.findLast((ch) => ch.c === "m");
  near(line.chars.at(-1).y, m.y - 3, 0.1);

  const spaced = findParagraph(bytes, 0, [75, 603]);
  near(spaced.styles[0].spacing.track, 0.1, 0.01);
  const { chars } = lineWith((await replaceParagraph(bytes, spaced, "SPACED CAPS")).bytes, "SPACED CAPS");
  near(chars.at(-2).right + 1.2, chars.at(-1).x, 0.1); // the new letters are spaced too
});

test("lines an edit doesn't touch keep their own line breaks", async () => {
  // the first line broke early (a narrower column once), so wrapping afresh would pull "words" up
  const bytes = await pageWith((page, font) => {
    page.drawText("A first line that ends before extraordinarily", { x: 72, y: 700, size: 12, font });
    page.drawText("long words continue here", { x: 72, y: 685, size: 12, font });
    page.drawText("Another line, so the column is about as wide as", { x: 72, y: 600, size: 12, font });
  });
  const para = findParagraph(bytes, 0, [100, 703]);
  assert.equal(para.lineCount, 1 + Number(para.text.includes("long words")));

  const { bytes: out } = await replaceParagraph(bytes, para, `${para.text} and end`);

  assert.ok(lineWith(out, "A first line that ends before extraordinarily"));
});

// ---------- the rest of the page ----------

test("pictures on the page keep their data", async () => {
  const pixel = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8Dwn4EIAAAt/wJ/nYz2gQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
  const bytes = await subsetPdf(async (page, font, doc) => {
    page.drawImage(await doc.embedPng(pixel), { x: 300, y: 300, width: 200, height: 200 });
    page.drawText("A caption far from the picture", { x: 72, y: 700, size: 12, font });
  });
  const para = findParagraph(bytes, 0, [100, 703]);

  const { bytes: out } = await replaceParagraph(bytes, para, para.runs);

  assert.ok(pageChange(bytes, out) < 0.01, "the picture is still drawn");
});

test("text running off the page's edge doesn't hang the editor", async () => {
  const bytes = await pageWith((page, font) => {
    page.drawText("Click here", { x: 200, y: 700, size: 12, font });
    page.drawText("Left column", { x: 72, y: 650, size: 12, font });
    page.drawText("This line starts off the page and passes under everything above it, on and on and on, to its other edge and beyond", { x: -30, y: 640, size: 12, font });
  });

  assert.equal(findParagraph(bytes, 0, [210, 703]).text, "Click here");
});

test("a column of equally wide values isn't taken for justified text", async () => {
  const bytes = await pageWith((page, font) => ["1,250.00", "3,475.50", "9,999.00", "2,000.00"].forEach((t, i) =>
    page.drawText(t, { x: 72, y: 700 - i * 30, size: 12, font })));

  const result = await replaceParagraph(bytes, findParagraph(bytes, 0, [80, 673]), "3,475.50 EUR");

  assert.equal(result.lines, 1);
});

test("on a page turned on its side, all of the old line goes", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  page.setRotation(degrees(90));
  page.drawText("Rotated words live here", { x: 100, y: 400, size: 14, font: await doc.embedFont(StandardFonts.Helvetica) });
  const bytes = await doc.save();

  const { bytes: out } = await replaceParagraph(bytes, findParagraph(bytes, 0, [150, 404]), "New");

  assert.deepEqual(linesOf(out).map((l) => l.text), ["New"]);
});

test("a pasted tab becomes a space", async () => {
  const bytes = await pageWith((page, font) => page.drawText("One two", { x: 72, y: 700, size: 12, font }));

  const { bytes: out } = await replaceParagraph(bytes, findParagraph(bytes, 0, [80, 703]), "One\ttwo three");

  assert.ok(lineWith(out, "One two three"));
});

test("a ToUnicode map with endless ranges doesn't freeze the editor", () => {
  const cmap = `1 beginbfrange ${"<0000> <ffff> <0000> ".repeat(2000)} endbfrange`;
  const started = performance.now();

  assert.ok(codesInCMap(cmap, new Set("a")).length <= 4);
  assert.ok(performance.now() - started < 2000);
});

test("reads single codes, ranges and lists from a ToUnicode map", () => {
  const cmap = `2 beginbfchar <0003> <0020> <0010> <00660069> endbfchar
    2 beginbfrange <0024> <0026> <0041> <0030> <0031> [<0078> <0079>] endbfrange`;

  assert.deepEqual(codesInCMap(cmap, new Set(" fiBCy")), [["0003", " "], ["0010", "fi"], ["0025", "B"], ["0026", "C"], ["0031", "y"]]);
});

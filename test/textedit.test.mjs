import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PDFDocument, StandardFonts, rgb, degrees } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import * as mupdf from "mupdf";
import { findParagraph, paragraphsOn, replaceParagraph, wrapText } from "../src/textedit-pdf.js";
import { shownOn } from "./tables.mjs";

const near = (a, b, tol = 1) => Math.abs(a - b) < tol;

async function samplePdf({ rotate = 0 } = {}) {
  const doc = await PDFDocument.create();
  const times = await doc.embedFont(StandardFonts.TimesRoman);
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.setRotation(degrees(rotate));
  page.drawText("Hello wonderful world", { x: 72, y: 700, size: 18, font: times, color: rgb(0.8, 0.1, 0.1) });
  page.drawText("Second line stays", { x: 72, y: 660, size: 12, font: helv });
  return doc.save();
}

/** Every line of a page (default page 1) as {text, x (left), y (baseline), right, font}, in PDF user space. */
function linesOf(bytes, pageIndex = 0) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const page = doc.loadPage(pageIndex);
    const toUser = mupdf.Matrix.invert(page.getTransform());
    const out = [];
    let cur;
    page.toStructuredText("preserve-whitespace").walk({
      beginLine() { cur = { text: "", fonts: new Set() }; },
      onChar(c, origin, font, size, quad) {
        if (!cur.text) {
          const [a, b, , , e, f] = toUser;
          cur.x = origin[0] * a + origin[1] * toUser[2] + e;
          cur.y = origin[0] * b + origin[1] * toUser[3] + f;
        }
        cur.text += c;
        cur.right = Math.max(cur.right ?? -Infinity, quad[2]);
        cur.fonts.add(font.getName());
      },
      endLine() { out.push(cur); },
    });
    return out;
  } finally {
    doc.destroy();
  }
}

function rawText(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try { return Buffer.from(doc.asPDF().saveToBuffer("decompress").asUint8Array()).toString("latin1"); }
  finally { doc.destroy(); }
}

// ---------- single lines ----------

test("finds the clicked line with its style and caret position", async () => {
  const para = findParagraph(await samplePdf(), 0, [130, 705]); // inside "wonderful"

  assert.equal(para.text, "Hello wonderful world");
  assert.equal(para.lineCount, 1);
  assert.ok(near(para.size, 18, 0.5));
  assert.equal(para.font.family, "serif");
  assert.ok(para.color[0] > 0.7 && para.color[1] < 0.2);
  assert.ok(para.caret > 6 && para.caret < 15, `caret ${para.caret} should be inside "wonderful"`);
});

test("returns null where there is no text", async () => {
  assert.equal(findParagraph(await samplePdf(), 0, [400, 300]), null);
});

for (const rotate of [0, 90]) {
  test(`replaces only that line, in place (page rotated ${rotate}°)`, async () => {
    const original = await samplePdf({ rotate });
    const para = findParagraph(original, 0, [130, 705]);

    const { bytes } = await replaceParagraph(original, para, "Hello brave new world");

    const lines = linesOf(bytes);
    const edited = lines.find((l) => l.text.startsWith("Hello"));
    assert.equal(edited.text, "Hello brave new world");
    assert.ok(near(edited.x, 72) && near(edited.y, 700), `at ${edited.x},${edited.y}`);
    assert.ok(lines.some((l) => l.text === "Second line stays"));
    assert.doesNotMatch(rawText(bytes), /wonderful/);
  });
}

test("rejects characters no available font can draw", async () => {
  const original = await samplePdf();
  const para = findParagraph(original, 0, [130, 705]);
  await assert.rejects(() => replaceParagraph(original, para, "Hello 世界"), /can't be typed here yet: 世界/);
});

test("judges the font by its name, not MuPDF's serif flag", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  page.drawText("Bold heading", { x: 72, y: 700, size: 18, font: await doc.embedFont(StandardFonts.HelveticaBold) });
  page.drawText("code line", { x: 72, y: 660, size: 12, font: await doc.embedFont(StandardFonts.Courier) });
  const bytes = await doc.save();

  const heading = findParagraph(bytes, 0, [100, 705]);
  assert.equal(heading.font.family, "sans");
  assert.equal(heading.font.bold, true);
  assert.equal(findParagraph(bytes, 0, [90, 663]).font.family, "mono");
});

// ---------- paragraphs ----------

const BODY = "Quire edits real PDF text. Click any line of a paragraph and the whole paragraph "
  + "opens for editing, then it is wrapped again to fit the column it came from.";
const ITEM = "• First item that is long enough to wrap onto a second line of the column, like real lists do.";
const COLUMN = 300;

/** A heading, a wrapped paragraph, a short paragraph, and a wrapped list item, like a word processor lays them out. */
async function paragraphPdf({ nextGap = 40, sideNote = false } = {}) {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([600, 800]);
  const width = (t) => helv.widthOfTextAtSize(t, 12);
  page.drawText("A bold heading", { x: 72, y: 720, size: 16, font: bold });
  const body = wrapText(BODY, () => COLUMN, width);
  body.forEach((t, i) => page.drawText(t, { x: 72, y: 690 - i * 15, size: 12, font: helv }));
  const nextY = 690 - (body.length - 1) * 15 - nextGap;
  page.drawText("Short closing line.", { x: 72, y: nextY, size: 12, font: helv });
  page.drawText("Next paragraph.", { x: 72, y: nextY - 15, size: 12, font: helv });
  const item = wrapText(ITEM, (i) => (i ? COLUMN - 10 : COLUMN), width);
  item.forEach((t, i) => page.drawText(t, { x: i ? 82 : 72, y: nextY - 45 - i * 15, size: 12, font: helv }));
  if (sideNote) page.drawText("Side column.", { x: 420, y: 600, size: 12, font: helv });
  return { bytes: await doc.save(), body, item, nextY };
}

test("groups a paragraph's lines, without the heading or the next paragraph", async () => {
  const { bytes, body } = await paragraphPdf();
  assert.ok(body.length >= 3);
  const para = findParagraph(bytes, 0, [150, 678]); // second line

  assert.equal(para.lineCount, body.length);
  assert.equal(para.text, BODY);
  assert.ok(para.caret > body[0].length && para.caret < body[0].length + 1 + body[1].length, `caret ${para.caret}`);
});

test("a short line ends its paragraph even when the next line is equally spaced", async () => {
  const { bytes, nextY } = await paragraphPdf();
  assert.equal(findParagraph(bytes, 0, [90, nextY + 3]).text, "Short closing line.");
  assert.equal(findParagraph(bytes, 0, [90, nextY - 12]).text, "Next paragraph.");
});

test("a list item is its own paragraph, with its hanging line", async () => {
  const { bytes, item, nextY } = await paragraphPdf();
  const para = findParagraph(bytes, 0, [150, nextY - 45 - 15 + 3]); // the item's second line

  assert.equal(para.text, ITEM);
  assert.equal(para.lineCount, item.length);
});

test("re-wraps the edited paragraph inside its column and leaves the rest alone", async () => {
  const { bytes } = await paragraphPdf({ nextGap: 80 });
  const para = findParagraph(bytes, 0, [150, 678]);
  const longer = para.text.replace("real PDF text.", "real PDF text, including long sentences that need several more words.");
  const before = para.lineCount;

  const result = await replaceParagraph(bytes, para, longer);

  assert.ok(result.lines > before, `wrapped into ${result.lines} lines`);
  assert.equal(result.overflows, false);
  const lines = linesOf(result.bytes);
  const body = lines.filter((l) => l.y < 700 && l.y > 690 - result.lines * 15);
  assert.equal(body.map((l) => l.text.trim()).join(" "), longer);
  for (const [i, l] of body.entries()) {
    assert.ok(near(l.x, 72), `line ${i} starts at ${l.x}`);
    assert.ok(near(l.y, 690 - i * 15, 0.5), `line ${i} baseline ${l.y}`);
    assert.ok(l.right < 72 + COLUMN + 1, `line ${i} ends at ${l.right}`);
  }
  assert.ok(lines.some((l) => l.text === "A bold heading"));
  assert.ok(lines.some((l) => l.text === "Short closing line."));
});

test("pushes the content below down when the paragraph grows, and leaves other columns alone", async () => {
  const { bytes, nextY } = await paragraphPdf({ nextGap: 20, sideNote: true });
  const para = findParagraph(bytes, 0, [150, 678]);
  const longer = `${para.text} ${para.text}`;

  const result = await replaceParagraph(bytes, para, longer, { allowOverflow: false });

  assert.ok(result.bytes, "placed without asking");
  assert.equal(result.overflows, false);
  const added = result.lines - para.lineCount;
  assert.ok(near(result.pushed, added * 15, 0.5), `pushed ${result.pushed}`);
  const lines = linesOf(result.bytes);
  const closing = lines.filter((l) => l.text.trim() === "Short closing line.");
  assert.equal(closing.length, 1, "moved, not copied");
  assert.ok(near(closing[0].y, nextY - result.pushed, 0.5), `closing line at ${closing[0].y}`);
  assert.ok(lines.some((l) => l.text.startsWith("•") && near(l.y, nextY - 45 - result.pushed, 0.5)), "list moved too");
  assert.ok(lines.some((l) => l.text === "A bold heading" && near(l.y, 720, 0.5)), "heading above stays");
  const side = lines.filter((l) => l.text.trim() === "Side column.");
  assert.equal(side.length, 1);
  assert.ok(near(side[0].y, 600, 0.5) && near(side[0].x, 420), "the other column stays put");
});

test("a line or a box under a paragraph moves with it, also when there's nothing else below", async () => {
  const drawn = [["a line", { x: 60, y: 672, width: 400, height: 1 }], ["an empty box", { x: 60, y: 590, width: 400, height: 80 }]];
  for (const [what, shape] of drawn) {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);
    ["Sign here to say that all of this is just as you", "wanted it to be, and nothing was left out."].forEach((text, i) => page.drawText(text, { x: 60, y: 700 - i * 14, size: 11, font }));
    page.drawRectangle({ ...shape, color: rgb(0.7, 0.7, 0.7) });
    const bytes = await doc.save();
    const [para] = paragraphsOn(bytes, 0);
    const topOf = (pdf) => shownOn(pdf).find(([shown]) => shown === "drawing")[2];

    const longer = await replaceParagraph(bytes, para, `${para.text} ${para.text}`, { allowOverflow: false });
    assert.ok(longer.lines > 2 && near(topOf(longer.bytes) - topOf(bytes), (longer.lines - 2) * 14, 0.5), `${what} goes ${topOf(longer.bytes) - topOf(bytes)} pt down`);
    const shorter = await replaceParagraph(bytes, para, "Sign here.", { allowOverflow: false });
    assert.ok(near(topOf(bytes) - topOf(shorter.bytes), 14, 0.5), `${what} goes ${topOf(bytes) - topOf(shorter.bytes)} pt up`);
  }
});

test("pulls the content below up when the paragraph shrinks, and leaves other columns alone", async () => {
  const { bytes, nextY } = await paragraphPdf({ nextGap: 20, sideNote: true });
  const para = findParagraph(bytes, 0, [150, 678]);

  const result = await replaceParagraph(bytes, para, "Quire edits real PDF text.");

  assert.equal(result.lines, 1);
  assert.ok(near(result.pulled, (para.lineCount - 1) * 15, 0.5), `pulled ${result.pulled}`);
  assert.equal(result.pushed, 0);
  const lines = linesOf(result.bytes);
  const closing = lines.filter((l) => l.text.trim() === "Short closing line.");
  assert.equal(closing.length, 1, "moved, not copied");
  assert.ok(near(closing[0].y, nextY + result.pulled, 0.5), `closing line at ${closing[0].y}`);
  assert.ok(lines.some((l) => l.text.startsWith("•") && near(l.y, nextY - 45 + result.pulled, 0.5)), "list moved too");
  assert.ok(lines.some((l) => l.text === "A bold heading" && near(l.y, 720, 0.5)), "heading above stays");
  const side = lines.filter((l) => l.text.trim() === "Side column.");
  assert.equal(side.length, 1);
  assert.ok(near(side[0].y, 600, 0.5) && near(side[0].x, 420), "the other column stays put");
});

const DOT_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

test("doesn't pull content up into a figure standing beside the paragraph", async () => {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  const body = wrapText(BODY, () => COLUMN, (t) => helv.widthOfTextAtSize(t, 12));
  body.forEach((t, i) => page.drawText(t, { x: 72, y: 690 - i * 15, size: 12, font: helv }));
  const last = 690 - (body.length - 1) * 15;
  page.drawImage(await doc.embedPng(DOT_PNG), { x: 470, y: last - 4, width: 60, height: 40 });
  page.drawText("Below the paragraph, and as wide as that and the figure beside it are together.", { x: 72, y: last - 30, size: 12, font: helv });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [150, 678]);

  const result = await replaceParagraph(bytes, para, "Quire edits real PDF text.");

  assert.ok(linesOf(result.bytes).some((l) => l.text.trim().startsWith("Below the paragraph") && near(l.y, last - 30, 2)), "it went up no further than under the figure");
});

test("a running footer stays where it is; content is pushed down only as far as the footer", async () => {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  const width = (t) => helv.widthOfTextAtSize(t, 12);
  wrapText(BODY, () => COLUMN, width).forEach((t, i) => page.drawText(t, { x: 72, y: 120 - i * 15, size: 12, font: helv }));
  page.drawText("Last body line.", { x: 72, y: 70, size: 12, font: helv }); // room for one more line above the footer
  page.drawText("Prepared by someone", { x: 50, y: 20, size: 9, font: helv });
  page.drawText("Page 1 of 9", { x: 500, y: 20, size: 9, font: helv });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [150, 123]);

  let oneLineMore = para.text;
  while (wrapText(oneLineMore, () => COLUMN, width).length === para.lineCount) oneLineMore += " More words.";
  const grown = await replaceParagraph(bytes, para, oneLineMore, { allowOverflow: false });
  assert.ok(grown.pushed > 0, "pushed above the footer");
  const lines = linesOf(grown.bytes);
  for (const footer of ["Prepared by someone", "Page 1 of 9"]) {
    const found = lines.filter((l) => l.text.trim() === footer);
    assert.equal(found.length, 1, `${footer} once`);
    assert.ok(near(found[0].y, 20, 0.5), `${footer} stays at ${found[0].y}`);
  }
  assert.ok(lines.some((l) => l.text.trim() === "Last body line." && near(l.y, 70 - grown.pushed, 0.5)));

  const tooMuch = await replaceParagraph(bytes, para, `${para.text} ${para.text}`, { allowOverflow: false });
  assert.equal(tooMuch.newPage, 1, "what doesn't fit above the footer continues on a new page");
  for (const footer of ["Prepared by someone", "Page 1 of 9"]) {
    assert.ok(linesOf(tooMuch.bytes).some((l) => l.text.trim() === footer && near(l.y, 20, 0.5)), `${footer} stays on page 1`);
    assert.ok(!linesOf(tooMuch.bytes, 1).some((l) => l.text.trim() === footer), `${footer} isn't copied`);
  }
});

// ---------- flowing onto a new page ----------

/** A page with a heading at the top, a paragraph low down, three short lines under it and a footer. */
async function nearBottomPdf() {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  const width = (t) => helv.widthOfTextAtSize(t, 12);
  page.drawText("Heading at the top", { x: 72, y: 740, size: 16, font: helv });
  const body = wrapText(BODY, () => COLUMN, width);
  const top = 150 + (body.length - 1) * 15;
  body.forEach((t, i) => page.drawText(t, { x: 72, y: top - i * 15, size: 12, font: helv }));
  ["Line A under it.", "Line B under it.", "Line C under it."].forEach((t, i) => page.drawText(t, { x: 72, y: 120 - i * 20, size: 12, font: helv }));
  page.drawText("Page 1 of 9", { x: 500, y: 20, size: 9, font: helv });
  return { bytes: await doc.save(), top, width };
}

const textOf = (bytes, pageIndex) => linesOf(bytes, pageIndex).map((l) => l.text.trim());

test("content pushed past the bottom continues on a new page after this one, in order and once", async () => {
  const { bytes, top, width } = await nearBottomPdf();
  const para = findParagraph(bytes, 0, [150, top + 3]);
  let longer = para.text;
  while (wrapText(longer, () => COLUMN, width).length < para.lineCount + 4) longer += " More words here."; // B and C no longer fit

  const result = await replaceParagraph(bytes, para, longer, { allowOverflow: false });

  assert.ok(result.bytes, "placed without asking");
  assert.equal(result.newPage, 1);
  assert.equal((await PDFDocument.load(result.bytes)).getPageCount(), 2);
  const [first, second] = [linesOf(result.bytes), linesOf(result.bytes, 1)];
  const grown = (result.lines - para.lineCount) * 15;
  assert.ok(first.some((l) => l.text.trim() === "Line A under it." && near(l.y, 120 - grown, 0.5)), "A fits, moved down");
  const b = second.find((l) => l.text.trim() === "Line B under it.");
  const c = second.find((l) => l.text.trim() === "Line C under it.");
  assert.ok(b && c, "B and C continue on the new page");
  assert.ok(near(b.y - c.y, 20, 0.5), "keeping their spacing");
  assert.ok(b.y > 700, `starting at the page's top margin (y ${b.y})`);
  for (const t of ["Line A under it.", "Line B under it.", "Line C under it.", "Heading at the top", "Page 1 of 9"]) {
    assert.equal([...textOf(result.bytes, 0), ...textOf(result.bytes, 1)].filter((x) => x === t).length, 1, `${t} once`);
  }
  assert.ok(textOf(result.bytes, 0).includes("Page 1 of 9"), "the footer stays on its page");
});

test("a paragraph too long for the page continues on the new page, followed by what was below it", async () => {
  const { bytes, top, width } = await nearBottomPdf();
  const para = findParagraph(bytes, 0, [150, top + 3]);
  let longer = para.text;
  while (wrapText(longer, () => COLUMN, width).length < para.lineCount + 12) longer += " More words here.";

  const result = await replaceParagraph(bytes, para, longer, { allowOverflow: false });

  assert.equal(result.newPage, 1);
  const [first, second] = [linesOf(result.bytes), linesOf(result.bytes, 1)];
  const onFirst = first.filter((l) => l.y > 30 && l.y <= top).map((l) => l.text.trim());
  const onSecond = second.filter((l) => !/^Line [ABC]/.test(l.text.trim())).map((l) => l.text.trim());
  assert.ok(onSecond.length > 0, "some of the paragraph moved over");
  assert.equal([...onFirst, ...onSecond].join(" ").replace(/\s+/g, " "), longer.replace(/\s+/g, " "), "the whole text, once, in order");
  assert.ok(!first.some((l) => l.y < 30 && l.text.trim() !== "Page 1 of 9"), "nothing runs into the footer");
  const lastOfPara = Math.min(...second.filter((l) => !/^Line [ABC]/.test(l.text.trim())).map((l) => l.y));
  const a = second.find((l) => l.text.trim() === "Line A under it.");
  assert.ok(a && a.y < lastOfPara, "the lines below follow the paragraph");
  assert.ok(second.some((l) => l.text.trim() === "Line C under it."));
});

test("still refuses inside a box at the bottom of the page (a box isn't split), unless told to place it anyway", async () => {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  const width = (t) => helv.widthOfTextAtSize(t, 12);
  const body = wrapText(BODY, () => COLUMN, width);
  const top = 50 + (body.length - 1) * 15; // last line 30pt above the page edge
  page.drawRectangle({ x: 60, y: 40, width: 480, height: top - 40 + 20, color: rgb(0.85, 0.92, 1) });
  body.forEach((t, i) => page.drawText(t, { x: 72, y: top - i * 15, size: 12, font: helv }));
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [150, top + 3]);
  const longer = Array(4).fill(para.text).join(" "); // well past the page edge

  const refused = await replaceParagraph(bytes, para, longer, { allowOverflow: false });
  assert.equal(refused.bytes, null);
  assert.ok(refused.overflowLines >= 1, `${refused.overflowLines} lines too many`);

  const forced = await replaceParagraph(bytes, para, longer);
  assert.equal(forced.overflows, true);
  assert.equal(forced.pushed, 0);
  assert.ok(forced.bytes);
});

test("wrapText keeps hard line breaks and never splits a word", () => {
  const lines = wrapText("aaa bbb ccc\nddd", () => 7, (s) => s.length);
  assert.deepEqual(lines, ["aaa bbb", "ccc", "ddd"]);
});

// ---------- the document's own font ----------

async function embeddedFontPdf({ subset }) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const ttf = readFileSync("node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf");
  const font = await doc.embedFont(ttf, { subset });
  doc.addPage([600, 800]).drawText("Lots of letters here", { x: 72, y: 700, size: 14, font });
  return doc.save();
}

test("writes new text in the paragraph's own embedded font", async () => {
  const bytes = await embeddedFontPdf({ subset: false });
  const para = findParagraph(bytes, 0, [100, 704]);

  const result = await replaceParagraph(bytes, para, "Lots of letters here, plus QZ");

  assert.equal(result.usedOwnFont, true);
  assert.deepEqual(result.fallbackChars, []);
  const line = linesOf(result.bytes).find((l) => l.text.startsWith("Lots"));
  assert.equal(line.text, "Lots of letters here, plus QZ");
  assert.deepEqual([...line.fonts].map((n) => n.replace(/-\d+$/, "")), ["LiberationSans"]);
});

test("reuses a font that has no character map, by its own codes, and only borrows letters it lacks", async () => {
  const bytes = await embeddedFontPdf({ subset: true }); // pdf-lib subsets drop the cmap
  const para = findParagraph(bytes, 0, [100, 704]);

  const result = await replaceParagraph(bytes, para, "Lots of other letters here!");

  assert.equal(result.usedOwnFont, true);
  assert.deepEqual(result.fallbackChars, ["!"]);
  const line = linesOf(result.bytes).find((l) => l.text.startsWith("Lots"));
  assert.equal(line.text, "Lots of other letters here!");
  assert.equal(fontsOfWord(result.bytes, "other").join(), "LiberationSans");
});

// ---------- bold and italic inside a paragraph ----------

const liberation = (style) => readFileSync(`node_modules/pdfjs-dist/standard_fonts/LiberationSans-${style}.ttf`);

/** Each character of page 1 with its font name, in reading order. */
function charsOf(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const out = [];
    doc.loadPage(0).toStructuredText().walk({ onChar(c, o, font) { out.push({ c, font: font.getName() }); } });
    return out;
  } finally {
    doc.destroy();
  }
}
/** The fonts used for the first occurrence of `word` on page 1. */
function fontsOfWord(bytes, word) {
  const chars = charsOf(bytes);
  const at = chars.map((ch) => ch.c).join("").indexOf(word);
  assert.ok(at >= 0, `"${word}" is on the page`);
  return [...new Set(chars.slice(at, at + word.length).map((ch) => ch.font.replace(/^[A-Z]{6}\+/, "").replace(/-\d+$/, "")))]; // subset tag, pdf-lib's suffix
}

/** Two lines, "Plain start **bold words** then *italic* end of the first line." / "**Bold** at the start of line two.", plus a bold heading. */
async function styledPdf() {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const [reg, bold, ital] = await Promise.all(["Regular", "Bold", "Italic"]
    .map((s) => doc.embedFont(liberation(s), { subset: false })));
  const page = doc.addPage([600, 800]);
  const draw = (y, pieces) => {
    let x = 72;
    for (const [text, font] of pieces) {
      page.drawText(text, { x, y, size: 12, font });
      x += font.widthOfTextAtSize(text, 12);
    }
  };
  draw(740, [["A heading", bold]]);
  draw(700, [["Plain start ", reg], ["bold words", bold], [" then ", reg], ["italic", ital], [" end of the first line that is long.", reg]]);
  draw(685, [["Bold", bold], [" at the start of line two.", reg]]);
  draw(640, [["Only regular text in this other paragraph.", reg]]);
  return doc.save();
}

test("finds the bold and italic runs of a paragraph, even when a line starts with a bold word", async () => {
  const para = findParagraph(await styledPdf(), 0, [100, 703]);

  assert.equal(para.lineCount, 2);
  const styled = para.runs.map((r) => [r.text, para.styles[r.style].font.bold, para.styles[r.style].font.italic]);
  assert.deepEqual(styled.filter(([, b, i]) => b || i).map(([t, b, i]) => [t.trim(), b, i]),
    [["bold words", true, false], ["italic", false, true], ["Bold", true, false]]);
  assert.equal(para.runs.map((r) => r.text).join(""), para.text);
});

/** The paragraphs of a page with these lines, each of [text, isBold] pieces, in a column as wide as the longest. */
async function paragraphsOf(...lines) {
  const doc = await PDFDocument.create();
  const [regular, bold] = await Promise.all([StandardFonts.Helvetica, StandardFonts.HelveticaBold].map((name) => doc.embedFont(name)));
  const page = doc.addPage([600, 800]);
  lines.forEach((pieces, i) => {
    let x = 72;
    for (const [text, isBold] of pieces) {
      const font = isBold ? bold : regular;
      page.drawText(text, { x, y: 740 - i * 15, size: 12, font });
      x += font.widthOfTextAtSize(text, 12);
    }
  });
  return paragraphsOn(await doc.save(), 0).map((p) => p.text);
}

test("a paragraph goes on where most of its next line is bold", async () => {
  assert.deepEqual(await paragraphsOf([["This suits nearly all of the projects where the"]], [["requirements and the end product", true], [" are not"]], [["clear."]]),
    ["This suits nearly all of the projects where the requirements and the end product are not clear."]);
  assert.deepEqual(await paragraphsOf([["Looking at change, both the "], ["Observer and the", true]], [["Strategy and the Visitor patterns", true], [" help"]]),
    ["Looking at change, both the Observer and the Strategy and the Visitor patterns help"]);
});

test("a bold heading as wide as the text around it is still by itself", async () => {
  const lines = ["Text of the paragraph above that fills its line.", "Advantages of this for all the small projects", "Works well where all the requirements are clear."];
  assert.deepEqual(await paragraphsOf([[lines[0]]], [[lines[1], true]], [[lines[2]]]), lines);
  const [first, ...rest] = [lines[1], "Projects", " that are small have few requirements anyway"];
  assert.deepEqual(await paragraphsOf([[first, true]], [[rest[0], true], [rest[1]]]), [first, rest.join("")]);
});

test("an edited paragraph keeps its bold and italic words in their own fonts", async () => {
  const bytes = await styledPdf();
  const para = findParagraph(bytes, 0, [100, 703]);
  const runs = [...para.runs.slice(0, -1), { ...para.runs.at(-1), text: `${para.runs.at(-1).text} Added.` }];

  const result = await replaceParagraph(bytes, para, runs);

  assert.deepEqual(fontsOfWord(result.bytes, "bold words"), ["LiberationSans-Bold"]);
  assert.deepEqual(fontsOfWord(result.bytes, "italic"), ["LiberationSans-Italic"]);
  assert.deepEqual(fontsOfWord(result.bytes, "Plain start"), ["LiberationSans"]);
  assert.deepEqual(fontsOfWord(result.bytes, "Added."), ["LiberationSans"]);
});

test("making a word bold uses the page's own bold font, else a standard bold", async () => {
  const bytes = await styledPdf();
  const para = findParagraph(bytes, 0, [100, 643]); // only regular text
  const runs = [{ text: "Only ", style: 0 }, { text: "regular", style: 0, bold: true }, { text: " text in this other paragraph.", style: 0 }];
  const result = await replaceParagraph(bytes, para, runs);
  assert.deepEqual(fontsOfWord(result.bytes, "regular"), ["LiberationSans-Bold"], "bold font of the heading");
  assert.deepEqual(fontsOfWord(result.bytes, "Only"), ["LiberationSans"]);

  const plain = await samplePdf(); // Times only: no bold on the page
  const line = findParagraph(plain, 0, [130, 705]);
  const italic = await replaceParagraph(plain, line, [{ text: "Hello ", style: 0 }, { text: "wonderful", style: 0, italic: true }, { text: " world", style: 0 }]);
  assert.deepEqual(fontsOfWord(italic.bytes, "wonderful"), ["Times-Italic"]);
});

// ---------- decorations that grow and shrink with their paragraph ----------

const BOX_BOTTOM = 640;
/** A light-blue callout box (user y 640–700, a small margin under its text like real callouts) with a dark accent bar on its left, a "NOTE" label,
 * a two-line paragraph inside, and a heading below the box. No page background. */
async function calloutPdf() {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawRectangle({ x: 60, y: BOX_BOTTOM, width: 480, height: 700 - BOX_BOTTOM, color: rgb(0.85, 0.92, 1) });
  page.drawRectangle({ x: 60, y: BOX_BOTTOM, width: 4, height: 700 - BOX_BOTTOM, color: rgb(0, 0.3, 0.6) });
  page.drawText("NOTE", { x: 80, y: 685, size: 9, font: helv });
  page.drawText("Callouts hold a short paragraph that explains one idea in", { x: 80, y: 665, size: 12, font: helv });
  page.drawText("a few words, like this one.", { x: 80, y: 650, size: 12, font: helv });
  page.drawText("After the box", { x: 60, y: 570, size: 14, font: helv });
  return doc.save();
}

/** The colour of page 1 at user-space point (x, y), as 0–255 [r, g, b]. */
function colorAt(bytes, x, y) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const pix = doc.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false);
    const at = (Math.round((800 - y) * 2) * pix.getWidth() + Math.round(x * 2)) * 3;
    return [...pix.getPixels().slice(at, at + 3)];
  } finally {
    doc.destroy();
  }
}
const isFill = ([r, g, b]) => b > 240 && r > 200 && r < 230; // the box's light blue
const isBar = ([r, g, b]) => r < 30 && b > 130; // the accent bar's dark blue
const isWhite = (c) => c.every((v) => v > 245);

test("a box and accent bar around a paragraph grow with it, and what's below moves past them", async () => {
  const bytes = await calloutPdf();
  const para = findParagraph(bytes, 0, [150, 668]);
  const result = await replaceParagraph(bytes, para, `${para.text} It grows by two lines once this longer sentence is added at its end.`);

  const grown = result.pushed;
  assert.ok(grown > 0 && near(grown, (result.lines - para.lineCount) * 15, 0.5), `pushed ${grown}`);
  assert.ok(isFill(colorAt(result.bytes, 300, BOX_BOTTOM - grown + 5)), "fill reaches the new bottom");
  assert.ok(isWhite(colorAt(result.bytes, 300, BOX_BOTTOM - grown - 5)), "and stops there");
  for (const y of [690, 660, 645, BOX_BOTTOM, BOX_BOTTOM - grown + 3]) assert.ok(isBar(colorAt(result.bytes, 62, y)), `bar unbroken at ${y}`);
  assert.ok(isWhite(colorAt(result.bytes, 62, BOX_BOTTOM - grown - 5)), "bar ends with the box");
  assert.ok(isFill(colorAt(result.bytes, 300, 698)) && isWhite(colorAt(result.bytes, 300, 703)), "top stays put");
  const lines = linesOf(result.bytes);
  assert.equal(lines.filter((l) => l.text === "NOTE").length, 1, "the label is there once");
  assert.ok(lines.some((l) => l.text === "NOTE" && near(l.y, 685, 0.5)));
  assert.ok(lines.some((l) => l.text === "After the box" && near(l.y, 570 - grown, 0.5)), "heading moved below the box");
});

test("a box around a paragraph shrinks with it", async () => {
  const bytes = await calloutPdf();
  const para = findParagraph(bytes, 0, [150, 668]);
  const result = await replaceParagraph(bytes, para, "Callouts hold a short paragraph.");

  const pulled = result.pulled;
  assert.ok(near(pulled, 15, 0.5), `pulled ${pulled}`);
  assert.ok(isFill(colorAt(result.bytes, 300, BOX_BOTTOM + pulled + 5)), "fill down to the new bottom");
  assert.ok(isWhite(colorAt(result.bytes, 300, BOX_BOTTOM + pulled - 5)), "nothing of the box below it");
  assert.ok(isWhite(colorAt(result.bytes, 62, BOX_BOTTOM + pulled - 5)), "nor of the bar");
  assert.ok(isBar(colorAt(result.bytes, 62, 670)), "bar still there inside");
  const lines = linesOf(result.bytes);
  assert.ok(lines.some((l) => l.text === "After the box" && near(l.y, 570 + pulled, 0.5)), "heading moved up");
});

test("a card grows with its text, also when that's much narrower than the card; the card beside it stays", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  const draw = (text, x, y) => page.drawText(text, { x, y, size: 12, font });
  for (const [x, y] of [[60, 690], [310, 660]]) page.drawRectangle({ x, y, width: 230, height: 720 - y, color: rgb(0.85, 0.92, 1) });
  draw("A short text.", 72, 700);
  ["The card beside it", "has a few more lines", "than the first one."].forEach((t, i) => draw(t, 322, 700 - i * 15));
  draw("Under the left card.", 60, 610);
  draw("Under the right card.", 310, 610);
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [80, 703]);

  const result = await replaceParagraph(bytes, para, `${para.text}\nWith a line.\nAnd another.\nAnd more.\nAnd the last.`);

  assert.ok(near(result.pushed, 60, 1), `pushed ${result.pushed}`);
  assert.ok(isFill(colorAt(result.bytes, 280, 690 - 55)), "the card reaches down to under its text, over its whole width");
  assert.ok(isWhite(colorAt(result.bytes, 280, 690 - 65)));
  assert.ok(isWhite(colorAt(result.bytes, 320, 660 - 5)), "the card beside it stays as it was");
  const yOf = (text) => linesOf(result.bytes).find((l) => l.text.startsWith(text))?.y;
  assert.ok(near(yOf("Under the left"), 550, 1) && near(yOf("Under the right"), 610, 0.5), `${yOf("Under the left")} ${yOf("Under the right")}`);
});

test("a number in a small box beside a larger title grows without taking the title along", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawRectangle({ x: 60, y: 692, width: 28, height: 28, color: rgb(0.85, 0.92, 1) });
  page.drawText("2", { x: 68, y: 701, size: 14, font });
  page.drawText("Singleton", { x: 100, y: 699, size: 20, font });
  page.drawText("The text under the title.", { x: 60, y: 650, size: 12, font });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [71, 704]);

  const result = await replaceParagraph(bytes, para, "2\nor\nso");

  const yOf = (text) => linesOf(result.bytes).find((l) => l.text.startsWith(text))?.y;
  assert.ok(near(yOf("Singleton"), 699, 0.5), `the title is at ${yOf("Singleton")}`);
  assert.ok(result.pushed > 20 && near(yOf("The text under"), 650 - result.pushed, 0.5), `${result.pushed} ${yOf("The text under")}`);
});

test("a box on a full page grows, and what no longer fits below it runs on to a new page", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  const draw = (text, y) => page.drawText(text, { x: 72, y, size: 12, font });
  page.drawRectangle({ x: 60, y: 680, width: 480, height: 50, color: rgb(0.85, 0.92, 1) });
  page.drawLine({ start: { x: 60, y: 704 }, end: { x: 66, y: 704 }, thickness: 1, color: rgb(0, 0.3, 0.6) }); // (a mark on its side)
  draw("The box has one line.", 700);
  for (let i = 0; i < 25; i++) draw(`Item ${i} under the box.`, 650 - i * 24);
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [80, 703]);

  const result = await replaceParagraph(bytes, para, `${para.text}\nNow two.\nNow three.`, { allowOverflow: false });

  assert.equal(result.newPage, 1);
  assert.ok(isFill(colorAt(result.bytes, 500, 680 - 26)), "the box reaches down to under its text");
  assert.ok(isWhite(colorAt(result.bytes, 500, 680 - 34)));
  const items = [linesOf(result.bytes), linesOf(result.bytes, 1)].map((lines) => lines.filter((l) => l.text.startsWith("Item")).map((l) => Number(l.text.split(" ")[1])));
  assert.deepEqual(items.flat(), Array.from({ length: 25 }, (_, i) => i), "every item once, in order");
  assert.ok(items[1].length > 0 && items[1].length < 4, `${items[1].length} on the new page`);
});

// ---------- underline and colour ----------

/** The colour (0xRRGGBB) of each letter of the first occurrence of `word` on page 1. */
function colorsOfWord(bytes, word) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const chars = [];
    const hex = (color) => color.map((v) => Math.round(v * 255)).reduce((n, v) => n * 256 + v, 0);
    doc.loadPage(0).toStructuredText().walk({ onChar(c, o, font, size, quad, color) { chars.push({ c, rgb: hex(color) }); } });
    const at = chars.map((ch) => ch.c).join("").indexOf(word);
    assert.ok(at >= 0, `"${word}" is on the page`);
    return [...new Set(chars.slice(at, at + word.length).map((ch) => ch.rgb))];
  } finally {
    doc.destroy();
  }
}

/** Which of the x positions (pt, page 1) have a red pixel just below the baseline at `baseline` (pt from the top). */
function redBelow(bytes, xs, baseline) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const pix = doc.loadPage(0).toPixmap(mupdf.Matrix.scale(4, 4), mupdf.ColorSpace.DeviceRGB, false);
    const [w, px] = [pix.getWidth(), pix.getPixels()];
    return xs.filter((x) => [1, 1.5, 2, 2.5].some((d) => { // an underline sits 1–2.5 pt below the baseline
      const at = (Math.round((baseline + d) * 4) * w + Math.round(x * 4)) * 3;
      return px[at] > 180 && px[at + 1] < 90 && px[at + 2] < 90;
    }));
  } finally {
    doc.destroy();
  }
}

test("a word given a colour is written in it, and the rest keeps the paragraph's colour", async () => {
  const bytes = await styledPdf();
  const para = findParagraph(bytes, 0, [100, 643]);
  const runs = [{ text: "Only ", style: 0 }, { text: "regular", style: 0, color: [1, 0, 0] }, { text: " text in this other paragraph.", style: 0 }];
  const result = await replaceParagraph(bytes, para, runs);
  assert.deepEqual(colorsOfWord(result.bytes, "regular"), [0xff0000]);
  assert.deepEqual(colorsOfWord(result.bytes, "Only"), [0x000000]);
  assert.deepEqual(fontsOfWord(result.bytes, "regular"), ["LiberationSans"], "colour alone keeps the font");
});

test("an underlined word gets a line under it, in its colour, and only under it", async () => {
  const bytes = await styledPdf();
  const para = findParagraph(bytes, 0, [100, 643]);
  const runs = [{ text: "Only ", style: 0 }, { text: "regular", style: 0, underline: true, color: [1, 0, 0] }, { text: " text in this other paragraph.", style: 0 }];
  const result = await replaceParagraph(bytes, para, runs);
  // "Only " is ~29 pt wide at 12 pt Liberation Sans, "regular" ~39 pt: x 72–101 then 101–140
  const baseline = 800 - 640;
  assert.deepEqual(redBelow(result.bytes, [80, 95, 105, 120, 135, 150, 200], baseline), [105, 120, 135]);
});

test("pages with whitespace-only lines still work", async () => {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawText("    ", { x: 72, y: 720, size: 12, font: helv });
  page.drawText("Real text", { x: 72, y: 700, size: 12, font: helv });
  const bytes = await doc.save();
  assert.equal(findParagraph(bytes, 0, [90, 703]).text, "Real text");
});

test("wrapping never runs into a neighbouring table cell", async () => {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawText("Wide text above that sets a wide column edge for everything", { x: 72, y: 740, size: 12, font: helv });
  page.drawText("Left cell", { x: 72, y: 700, size: 12, font: helv });
  page.drawText("Right cell", { x: 250, y: 700, size: 12, font: helv });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [90, 703]);

  const { bytes: out } = await replaceParagraph(bytes, para, "Left cell with many more words than fit before the next cell");

  const edited = linesOf(out).filter((l) => l.x < 200 && l.y < 720);
  assert.equal(edited.map((l) => l.text).join(" "), "Left cell with many more words than fit before the next cell");
  for (const l of edited) assert.ok(l.right < 250, `"${l.text}" ends at ${l.right}`);
  assert.ok(linesOf(out).some((l) => l.text === "Right cell"));
});

test("new text stays plain letters (no ligatures), so it can be searched and copied", async () => {
  const bytes = await embeddedFontPdf({ subset: false });
  const para = findParagraph(bytes, 0, [100, 704]);

  const result = await replaceParagraph(bytes, para, "Efficient floats fit finely");

  assert.equal(result.usedOwnFont, true);
  assert.equal(linesOf(result.bytes).find((l) => l.text.startsWith("Eff")).text, "Efficient floats fit finely");
});

test("a one-line paragraph that grows keeps the document's line spacing", async () => {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawText("Short line.", { x: 72, y: 700, size: 12, font: helv });
  page.drawText("Other text spaced like the rest of the document.", { x: 72, y: 682, size: 12, font: helv }); // 18pt apart
  page.drawText("Far below.", { x: 72, y: 500, size: 12, font: helv });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [90, 703]);
  assert.ok(near(para.layout.leading, 18, 0.5), `leading ${para.layout.leading}`);
});

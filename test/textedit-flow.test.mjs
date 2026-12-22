// Text that no longer fits runs on into the next page, as in a word processor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFString, StandardFonts, rgb } from "pdf-lib";
import * as mupdf from "mupdf";
import { findParagraph, replaceParagraph } from "../src/textedit-pdf.js";

const [WIDTH, HEIGHT, TOP, STEP] = [400, 400, 60, 26];

/** Pages of single-line paragraphs ("p1 item 0" ...), each with a running header and footer. */
async function book(counts, { size = [WIDTH, HEIGHT], header = true, footer = true, draw } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  counts.forEach((count, n) => {
    const p = doc.addPage(size);
    const text = (t, top, more) => p.drawText(t, { x: 50, y: size[1] - top, size: 12, font, ...more });
    if (header) text("The Running Header", 25, { size: 9 });
    if (footer) text(`Page ${n + 1} of ${counts.length}`, size[1] - 14, { size: 9 });
    for (let i = 0; i < count; i++) text(`p${n + 1} item ${i} of this list.`, TOP + i * STEP);
    draw?.(p, n, { doc, text });
  });
  return doc.save();
}
/** The lines of every page, top to bottom, with their baselines (from the top). */
function read(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  return Array.from({ length: doc.countPages() }, (_, i) => {
    const lines = [];
    let line;
    const page = doc.loadPage(i);
    page.toStructuredText().walk({ beginLine() { line = { text: "" }; }, onChar(c, o) { line.text += c; line.y ??= o[1]; }, endLine() { lines.push({ ...line, text: line.text.trim() }); } });
    return Object.assign(lines.sort((a, b) => a.y - b.y), { links: page.getLinks().map((l) => l.getBounds()[1]) });
  });
}
const texts = (page) => page.map((l) => l.text);
const isBand = (t) => /^The Running Header$|^Page \d+ of \d+$/.test(t);
const story = (pages) => pages.flatMap((p) => texts(p).filter((t) => !isBand(t)));
async function grow(bytes, added, item = 0) {
  const para = findParagraph(bytes, 0, [60, HEIGHT - TOP - item * STEP + 3]);
  return replaceParagraph(bytes, para, para.text + "\nNew line.".repeat(added));
}

test("what no longer fits goes to the top of the next page, under its header", async () => {
  const bytes = await book([12, 5, 5]);
  const before = read(bytes);

  const { bytes: out, newPage, lastPage } = await grow(bytes, 3);

  assert.equal(newPage, null, "no page is added");
  assert.equal(lastPage, 1);
  const after = read(out);
  assert.equal(after.length, 3);
  const [first, ...rest] = story(before);
  assert.deepEqual(story(after), [first, "New line.", "New line.", "New line.", ...rest], "everything once, in order");
  assert.equal(texts(after[1])[0], "The Running Header");
  assert.match(texts(after[1])[1], /^p1 item/);
  assert.equal(after[1][1].y, before[1][1].y, "it starts where that page's text started");
  assert.deepEqual(after[2], before[2], "pages it doesn't reach stay as they were");
  for (const page of after) assert.ok(page.every((l, i) => i === 0 || l.y - page[i - 1].y > 11), "no lines on top of each other");
});

test("a page's white background doesn't cover the text running on, or count as content", async () => {
  const paper = (p) => p.drawRectangle({ x: 0, y: 0, width: WIDTH, height: HEIGHT, color: rgb(1, 1, 1) });
  const blank = await book([0, 0, 0], { header: false, footer: false, draw: (p, n, { text }) => {
    paper(p);
    for (let i = 0; i < 12; i++) text(`p${n + 1} item ${i} of this list.`, TOP + i * STEP);
  } });
  const { bytes: out } = await grow(blank, 3);
  const doc = mupdf.Document.openDocument(out, "application/pdf");
  read(out).forEach((lines, i) => {
    const pixmap = doc.loadPage(i).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false);
    const [pixels, stride] = [pixmap.getPixels(), pixmap.getStride()];
    for (const { y, text } of lines) {
      let darkest = 255;
      for (let row = Math.round(y) - 8; row < y; row++) for (let x = 50; x < 100; x++) darkest = Math.min(darkest, pixels[row * stride + x]);
      assert.ok(darkest < 150, `page ${i + 1}: "${text}" shows`);
    }
    assert.ok(lines.every((l, k) => k === 0 || l.y - lines[k - 1].y < 2 * STEP), "no holes");
  });
});

test("full pages pass their last lines on until one has room, or a page is added at the end", async () => {
  const room = await grow(await book([12, 12, 12, 3]), 2);
  assert.deepEqual([room.newPage, room.lastPage], [null, 3]);
  assert.equal(read(room.bytes).length, 4);

  const full = await book([12, 12]);
  const { bytes: out, newPage } = await grow(full, 2);
  assert.equal(newPage, 2);
  const [first, ...rest] = story(read(full));
  assert.deepEqual(story(read(out)), [first, "New line.", "New line.", ...rest]);
});

test("links on the next page move with their text", async () => {
  const bytes = await book([12, 5], { draw: (p, n, { doc }) => {
    const y = HEIGHT - TOP - 2 * STEP; // item 2
    p.node.addAnnot(doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: [50, y - 3, 120, y + 10], Border: [0, 0, 0], A: { S: "URI", URI: PDFString.of(`http://p${n + 1}`) } })));
  } });
  const { bytes: out } = await grow(bytes, 2);
  for (const [n, page] of read(out).entries()) {
    const item = page.find((l) => l.text.startsWith(`p${n + 1} item 2`));
    assert.equal(page.links.length, 1);
    assert.ok(item.y - page.links[0] > 5 && item.y - page.links[0] < 15, `page ${n + 1}: the link is on its line`);
  }
});

test("a chapter's first page, slides and framed pages get a new page before them instead", async () => {
  const chapter = await grow(await book([12, 5], { draw: (p, n, { text }) => { if (n) text("Chapter Two", 45, { size: 24 }); } }), 2);
  assert.deepEqual([chapter.newPage, chapter.lastPage], [1, null]);
  const framed = await grow(await book([12, 5], { draw: (p, n) => { if (n) p.drawRectangle({ x: 20, y: 5, width: 300, height: 390, borderColor: rgb(1, 0, 0), borderWidth: 1 }); } }), 2);
  assert.deepEqual([framed.newPage, framed.lastPage], [1, null]);
  const slides = await book([12, 5], { size: [600, HEIGHT] });
  assert.equal((await grow(slides, 2)).newPage, 1);
});

test("a very long text takes as many pages as it needs", async () => {
  const bytes = await book([3, 3]);
  const { bytes: out } = await grow(bytes, 70);
  const pages = read(out);
  const [first, ...rest] = story(read(bytes));
  assert.deepEqual(story(pages), [first, ...Array(70).fill("New line."), ...rest]);
  for (const page of pages) assert.ok(page.every((l) => l.y > 0 && l.y < HEIGHT - 10), "nothing off the page");
});

test("a footer set tight under the text stays, and headings stay with what follows them", async () => {
  const bytes = await book([12, 5, 3], { footer: false, draw: (p, n, { text }) => {
    text(`Lab guide, page ${n + 1}`, TOP + 12 * STEP);
    text(["Ann", "Bob", "Eve"][n], TOP + 12 * STEP - 2, { x: 300 }); // beside it, a little higher
    if (n === 1) text("A heading", TOP + 5 * STEP, { size: 16 });
    if (n === 1) for (let i = 6; i < 12; i++) text(`after heading ${i}.`, TOP + i * STEP);
  } });
  const { bytes: out } = await grow(bytes, 6);
  const pages = read(out);
  pages.slice(0, 3).forEach((page, i) => assert.deepEqual(texts(page).slice(-2), [["Ann", "Bob", "Eve"][i], `Lab guide, page ${i + 1}`]));
  const all = pages.map(texts);
  const at = all.findIndex((t) => t.includes("A heading"));
  assert.ok(all[at].includes("after heading 6."), "on the same page as its text");
});

test("a picture at the top of the next page moves down with the text", async () => {
  const bytes = await book([12, 0], { draw: (p, n, { text }) => {
    if (n) { p.drawRectangle({ x: 50, y: HEIGHT - 150, width: 100, height: 90, color: rgb(1, 0, 0) }); text("Below the picture.", 180); }
  } });
  const { bytes: out } = await grow(bytes, 2);
  const [, page] = read(out);
  const below = page.find((l) => l.text === "Below the picture.");
  const doc = mupdf.Document.openDocument(out, "application/pdf");
  const pixmap = doc.loadPage(1).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
  const isRed = (y) => pixmap.getPixels()[Math.round(y) * pixmap.getStride() + 140 * 3 + 1] < 50;
  assert.ok(isRed(below.y - 80) && !isRed(77), "the picture is still right above its text");
});

test("light text that continues on a new page takes its dark paper along", async () => {
  const doc = await PDFDocument.create();
  const p = doc.addPage([600, 300]);
  p.drawRectangle({ x: 0, y: 0, width: 600, height: 300, color: rgb(0.1, 0.1, 0.3) });
  p.drawText("White words on a dark slide.", { x: 50, y: 60, size: 14, color: rgb(1, 1, 1), font: await doc.embedFont(StandardFonts.Helvetica) });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [60, 63]);
  const { bytes: out, newPage } = await replaceParagraph(bytes, para, para.text + "\nMore.".repeat(6));
  assert.equal(newPage, 1);
  const pixmap = mupdf.Document.openDocument(out, "application/pdf").loadPage(1).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
  assert.ok(pixmap.getPixels()[0] < 60);
});

test("pages that show only part of their area (a crop box) keep every line when text runs on", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const [tag, count] of [["A", 11], ["B", 6]]) {
    const page = doc.addPage([500, 500]);
    page.setCropBox(50, 60, 400, 380);
    for (let i = 0; i < count; i++) page.drawText(`${tag}${i} alpha beta gamma delta.`, { x: 80, y: 400 - i * 30, size: 12, font });
  }
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [90, 403]);
  const { bytes: out } = await replaceParagraph(bytes, para, `${para.text} ${"extra words to make it grow a lot more ".repeat(12)}`);
  const pages = mupdf.Document.openDocument(out, "application/pdf");
  let all = "";
  for (let i = 0; i < pages.countPages(); i++) {
    const page = pages.loadPage(i);
    assert.deepEqual(page.getBounds().slice(2), [400, 380]);
    page.toStructuredText().walk({ onChar(c) { all += c; }, endLine() { all += "\n"; } });
  }
  for (const [tag, count] of [["A", 11], ["B", 6]]) for (let i = 0; i < count; i++) assert.equal(all.split(`${tag}${i} alpha`).length, 2, `${tag}${i} once`);
});

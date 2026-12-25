// Text that no longer fits runs on into the next page, as in a word processor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, PDFOperator, PDFString, StandardFonts, rgb } from "pdf-lib";
import * as mupdf from "mupdf";
import { findParagraph, replaceParagraph } from "../src/textedit-pdf.js";
import { openPdf, readDrawings, readPage } from "../src/textedit-lines.js";
import { DOT, coloursAt, isNear } from "./tables.mjs";

const [WIDTH, HEIGHT, TOP, STEP] = [400, 400, 60, 26];

/** Pages of single-line paragraphs ("p1 item 0" ...), each with a running header and footer. */
async function book(counts, { size = [WIDTH, HEIGHT], header = true, footer = true, draw } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const [n, count] of counts.entries()) {
    const p = doc.addPage(size);
    const text = (t, top, more) => p.drawText(t, { x: 50, y: size[1] - top, size: 12, font, ...more });
    if (header) text("The Running Header", 25, { size: 9 });
    if (footer) text(`Page ${n + 1} of ${counts.length}`, size[1] - 14, { size: 9 });
    for (let i = 0; i < count; i++) text(`p${n + 1} item ${i} of this list.`, TOP + i * STEP);
    await draw?.(p, n, { doc, text });
  }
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

/** Pages with these lines at their top, in bold unless they're `plain`. */
const topped = (titles, { plain, ...more } = {}) => book([12, 5, 5], { header: false, ...more,
  draw: async (p, n, { doc, text }) => text(titles[n], 38, plain ? {} : { font: await doc.embedFont(StandardFonts.HelveticaBold) }) });

for (const [what, titles] of [["with numbers that aren't the pages'", ["Tasks", "D5 MEDIUM", "D7 MEDIUM"]], ["numbered like the pages", ["Question 1", "Question 2", "Question 3"]],
  ["that's only a number, on pages with theirs at the foot,", ["1", "2", "3"]]]) {
  test(`a heading ${what} isn't taken for a running header`, async () => {
    const bytes = await topped(titles);
    const [title, first, ...rest] = story(read(bytes));
    const { bytes: out } = await grow(bytes, 3);
    assert.deepEqual(story(read(out)), [title, first, "New line.", "New line.", "New line.", ...rest], "everything once, in order");
  });
}

for (const [what, titles, more] of [["its number in bold", ["7", "8", "9"], { footer: false }], ["the book's title with its number", ["The Book 7", "The Book 8", "The Book 9"], { plain: true }]]) {
  test(`${what} at the top of a page stays there`, async () => {
    const { bytes: out } = await grow(await topped(titles, more), 3);
    const [, second] = read(out).map(texts);
    assert.equal(second[0], titles[1]);
    assert.match(second[1], /^p1 item/);
  });
}

test("a heading at the top of the next page stays nearer to its own text than to what runs on above it", async () => {
  const { bytes } = await grow(await topped(["Tasks", "D5 MEDIUM", "D7 MEDIUM"]), 3);
  const lines = read(bytes)[1];
  const at = lines.findIndex((l) => l.text === "D5 MEDIUM");
  const [above, heading, text] = lines.slice(at - 1, at + 2).map((l) => l.y);
  assert.ok(heading - above > 1.5 * (text - heading), `${heading - above} pt above it, ${text - heading} below`);
});

test("text that runs on again and again doesn't blow up the file", async () => {
  let bytes = await book([12, 5, 5]);
  const [first, ...rest] = story(read(bytes));
  const sizes = [];
  for (let i = 1; i <= 8; i++) {
    const out = await grow(bytes, 1);
    assert.equal(out.lastPage ?? 1, 1);
    bytes = out.bytes;
    sizes.push(bytes.length);
  }
  assert.deepEqual(story(read(bytes)), [first, ...Array(8).fill("New line."), ...rest], "everything once, in order");
  assert.ok(sizes.at(-1) - sizes[0] < 8 * 1000, `a small file grows a little with each edit: ${sizes.join(", ")} bytes`);
});

test("an edit doesn't wait: no pauses while the file is read and written, however many pages it has", async (t) => {
  const bytes = await book([12, 5, ...Array(60).fill(3)]);
  const timers = t.mock.method(globalThis, "setTimeout");

  const { lastPage } = await grow(bytes, 3);

  assert.equal(lastPage, 1, "it runs on into the next page");
  assert.equal(timers.mock.callCount(), 0);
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
  const topped = await grow(await book([12, 5], { header: false, draw: (p, n) => { if (n) p.drawRectangle({ x: 30, y: HEIGHT - 40, width: 60, height: 40, color: rgb(0, 0.4, 0.8) }); } }), 2);
  assert.deepEqual([topped.newPage, topped.lastPage], [1, null], "a logo at the top edge");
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

test("on a full page, text isn't written over the picture or the box right under it", async () => {
  for (const isPicture of [true, false]) {
    const bytes = await book([1, 3], { async draw(p, n, { doc, text }) {
      if (n) return;
      const place = { x: 50, y: HEIGHT - TOP - 5 - 200, width: 200, height: 200 };
      if (isPicture) p.drawImage(await doc.embedPng(DOT), place);
      else p.drawRectangle({ ...place, color: rgb(0.2, 0.4, 0.6) });
      for (const [i, t] of ["Under it.", "And further.", "The last one."].entries()) text(t, 290 + i * 30);
    } });
    const { bytes: out } = await grow(bytes, 3);
    const pdf = openPdf(out);
    const [box] = isPicture ? readPage(pdf.loadPage(0)).images : readDrawings(pdf.loadPage(0)).drawings;
    const added = read(out)[0].filter((l) => l.text === "New line.");
    assert.equal(added.length, 3);
    assert.ok(box[1] > added.at(-1).y, `it starts at ${box[1]}, the text above it ends at ${added.at(-1).y}`);
    assert.deepEqual(story(read(out)).slice(4, 7), ["Under it.", "And further.", "The last one."]);
  }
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


const BLUE_TO_RED = { ShadingType: 2, ColorSpace: "DeviceRGB", Coords: [0, 0, 600, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [0.1, 0.1, 0.4], C1: [0.5, 0.1, 0.1], N: 1 } };
const BACKGROUNDS = {
  gradient(p, doc) {
    p.node.normalizedEntries().Resources.set(PDFName.of("Shading"), doc.context.obj({ Blue: BLUE_TO_RED }));
    p.pushOperators(PDFOperator.of("sh", [PDFName.of("Blue")]));
  },
  async picture(p, doc) {
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 60, 30], false);
    pixmap.getPixels().forEach((_, i, all) => { all[i] = [20, 60, 90][i % 3] + (i % 180 > 90 ? 60 : 0); });
    p.drawImage(await doc.embedPng(pixmap.asPNG()), { x: 0, y: 0, width: 600, height: 300 });
  },
};
/** A slide with a background, and white words at its bottom. */
async function slide(draw) {
  const doc = await PDFDocument.create();
  const p = doc.addPage([600, 300]);
  await draw(p, doc);
  p.drawText("White words on a dark slide.", { x: 50, y: 60, size: 14, color: rgb(1, 1, 1), font: await doc.embedFont(StandardFonts.Helvetica) });
  return doc.save();
}
const EMPTY = [[5, 5], [300, 20], [590, 10], [590, 290]]; // places without text

for (const [name, draw] of Object.entries(BACKGROUNDS)) {
  test(`a new page has the same ${name} behind its text as the page that goes on there`, async () => {
    const bytes = await slide(draw);
    const para = findParagraph(bytes, 0, [60, 63]);
    const { bytes: out, newPage } = await replaceParagraph(bytes, para, para.text + "\nMore.".repeat(6));
    assert.equal(newPage, 1);
    const [was, first, second] = [coloursAt(bytes, 0, EMPTY), coloursAt(out, 0, EMPTY), coloursAt(out, 1, EMPTY)];
    was.forEach((color, i) => assert.ok(isNear(color, first[i]) && isNear(color, second[i]), `at ${EMPTY[i]}: ${color}, then ${first[i]} and ${second[i]}`));
    assert.deepEqual(read(out).map(texts).flat(), ["White words on a dark slide.", ..."More.".repeat(6).split(".").slice(0, 6).map((t) => `${t}.`)]);
  });
}

test("what goes over under a title in a dark bar starts at the title's height, on a page as white as it was", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([600, 300]);
  p.drawRectangle({ x: -5, y: 260, width: 610, height: 50, color: rgb(0.1, 0.1, 0.5) });
  p.drawText("The title of this slide", { x: 20, y: 275, size: 16, color: rgb(1, 1, 1), font });
  for (let i = 0; i < 8; i++) p.drawText(`${i + 1}. What there is to say about it.`, { x: 20, y: 230 - i * 30, size: 12, font });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [30, 278]);
  const { bytes: out, newPage } = await replaceParagraph(bytes, para, `${para.text}\nAnd some more of it`);
  assert.equal(newPage, 1);
  const [before, , after] = [...read(bytes), ...read(out)];
  assert.deepEqual(texts(after), ["8. What there is to say about it."]);
  assert.ok(after[0].y > before[0].y - 6, `its baseline is ${after[0].y} under the top, the title's was ${before[0].y}`);
  assert.deepEqual(coloursAt(out, 1, EMPTY), EMPTY.map(() => [255, 255, 255]));
});

test("what goes over from under a photo at a page's top edge starts a margin's width down, not where it was", async () => {
  const doc = await PDFDocument.create();
  const p = doc.addPage([600, 400]);
  p.drawImage(await doc.embedPng(DOT), { x: 0, y: 220, width: 600, height: 180 });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 4; i++) p.drawText(`Line ${i} under the photo.`, { x: 50, y: 170 - i * 40, size: 12, font });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [60, 173]);
  const { bytes: out, newPage } = await replaceParagraph(bytes, para, para.text + "\nMore.".repeat(4));
  assert.equal(newPage, 1);
  const [first] = read(out)[1];
  assert.ok(first.y > 72 && first.y < 90, `its baseline is at ${first.y}`);
});

for (const what of ["an empty page", "a page that's a picture"]) {
  test(`text low on ${what} goes on near the top of a new one, not as low there, with a page for every few lines`, async () => {
    const bytes = await book([0], { header: false, footer: false, draw: async (p, n, { doc, text }) => {
      if (what !== "an empty page") p.drawImage(await doc.embedPng(DOT), { x: 0, y: 0, width: WIDTH, height: HEIGHT });
      text("My answer", 360);
    } });
    const para = findParagraph(bytes, 0, [60, HEIGHT - 360 + 3]);
    const { bytes: out } = await replaceParagraph(bytes, para, para.text + "\nMore of it.".repeat(8));
    const pages = read(out);
    assert.equal(pages.length, 2);
    assert.equal(pages.flatMap(texts).length, 9);
    assert.ok(pages[1][0].y > 72 && pages[1][0].y < 90, `its baseline is at ${pages[1][0].y}`);
  });
}

test("text runs on into a page with the same background, not from a dark one into a light one", async () => {
  const isDark = (n, dark) => (p) => { if (dark[n]) p.drawRectangle({ x: 0, y: 0, width: WIDTH, height: HEIGHT, color: rgb(0.1, 0.1, 0.3) }); };
  const pages = (dark) => book([0, 0], { header: false, footer: false, draw: (p, n, { text }) => {
    isDark(n, dark)(p);
    for (let i = 0; i < [12, 5][n]; i++) text(`p${n + 1} item ${i} of this list.`, TOP + i * STEP, { color: dark[n] ? rgb(1, 1, 1) : rgb(0, 0, 0) });
  } });
  for (const [dark, expected] of [[[true, true], [null, 1]], [[true, false], [1, null]], [[false, true], [1, null]]]) {
    const { bytes, newPage, lastPage } = await grow(await pages(dark), 2);
    assert.deepEqual([newPage, lastPage], expected, `dark: ${dark}`);
    const [[r]] = coloursAt(bytes, 1, [[5, 5]]);
    assert.equal(r < 100, dark[newPage ? 0 : 1], `the page it goes on on is ${dark[0] ? "dark" : "light"}`);
  }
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

test("a line drawn right under the last text goes down with it, also where text couldn't: it doesn't get a page of its own", async () => {
  const last = (y) => (p, n, { text }) => {
    if (n) return;
    text("And that is the last one.", y);
    p.drawRectangle({ x: 50, y: HEIGHT - y - 10, width: 300, height: 1 });
  };
  const under = (bytes, page) => {
    const pdf = openPdf(bytes);
    const [{ lines }, { drawings: [line, ...more] }] = [readPage(pdf.loadPage(page)), readDrawings(pdf.loadPage(page))];
    assert.deepEqual(more, []);
    return line[1] - lines.find((l) => /last one/.test(l.text)).baseline;
  };
  const isUnder = (bytes, page) => assert.ok(Math.abs(under(bytes, page) - 9) < 0.5, `the line is ${under(bytes, page).toFixed(1)} below the text`);

  const alone = await book([10], { header: false, footer: false, draw: last(331) });
  const { bytes: one, newPage, pushed } = await grow(alone, 1);
  assert.deepEqual([newPage, read(one).length], [null, 1], "on the page itself");
  assert.ok(pushed > 10);
  isUnder(one, 0);

  const second = await PDFDocument.load(await book([9], { header: false, footer: false, draw: last(319) }));
  const both = await PDFDocument.load(await book([12], { header: false, footer: false }));
  both.addPage((await both.copyPages(second, [0]))[0]);
  const { bytes: two, ...ran } = await grow(await both.save(), 1);
  assert.deepEqual([ran.newPage, ran.lastPage, read(two).length], [null, 1, 2], "at the end of the next page");
  assert.match(texts(read(two)[1])[0], /item 11/);
  isUnder(two, 1);
});

test("empty lines at the end of a page don't take room: nothing goes over for them", async () => {
  // (as Word writes them: a line with nothing but a space)
  const bytes = await book([8], { draw: (p, n, { text }) => [8, 9, 10, 11].forEach((i) => text(" ", TOP + i * STEP)) });
  const { bytes: out, newPage, lastPage, pushed } = await grow(bytes, 2);
  assert.deepEqual([newPage, lastPage, read(out).length], [null, null, 1]);
  assert.ok(pushed > 20, `pushed ${pushed}`);
});

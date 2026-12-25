// What belongs to the page itself (artwork, a logo beside its footer, its number) stays when text moves or goes over.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, StandardFonts } from "pdf-lib";
import * as mupdf from "mupdf";
import { paragraphsOn, replaceParagraph } from "../src/textedit-pdf.js";
import { redactPdf } from "../src/redact-pdf.js";
import { readPage } from "../src/textedit-lines.js";
import { assertSame, edgesFor, tablePdf, topsOf } from "./tables.mjs";

const [W, H, TOP, STEP] = [400, 400, 60, 26];
const GREY = 90;
const PICTURE = (() => {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 40], false);
  pixmap.clear(GREY);
  return pixmap.asPNG().slice();
})();

/** Pages of `counts` lines each ("p1 item 0" ...); `draw(n, {text, picture})` adds to page n, with places from the top of the page. */
async function pagesOf(counts, draw) {
  const doc = await PDFDocument.create();
  const [font, image] = [await doc.embedFont(StandardFonts.Helvetica), await doc.embedPng(PICTURE)];
  counts.forEach((count, n) => {
    const page = doc.addPage([W, H]);
    const text = (t, x, y, size = 12) => page.drawText(t, { x, y: H - y, size, font });
    const picture = ([x0, y0, x1, y1]) => page.drawImage(image, { x: x0, y: H - y1, width: x1 - x0, height: y1 - y0 });
    const line = (x0, x1, y) => page.drawLine({ start: { x: x0, y: H - y }, end: { x: x1, y: H - y }, thickness: 1 });
    draw(n, { text, picture, line });
    for (let i = 0; i < count; i++) text(`p${n + 1} item ${i} of this list.`, 50, TOP + i * STEP);
  });
  return doc.save();
}

/** A page drawn by the instructions `draw` (Helvetica is /F1), and forms by theirs. */
async function drawnPdf(draw, forms = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([W, H]);
  const { ref } = await doc.embedFont(StandardFonts.Helvetica);
  page.node.setFontDictionary(PDFName.of("F1"), ref);
  for (const [name, instructions] of Object.entries(forms)) {
    page.node.setXObject(PDFName.of(name), doc.context.register(doc.context.stream(instructions.join("\n"), { Type: "XObject", Subtype: "Form", BBox: [0, 0, W, H], Resources: { Font: { F1: ref } } })));
  }
  page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream(draw.join("\n"))));
  return doc.save();
}

/** What page `i` shows: its lines, {words: baseline}, its pictures' boxes, and its pixels. */
function look(bytes, i) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    if (i >= doc.countPages()) return null;
    const page = doc.loadPage(i);
    const { lines, images } = readPage(page);
    const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false);
    const [pixels, stride] = [pixmap.getPixels().slice(), pixmap.getStride()];
    return { images, lines: Object.fromEntries(lines.filter((l) => l.text.trim()).map((l) => [l.text.trim(), Math.round(l.baseline)])), at: (x, y) => pixels[y * stride + x] };
  } finally { doc.destroy(); }
}
/** Check that a picture shows whole in `box` on a page. */
function assertWhole({ at }, [x0, y0, x1, y1]) {
  for (let y = y0 + 2; y < y1 - 2; y += 3) for (let x = x0 + 2; x < x1 - 2; x += 3) assert.ok(Math.abs(at(x, y) - GREY) < 4, `at ${x}, ${y}: ${at(x, y)}`);
}
/** The first line of page 1 with `added` more under it. */
const grow = (bytes, added) => {
  const para = paragraphsOn(bytes, 0).find((p) => p.text.startsWith("p1 item 0"));
  return replaceParagraph(bytes, para, para.text + "\nNew line.".repeat(added), { allowOverflow: false });
};

test("a logo that starts just above the footer's text doesn't keep what's above from moving down", async () => {
  const logo = [300, 370, 330, 392];
  const before = await pagesOf([8, 3], (n, { text, picture }) => { text(`Page ${n + 1} of 2`, 50, H - 14, 9); picture(logo); });
  const { bytes, newPage, lastPage, pushed } = await grow(before, 2);
  assert.deepEqual([newPage, lastPage], [null, null]);
  assert.ok(pushed > 20, `pushed ${pushed}`);
  const [was, is] = [look(before, 0), look(bytes, 0)];
  assertWhole(is, logo);
  assert.equal(is.lines["Page 1 of 2"], was.lines["Page 1 of 2"]);
  assert.ok(is.lines["p1 item 7 of this list."] > was.lines["p1 item 7 of this list."] + 20);
});

test("a badge at the same place on every page stays, also on pages without a footer", async () => {
  const badge = [280, 362, 390, 382];
  const [some, many] = await Promise.all([[9, 9, 9], [12, 9, 9]].map((counts) => pagesOf(counts, (n, { picture }) => picture(badge))));
  const here = await grow(some, 2);
  assert.deepEqual([here.newPage, here.lastPage], [null, null]);
  assertWhole(look(here.bytes, 0), badge);
  assert.ok(look(here.bytes, 0).lines["p1 item 8 of this list."] > look(some, 0).lines["p1 item 8 of this list."] + 20);

  const over = await grow(many, 2);
  assert.equal(over.lastPage, 1);
  for (const page of [0, 1, 2]) {
    assert.equal(look(over.bytes, page).images.length, 1, `one on page ${page + 1}`);
    assertWhole(look(over.bytes, page), badge);
  }
});

test("text doesn't run into a picture at the bottom edge of the page", async () => {
  const photo = [0, 300, W, H];
  const before = await pagesOf([8], (n, { picture }) => picture(photo));
  const { bytes, newPage } = await grow(before, 4);
  assert.equal(newPage, 1);
  const [first, second] = [look(bytes, 0), look(bytes, 1)];
  assertWhole(first, photo);
  assert.equal(second.images.length, 0);
  assert.ok(second.lines["p1 item 7 of this list."]);
});

test("artwork beside the text that runs off the page stays whole when text goes over", async () => {
  const art = [250, 280, W + 60, H + 60];
  const before = await pagesOf([12], (n, { picture }) => picture(art));
  const { bytes, newPage } = await grow(before, 3);
  assert.equal(newPage, 1);
  const [first, second] = [look(bytes, 0), look(bytes, 1)];
  assertWhole(first, [250, 280, W, H]);
  assert.equal(second.images.length, 0);
  assert.ok(second.lines["p1 item 11 of this list."] && !first.lines["p1 item 11 of this list."]);
});

test("a background picture stays whole when text goes over", async () => {
  const before = await pagesOf([12], (n, { picture }) => picture([0, 0, W, H]));
  const { bytes, newPage } = await grow(before, 3);
  assert.equal(newPage, 1);
  assertWhole(look(bytes, 0), [200, 0, W, H]); // (its text is on the left)
  assert.ok(look(bytes, 1).lines["p1 item 11 of this list."]);
});

test("what's under a page number is in the footer too, whatever it says", async () => {
  const before = await pagesOf([12, 3], (n, { text }) => { text(String(n + 1), 200, 368); text(["Visit us", "Call us"][n], 60, [380, 392][n], 9); });
  const { bytes } = await grow(before, 1);
  const { lines } = look(bytes, 0);
  assert.deepEqual([lines["1"], lines["Visit us"], lines["p1 item 11 of this list."]], [368, 380, undefined]);
});

test("a table's row above a logo in the footer goes over, and the logo stays", { timeout: 20000 }, async () => {
  const xs = edgesFor("Paper and pens 12", "Writing down what was said");
  const rows = ["Item", "Paper", "Tape", "Ink"].map((name, i) => [[name], [i ? `Use ${i} for it` : "What it is for"]]);
  rows[2][1] = ["Use 2 for what the others", "are too good for"];
  const top = 744 - topsOf(rows, 0, 6).at(-1);
  const foot = async ({ page, text }) => {
    text("Prepared by somebody", 60, 780);
    page.drawImage(await page.doc.embedPng(PICTURE), { x: 400, y: 10, width: 30, height: 35 }); // from 755 to 790 from the top
  };
  const drawn = async (own) => { // (embedding a picture takes a moment: tablePdf doesn't wait for it)
    let done;
    const bytes = await tablePdf({ rows: own, xs, top, draw: (page) => { done = foot(page); } });
    await done;
    return bytes;
  };
  const before = await drawn(rows);
  const para = paragraphsOn(before, 0).find((p) => p.text === "Use 1 for it");
  const { bytes, newPage } = await replaceParagraph(before, para, "Use 1 for it that is used for much more", { allowOverflow: false });
  assert.equal(newPage, 1);
  const longer = rows.map((row, i) => (i === 1 ? [row[0], ["Use 1 for it that is used for", "much more"]] : row));
  assertSame(bytes, await drawn(longer.slice(0, -1)));
  assertWhole(look(bytes, 0), [400, 755, 430, 790]);
});

test("the line above a footer stays with it, and the one under a table's last row doesn't", async () => {
  const [under, above] = [282, H - 28];
  const before = await pagesOf([8], (n, { text, line }) => { line(50, 350, under); line(50, 350, above); text("Made by the people who made it", 50, H - 14, 9); });
  const { bytes, pushed } = await grow(before, 1);
  const { at } = look(bytes, 0);
  assert.ok(pushed > 10, `pushed ${pushed}`);
  assert.deepEqual([under, under + Math.round(pushed), above, above + Math.round(pushed)].map((y) => Math.min(at(200, y - 1), at(200, y)) < 160), [false, true, true, false]);
});

test("a footer with a colour behind it isn't covered by what's moved down, also when that can't be moved in place", async () => {
  // a list beside a paragraph, each two lines written by one instruction, so that the list can't go down by itself
  const beside = ["This text goes on from line to", "line beside the list, and as it", "has nothing to do with it, it", "has to stay where it is when", "the list gets another line, or", "else the reader wouldn't find", "it where it has always been."];
  const draw = [`1 1 1 rg 0 0 ${W} ${H} re f`, `0.2 0.3 0.6 rg 0 0 ${W} 24 re f 1 g BT /F1 9 Tf 50 9 Td (Page 1 of 2) Tj ET 0 g`];
  beside.forEach((line, i) => draw.push(`BT /F1 12 Tf 50 ${H - TOP - i * 14} Td [(${i + 1}. item of it) -4000 (${line.replace("'", "\\'")})] TJ ET`));
  const before = await drawnPdf(draw);

  const para = paragraphsOn(before, 0).find((p) => p.text.startsWith("1. "));
  const { bytes, pushed } = await replaceParagraph(before, para, `${para.text}\nand more\nof it`, { allowOverflow: false });

  assert.ok(pushed > 20, `pushed ${pushed}`);
  const [was, is] = [look(before, 0), look(bytes, 0)];
  assert.ok(is.lines["7. item of it"] > was.lines["7. item of it"] + 20, Object.keys(is.lines).join(" | "));
  assert.equal(is.lines[beside[6]], was.lines[beside[6]]);
  for (let y = H - 40; y < H; y++) for (let x = 2; x < W; x += 5) assert.ok(Math.abs(is.at(x, y) - was.at(x, y)) < 4, `at ${x}, ${y}: ${was.at(x, y)} is ${is.at(x, y)} now`);
});

test("letters with a line around them keep how thick it is when other text is edited or redacted", async () => {
  const heading = (y, more = "") => `q 0.2 w ${more} BT /F1 24 Tf 2 Tr 50 ${H - y} Td (Bold heading) Tj ET Q`;
  const before = await drawnPdf([heading(60), "q 1 w Q /Fm1 Do", "0 Tr BT /F1 12 Tf 50 200 Td (Some text to change.) Tj ET"], { Fm1: [heading(100, "1 j"), heading(140, "[3 1] 0 d")] });

  const [para] = paragraphsOn(before, 0).filter((p) => p.text.startsWith("Some"));
  const edited = (await replaceParagraph(before, para, "Changed.")).bytes;
  const redacted = redactPdf(before, [{ page: 0, rect: [45, 190, 200, 215] }]);

  const was = look(before, 0);
  for (const [what, bytes] of Object.entries({ edited, redacted })) {
    const is = look(bytes, 0);
    let [most, dark] = [0, 0];
    for (let y = 30; y < 150; y++) for (let x = 40; x < 250; x++) { most = Math.max(most, Math.abs(was.at(x, y) - is.at(x, y))); dark += was.at(x, y) < 128; }
    assert.ok(dark > 500, `${dark} dark pixels`);
    assert.ok(most < 4, `${what}: a pixel of the headings differs by ${most}`);
  }
});

test("text in a form isn't drawn the way the page's text before it is, when something is edited or redacted", async () => {
  // as Acrobat adds a header to a scanned page, whose recognised text is invisible
  const page = ["1 0 0 rg BT 3 Tr 5 Tc /F1 12 Tf 50 250 Td (Recognised) Tj 0 0 1 rg ET", "50 230 100 5 re f", "q 0 Tc 0 Tr 0 g /Fm1 Do Q", "0 Tr 0 Tc BT /F1 12 Tf 50 200 Td (Some text to change.) Tj ET"];
  const before = await drawnPdf(page, { Fm1: ["0 Tr 0 Tc BT /F1 14 Tf 50 340 Td (A header that shows) Tj ET"] });

  const [para] = paragraphsOn(before, 0).filter((p) => p.text.startsWith("Some"));
  const edited = (await replaceParagraph(before, para, "Changed.")).bytes;
  const redacted = redactPdf(before, [{ page: 0, rect: [45, 190, 200, 215] }]);

  const was = look(before, 0);
  assert.equal(was.lines["A header that shows"], 60);
  for (const [what, bytes] of Object.entries({ edited, redacted })) {
    const is = look(bytes, 0);
    for (let y = 40; y < 180; y++) for (let x = 40; x < 250; x++) assert.ok(Math.abs(was.at(x, y) - is.at(x, y)) < 4, `${what}: at ${x}, ${y}: ${was.at(x, y)} is ${is.at(x, y)} now`);
  }
});

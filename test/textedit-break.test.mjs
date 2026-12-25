// A table that gets too tall for its page goes on on the next one: rows go over whole, the last ones first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFString, StandardFonts, clip, endPath, popGraphicsState, pushGraphicsState, rectangle, rgb } from "pdf-lib";
import * as mupdf from "mupdf";
import { findAll, replaceAll } from "../src/findreplace.js";
import { withSharedStyles } from "../src/textedit-group.js";
import { paragraphsOn, replaceParagraph } from "../src/textedit-pdf.js";
import { replaceParagraphs } from "../src/textedit-several.js";
import { DOT, HEIGHT, LEADING, SIZE, assertSame, coloursAt, edgesFor, isNear, near, shownOn, tablePdf, topsOf } from "./tables.mjs";

const FITTED = edgesFor("Paper and pens 12", "Writing down what was said", "12.50 or less");
const NAMES = ["Item", "Paper", "Tape", "Ink", "Chalk", "Glue", "Pins"];
const TWO_LINES = ["Use 2 for what the others", "are too good for"]; // (they show the line spacing)
const ROWS = NAMES.map((name, i) => [[name], i === 2 ? TWO_LINES : [i ? `Use ${i} for it` : "What it is for"], [i ? `${i}.50` : "Price"]]);
const [TITLE, TITLE_Y] = ["Things to write with", 60];
const title = ({ text }) => text(TITLE, 60, TITLE_Y);
/** Where a table like that starts for its last line to be `bottom` points from the top of the page. */
const topFor = (rows, bottom) => bottom - topsOf(rows, 0, 6).at(-1);
const LONGER = [" that is used for much more", "Use 1 for it that is used for", "much more"];

const pagesOf = (bytes) => { const doc = mupdf.Document.openDocument(bytes, "application/pdf"); try { return doc.countPages(); } finally { doc.destroy(); } };
/** The boxes drawn on a page. */
const readBoxes = (bytes, page) => shownOn(bytes, page).filter(([what, x0, y0, x1, y1]) => what === "drawing" && x1 - x0 > 20 && y1 - y0 > 20).map(([, ...box]) => box);
const paraOf = (bytes, text, page = 0) => paragraphsOn(bytes, page).find((p) => p.text === text);
/** Where the first line drawn on a page is, from the top. */
const firstLine = (bytes, page) => Math.min(...shownOn(bytes, page).filter(([what]) => what === "drawing").map((d) => (d[2] + d[4]) / 2).filter((y) => y > 5));
const change = (rows, r, c, cell) => rows.map((row, i) => (i === r ? row.map((old, k) => (k === c ? cell : old)) : row));
/** The document with another page after its first one, of these lines. */
async function withPageAfter(bytes, lines, draw = () => {}) {
  const doc = await PDFDocument.load(bytes);
  const [font, page] = [await doc.embedFont(StandardFonts.Helvetica), doc.addPage([600, HEIGHT])];
  lines.forEach((t, i) => page.drawText(t, { x: 60, y: HEIGHT - 60 - i * 2 * LEADING, size: SIZE, font }));
  draw({ page, font });
  return doc.save();
}

test("when a row gets too tall for the page, the last rows go on on a new one", async () => {
  const top = topFor(ROWS, 768);
  const before = await tablePdf({ rows: ROWS, xs: FITTED, top, draw: title });
  const [now, ...cell] = LONGER;
  const result = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${now}`, { allowOverflow: false });
  assert.ok(result.bytes, "it's written");
  assert.deepEqual([pagesOf(result.bytes), result.newPage, result.lastPage], [2, 1, null]);
  assertSame(result.bytes, await tablePdf({ rows: change(ROWS, 1, 1, cell).slice(0, -1), xs: FITTED, top, draw: title }));
  assertSame(result.bytes, await tablePdf({ rows: ROWS.slice(-1), xs: FITTED, top: firstLine(result.bytes, 1) }), 1);
});

test("borders that are drawn cell by cell, and the shade of a row, go over with it", async () => {
  const [top, fills] = [topFor(ROWS, 768), ROWS.map((_, i) => (i % 2 ? null : [0.9, 0.9, 1]))];
  const before = await tablePdf({ rows: ROWS, xs: FITTED, top, pieces: true, fills, draw: title });
  const { bytes } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
  assert.ok(bytes, "it's written");
  const [rows, drawings] = [change(ROWS, 1, 1, LONGER.slice(1)).slice(0, -1), (page) => shownOn(bytes, page).filter(([what]) => what === "drawing")];
  const end = topsOf(rows, top, 6).at(-1);
  assert.ok(Math.max(...drawings(0).map((d) => d[4])) < end + 1, "nothing is left of it under the last row");
  assert.ok(drawings(0).some((d) => d[4] - d[2] < 1.5 && d[4] > end), "that has its line");
  assert.deepEqual(drawings(1).filter((d) => d[4] - d[2] > 20).map((d) => Math.round(d[4] - d[2])).sort((a, b) => a - b), [26, 27, 27, 27, 27, 27, 27], "its shade, and six sides with the line they end in");
});

test("what's under the table goes over before any of its rows", async () => {
  const under = (from, y) => ({ text }) => ["First under it.", "Second under it.", "Third under it."].slice(from).forEach((t, i) => text(t, 60, y + i * 2 * LEADING));
  const top = topFor(ROWS, 650);
  const before = await tablePdf({ rows: ROWS, xs: FITTED, top, draw: (page) => { title(page); under(0, 700)(page); } });
  const { bytes, newPage } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
  assert.equal(newPage, 1);
  const rows = change(ROWS, 1, 1, LONGER.slice(1));
  assertSame(bytes, await tablePdf({ rows, xs: FITTED, top, draw: (page) => { title(page); page.text("First under it.", 60, 700 + LEADING); page.text("Second under it.", 60, 700 + 3 * LEADING); } }));
  assert.deepEqual(shownOn(bytes, 1).map(([word]) => word), ["Third", "under", "it."]);
});

test("what goes over from a coloured sheet to a new page is on that colour there too", async () => {
  const before = await onSheet(await tablePdf({ rows: ROWS, xs: FITTED, top: topFor(ROWS, 650), draw(page) {
    title(page);
    [700, 728, 756].forEach((y, i) => page.text(["First under it.", "Second under it.", "Third under it."][i], 60, y));
  } }), [1, 0.97, 0.9]);
  const { bytes, newPage } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
  assert.equal(newPage, 1);
  assert.deepEqual(shownOn(bytes, 1).map(([word]) => word).filter((word) => word !== "drawing"), ["Third", "under", "it."]);
  for (const color of coloursAt(bytes, 1, [[20, 20], [300, 400]])) assert.ok(isNear(color, [255, 247, 230]), String(color));
});

test("a row that doesn't fit any more itself goes over whole, with what was typed", async () => {
  const top = topFor(ROWS, 768);
  const before = await tablePdf({ rows: ROWS, xs: FITTED, top, draw: title });
  const { bytes, newPage } = await replaceParagraph(before, paraOf(before, "Use 6 for it"), `Use 6 for it${LONGER[0]}`, { allowOverflow: false });
  assert.equal(newPage, 1);
  assertSame(bytes, await tablePdf({ rows: ROWS.slice(0, -1), xs: FITTED, top, draw: title }));
  const row = change(ROWS, 6, 1, ["Use 6 for it that is used for", "much more"]).slice(-1);
  assertSame(bytes, await tablePdf({ rows: row, xs: FITTED, top: firstLine(bytes, 1) }), 1);
});

test("rows joined by a merged cell go over together", async () => {
  const [rows, merged] = [change(ROWS, 6, 0, [""]), [[5, 0]]];
  const top = topFor(rows, 768);
  const before = await tablePdf({ rows, xs: FITTED, top, merged, draw: title });
  const { bytes } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
  const texts = (page) => shownOn(bytes, page).map(([word]) => word).filter((word) => NAMES.includes(word));
  assert.deepEqual([texts(0), texts(1)], [NAMES.slice(0, 5), ["Glue"]]);
});

test("the rows go to the top of the next page, and its text moves down", async () => {
  const lines = ["The next page starts here.", "And it goes on."];
  const before = await withPageAfter(await tablePdf({ rows: ROWS, xs: FITTED, top: topFor(ROWS, 768), draw: title }), lines);
  const { bytes, newPage, lastPage } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
  assert.deepEqual([pagesOf(bytes), newPage, lastPage], [2, null, 1]);
  const [name, first, second] = ["Pins", "The", "And"].map((word) => shownOn(bytes, 1).find(([w]) => w === word)[2]);
  assert.ok(name < first && Math.abs(second - first - 2 * LEADING) < 0.5, `${name} ${first} ${second}`);
});

test("the last page that changed is the furthest one, also when the row that got longer moved less than the rows that went over", async () => {
  const top = topFor(ROWS, 768);
  let before = await tablePdf({ rows: ROWS, xs: FITTED, top, draw: title });
  before = await withPageAfter(before, Array.from({ length: 25 }, (_, i) => `Line ${i} of page two`));
  before = await withPageAfter(before, Array.from({ length: 18 }, (_, i) => `Line ${i} of page three`), ({ page, font }) => {
    page.drawRectangle({ x: 60, y: 80, width: 300, height: 155, color: rgb(0.2, 0.4, 0.8) });
    page.drawText("The blue box", { x: 70, y: 150, size: SIZE, font });
  });
  before = await withPageAfter(before, ["The last page"]);
  const { bytes, newPage, lastPage } = await replaceParagraph(before, paraOf(before, "Use 5 for it"), `Use 5 for it${" and it has more to say".repeat(5)}`, { allowOverflow: false });
  const lastLine = (page) => shownOn(bytes, page).some(([word]) => word === "last");
  assert.ok(lastLine(3) && readBoxes(bytes, 3).some(([x0, , x1]) => near(x0, 60) && near(x1, 360)), "the box on page 3 went over to page 4");
  assert.deepEqual([newPage, lastPage], [null, 3]);
});

test("a link in a row that goes over goes along", async () => {
  const top = topFor(ROWS, 768);
  const doc = await PDFDocument.load(await tablePdf({ rows: ROWS, xs: FITTED, top, draw: title }));
  const { context } = doc;
  const link = context.obj({ Type: "Annot", Subtype: "Link", Rect: [66, HEIGHT - 764, 90, HEIGHT - 746], A: { S: "URI", URI: PDFString.of("https://example.org/") } });
  doc.getPage(0).node.addAnnot(context.register(link));
  const before = await doc.save();
  const { bytes } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
  const read = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    assert.equal(read.loadPage(0).getLinks().length, 0);
    const [only] = read.loadPage(1).getLinks();
    const pins = shownOn(bytes, 1).find(([word]) => word === "Pins");
    assert.ok(only.getBounds()[1] < pins[2] && only.getBounds()[3] > pins[2] - 1, String(only.getBounds()));
  } finally { read.destroy(); }
});

test("two cells of a row that goes over are edited together", async () => {
  const top = topFor(ROWS, 768);
  const before = await tablePdf({ rows: ROWS, xs: FITTED, top, draw: title });
  const paras = withSharedStyles(["Pins", "Use 6 for it"].map((text) => paraOf(before, text)));
  const edits = ["Pins, needles", `Use 6 for it${LONGER[0]}`].map((text, i) => [{ runs: [{ text, style: paras[i].runs[0].style }] }]);

  const { bytes, newPage } = await replaceParagraphs(before, paras, edits, { allowOverflow: false });

  assert.equal(newPage, 1);
  assertSame(bytes, await tablePdf({ rows: ROWS.slice(0, -1), xs: FITTED, top, draw: title }));
  const row = [["Pins, needles"], ["Use 6 for it that is used for", "much more"], ["6.50"]];
  assertSame(bytes, await tablePdf({ rows: [row], xs: FITTED, top: firstLine(bytes, 1) }), 1);
});

test("an edit above a row that went over still has the room there was", async () => {
  const top = topFor(ROWS, 768);
  const before = await tablePdf({ rows: ROWS, xs: FITTED, top, draw: title });
  const paras = withSharedStyles(["Use 1 for it", "Use 6 for it"].map((text) => paraOf(before, text)));
  const edits = paras.map((para) => [{ runs: [{ text: `${para.text}${LONGER[0]}`, style: para.runs[0].style }] }]);

  const { bytes } = await replaceParagraphs(before, paras, edits, { allowOverflow: false });

  assertSame(bytes, await tablePdf({ rows: change(ROWS, 1, 1, LONGER.slice(1)).slice(0, -1), xs: FITTED, top, draw: title }));
});

test("find and replace goes on in a row that went over", async () => {
  const before = await tablePdf({ rows: ROWS, xs: FITTED, top: topFor(ROWS, 768), draw: title });
  const { bytes, replaced, problems } = await replaceAll(before, await findAll(before, "6"), "6 and a lot more than that");
  assert.deepEqual([replaced, problems], [2, []]);
  const over = shownOn(bytes, 1).map(([word]) => word).join(" ");
  assert.match(over, /Pins/);
  assert.equal(over.match(/lot/g).length, 2);
});

for (const [what, line, size] of [["heading", "What they cost", 14], ["caption", "Table 3: what they cost", SIZE]]) {
  test(`a ${what} right above a table goes over with it`, async () => {
    const rows = change(ROWS.slice(0, 2), 0, 1, ["What it is for,", "or may be"]); // (it shows the line spacing)
    const top = topFor(rows, 768);
    const over = (y) => ({ page, font }) => page.drawText(line, { x: 60, y: HEIGHT - y, size, font });
    const before = await tablePdf({ rows, xs: FITTED, top, draw: (shown) => { title(shown); shown.text("Pens are the cheapest.", 60, top - 50); over(top - 12)(shown); } });
    const { bytes, newPage } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
    assert.equal(newPage, 1);
    assert.deepEqual(shownOn(bytes, 0).map(([word]) => word), [TITLE, "Pens are the cheapest."].flatMap((t) => t.split(" ")));
    const start = firstLine(bytes, 1);
    assertSame(bytes, await tablePdf({ rows: change(rows, 1, 1, LONGER.slice(1)), xs: FITTED, top: start, draw: over(start - 12) }), 1);
  });
}

test("a bold line above a table with a bold header goes over with it", async () => {
  const [header, ...rest] = ROWS.slice(0, 2);
  const rows = [header.map(() => [""]), ...rest];
  const top = topFor(rows, 768);
  const draw = (shown) => {
    title(shown);
    const font = shown.page.doc.embedStandardFont(StandardFonts.HelveticaBold);
    const bold = (text, x, y) => shown.page.drawText(text, { x, y: HEIGHT - y, size: SIZE, font });
    header.forEach(([text], c) => bold(text, FITTED[c] + 6, top + 16));
    bold("What they cost", 60, top - 12);
  };
  const before = await tablePdf({ rows, xs: FITTED, top, draw });
  const { bytes } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
  assert.deepEqual(shownOn(bytes, 0).map(([word]) => word), TITLE.split(" "));
});

test("a title that's only a row of a table with the panel under it isn't written out of its box when that goes over", async () => {
  const before = await tablePdf({ rows: [[["What it is for"]], [TWO_LINES]], xs: FITTED.slice(1, 3), top: 80, extra: [0, 620] });
  const para = paraOf(before, "What it is for");
  assert.ok(para.layout.cell);
  const { bytes, overflows } = await replaceParagraph(before, para, `${para.text}, and what else it may be used for`, { allowOverflow: false });
  assert.deepEqual([bytes, overflows], [null, true]);
});

test("cards side by side that are read as a table still grow when the ones under them go over", async () => {
  const [wide, high] = [230, 60];
  const card = ({ page, text }, x, y, lines, height = high) => {
    page.drawRectangle({ x, y: HEIGHT - y - height, width: wide, height, color: rgb(1, 1, 1), borderColor: rgb(0.8, 0.8, 0.8), borderWidth: 1 });
    lines.forEach((t, i) => text(t, x + 10, y + 16 + i * LEADING));
  };
  const cards = [["Words to share", "One name says it all"], ["Known to work", "Others tried it"], ["Easy to change", "Without breaking it"], ["Quick to learn", "By looking at them"]];
  const onPage = (own) => (shown) => { title(shown); own.forEach(([lines, height], i) => card(shown, i % 2 ? 300 : 60, i < 2 ? 630 : 700, lines, height)); };
  const before = await tablePdf({ rows: [], draw: onPage(cards.map((lines) => [lines])) });
  const para = paraOf(before, "One name says it all");
  assert.ok(para.layout.cell, "they are read as a table");
  const { bytes, newPage } = await replaceParagraph(before, para, `${para.text} in only one or two words, and nobody asks`, { allowOverflow: false });
  assert.equal(newPage, 1);
  const [box] = readBoxes(bytes, 0).filter(([x0]) => near(x0, 60, 2));
  assert.ok(near(box[3], 630 + high + LEADING, 1.5), `the card got a line taller: ${box}`);
});

test("a picture beside a table goes over with it", async () => {
  const [xs, rows] = [[330, 430, 540], [["State", "Next"], ["start", "middle"], ["middle", "end"], ["end", "none"]].map((row) => row.map((t) => [t]))];
  const top = topFor(rows, 768);
  const withPicture = (at) => async ({ page }) => page.drawImage(await page.doc.embedPng(DOT), { x: 60, y: HEIGHT - at - 90, width: 240, height: 90 });
  const before = await tablePdf({ rows, xs, top, draw: async (shown) => { title(shown); await withPicture(top)(shown); } });
  const para = paragraphsOn(before, 0).find((p) => p.text === "end" && p.layout.cell.rect[0] > 400);
  const { bytes, newPage } = await replaceParagraph(before, para, "end or, when nothing else is left to do, the start again", { allowOverflow: false });
  assert.ok(bytes, "it's written");
  assert.equal(newPage, 1);
  assert.deepEqual(shownOn(bytes, 0).map(([what]) => what), TITLE.split(" "), "only the title stays");
  const [[, x0, y0, x1, y1]] = shownOn(bytes, 1).filter(([what]) => what === "picture");
  assert.deepEqual([x0, x1, y1 - y0].map(Math.round), [60, 300, 90]);
  assert.deepEqual(shownOn(bytes, 1).filter(([what]) => !["picture", "drawing"].includes(what)).map(([word]) => word).sort(),
    "State Next start middle middle end or, when nothing else is left to do, the start again end none".split(" ").sort());
});

test("a sentence above a table stays where it is", async () => {
  const rows = ROWS.slice(0, 2);
  const top = topFor(rows, 768);
  const before = await tablePdf({ rows, xs: FITTED, top, draw: (shown) => { title(shown); shown.text("Pens are the cheapest.", 60, top - 12); } });
  const { bytes } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
  assert.deepEqual(shownOn(bytes, 0).map(([word]) => word), [...TITLE.split(" "), "Pens", "are", "the", "cheapest."]);
});

test("what a paragraph above a table pushes over the page's end are whole rows", async () => {
  const top = topFor(ROWS, 768);
  const lines = ["This is what the things on the list are for, in one line or in", "two of them."];
  const above = (texts) => ({ text }) => texts.forEach((t, i) => text(t, 60, top - 30 + i * LEADING));
  const before = await tablePdf({ rows: ROWS, xs: FITTED, top, draw: (shown) => { title(shown); above(lines)(shown); } });
  const para = paraOf(before, lines.join(" "));
  const typed = "It says for each of them what it can be used for and what it costs.";
  const { bytes, newPage, pushed } = await replaceParagraph(before, para, `${lines.join(" ")} ${typed}`, { allowOverflow: false });
  assert.equal(newPage, 1);
  assert.ok(near(pushed, LEADING, 0.5), `one line more: ${pushed}`);
  assertSame(bytes, await tablePdf({ rows: ROWS.slice(0, -1), xs: FITTED, top: top + LEADING, draw: (shown) => { title(shown); above([lines[0], "two of them. It says for each of them what it can be used", "for and what it costs."])(shown); } }));
  assertSame(bytes, await tablePdf({ rows: ROWS.slice(-1), xs: FITTED, top: firstLine(bytes, 1) }), 1);
});

/** The page on a coloured sheet that's smaller than the paper. */
async function onSheet(bytes, color) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, HEIGHT]);
  page.drawRectangle({ x: 40, y: HEIGHT - 770, width: 520, height: 740, color: rgb(...color) });
  page.drawPage(await doc.embedPage((await PDFDocument.load(bytes)).getPage(0)));
  return doc.save();
}
for (const [what, color] of [["white", [1, 1, 1]], ["tinted", [1, 0.97, 0.9]]]) {
  test(`a table on a ${what} sheet behind all of the page's text can be cut too`, async () => {
    const rows = ROWS;
    const before = await onSheet(await tablePdf({ rows, xs: FITTED, top: topFor(rows, 768), draw: title }), color);
    const { bytes, newPage } = await replaceParagraph(before, paraOf(before, "Use 6 for it"), `Use 6 for it${LONGER[0]}`, { allowOverflow: false });
    assert.equal(newPage, 1);
    const names = (page) => shownOn(bytes, page).map(([word]) => word).filter((word) => NAMES.includes(word));
    assert.deepEqual([names(0), names(1)], [NAMES.slice(0, -1), NAMES.slice(-1)]);
    const [behindRow, below] = coloursAt(bytes, 1, [[63, Math.round(firstLine(bytes, 1)) + 10], [300, 400]]);
    assert.ok(isNear(behindRow, color.map((v) => v * 255)), "its part of the sheet is behind the row");
    assert.ok(isNear(below, [255, 255, 255]), "and nowhere else");
  });
}

test("a cell with a clip in that of the table goes over, and the table's sides still end at the cut", async () => {
  const top = topFor(ROWS, 768);
  const clipped = ({ page, tops, font }) => { // the last row's name, as a browser prints it
    const within = ([x0, y0, x1, y1]) => [rectangle(x0, HEIGHT - y1, x1 - x0, y1 - y0), clip(), endPath()];
    page.pushOperators(pushGraphicsState(), ...within([60, tops[0], 388, tops[7]]), ...within([63, tops[6] + 3, 110, tops[7] - 3]));
    page.drawText("Pins", { x: 66, y: HEIGHT - tops[6] - 16, size: SIZE, font });
    page.pushOperators(popGraphicsState());
  };
  const rows = change(ROWS, 6, 0, [""]);
  const before = await tablePdf({ rows, xs: FITTED, top, draw: (shown) => { title(shown); clipped(shown); } });
  const { bytes, newPage } = await replaceParagraph(before, paraOf(before, "Use 1 for it"), `Use 1 for it${LONGER[0]}`, { allowOverflow: false });
  assert.equal(newPage, 1);
  assertSame(bytes, await tablePdf({ rows: change(ROWS, 1, 1, LONGER.slice(1)).slice(0, -1), xs: FITTED, top, draw: title }));
  assertSame(bytes, await tablePdf({ rows: ROWS.slice(-1), xs: FITTED, top: firstLine(bytes, 1) }), 1);
});

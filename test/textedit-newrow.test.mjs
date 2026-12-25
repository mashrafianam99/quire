// Typing in a table's empty cells, and adding and deleting its rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, PDFString, StandardFonts, beginText, clip, degrees, endPath, endText, fill, popGraphicsState, pushGraphicsState, rectangle, rgb, setFillingColor, setFontAndSize, setTextMatrix, showText } from "pdf-lib";
import * as mupdf from "mupdf";
import { newParagraph, paragraphsOn, replaceParagraph } from "../src/textedit-pdf.js";
import { readAll } from "../src/textedit-read.js";
import { replaceParagraphs } from "../src/textedit-several.js";
import { addRow, deleteRow } from "../src/textedit-tablerows.js";
import { DOT, HEIGHT, LEADING, SIZE, XS, assertSame, coloursAt, heightOf, isNear, near, shownOn, tablePdf, topsOf } from "./tables.mjs";

/** The table's middle column has two lines somewhere, which show how far apart lines are; `cells` go in the row under it. */
const withRow = (...cells) => [
  [["Drink"], ["What it is made of"], ["Price"]],
  [["Tea"], ["Leaves of the tea plant in", "water that has just boiled"], ["2.50"]],
  cells,
  [["Water"], ["Water"], ["0.50"]],
];

/** Type `text` where nothing is, at [x, y] from the page's top left corner. */
async function typeAt(bytes, [x, y], text) {
  const { bytes: typed, ...result } = await replaceParagraph(bytes, newParagraph(bytes, 0, [x, HEIGHT - y]), text, { allowOverflow: false });
  assert.ok(typed, "it's refused");
  return { typed, ...result };
}

// ---------- typing in an empty cell ----------

test("text typed in an empty cell is where the table would have it", async () => {
  const bytes = await tablePdf({ rows: withRow(["Coffee"], [], ["3.00"]) });
  const [, , top] = topsOf(withRow(["Coffee"], [], ["3.00"]), 100);

  const { typed } = await typeAt(bytes, [XS[1] + 90, top + 20], "Roasted beans");

  assertSame(typed, await tablePdf({ rows: withRow(["Coffee"], ["Roasted beans"], ["3.00"]) }));
});

test("its row gets taller when the text needs more lines", async () => {
  const bytes = await tablePdf({ rows: withRow(["Coffee"], [], ["3.00"]) });
  const [, , top] = topsOf(withRow(["Coffee"], [], ["3.00"]), 100);

  const { typed } = await typeAt(bytes, [XS[1] + 90, top + 20], "Roasted and ground beans in water that has just boiled");

  assertSame(typed, await tablePdf({ rows: withRow(["Coffee"], ["Roasted and ground beans in water", "that has just boiled"], ["3.00"]) }));
});

for (const [name, table] of [
  ["centred", { align: [0, 0.5, 0] }],
  ["on the right", { align: [0, 1, 0] }],
  ["in the middle of the row", { valign: 0.5, extra: [0, 0, 20, 0] }],
]) {
  test(`text typed in an empty cell is set like its column's: ${name}`, async () => {
    const bytes = await tablePdf({ ...table, rows: withRow(["Coffee"], [], ["3.00"]) });
    const [, , top] = topsOf(withRow(["Coffee"], [], ["3.00"]), 100);

    const { typed } = await typeAt(bytes, [XS[1] + 30, top + 12], "Roasted beans");

    assertSame(typed, await tablePdf({ ...table, rows: withRow(["Coffee"], ["Roasted beans"], ["3.00"]) }));
  });
}

test("it looks like the text of the rows, not like the header", async () => {
  const doc = await PDFDocument.create();
  const [plain, bold] = [await doc.embedFont(StandardFonts.TimesRoman), await doc.embedFont(StandardFonts.HelveticaBold)];
  const page = doc.addPage([600, HEIGHT]);
  page.drawRectangle({ x: 60, y: HEIGHT - 126, width: 320, height: 26, color: rgb(0.1, 0.2, 0.5) });
  for (const y of [100, 126, 152, 178]) page.drawLine({ start: { x: 60, y: HEIGHT - y }, end: { x: 380, y: HEIGHT - y } });
  for (const x of [60, 180, 380]) page.drawLine({ start: { x, y: HEIGHT - 100 }, end: { x, y: HEIGHT - 178 } });
  const text = (t, x, y, options) => page.drawText(t, { x, y: HEIGHT - y, size: SIZE, font: plain, ...options });
  text("Drink", 66, 116, { font: bold, color: rgb(1, 1, 1) });
  text("Price", 186, 116, { font: bold, color: rgb(1, 1, 1) });
  text("Tea", 66, 142, { color: rgb(0.6, 0, 0) });
  text("Coffee", 66, 168, { color: rgb(0.6, 0, 0) });

  const para = newParagraph(await doc.save(), 0, [300, HEIGHT - 142]); // its column has no other text than the header's

  assert.deepEqual([para.font.bold, para.color.map((v) => Number(v.toFixed(1)))], [false, [0.6, 0, 0]]);
  assert.ok(near(para.layout.firstPage[0], 186, 0.5), `it starts at ${para.layout.firstPage[0]}, the header above it at 186`);
});

test("on a full page the row of an empty cell goes over to the next page when it gets taller", async () => {
  const rows = withRow(["Coffee"], [], ["3.00"]);
  const top = HEIGHT - 40 - topsOf(rows, 0).at(-1); // the page has room for one more line at most
  const bytes = await tablePdf({ rows, top, draw: ({ text }) => text("What there is to drink", 60, 80) });

  const { typed, newPage } = await typeAt(bytes, [XS[1] + 90, topsOf(rows, top)[2] + 12],
    "Roasted and ground beans in water that has just boiled, then left to stand for four minutes, which gives a cup that tastes of more than hot water, or so they say");

  assert.equal(newPage, 1);
  const words = [0, 1].map((page) => shownOn(typed, page));
  const [coffee, roasted, second] = ["Coffee", "Roasted", "that"].map((word) => words[1].find(([w]) => w === word));
  assert.ok(coffee && near(roasted[2], coffee[2]), `the next page has ${words[1].map(([w]) => w).join(" ")}`);
  assert.ok(near(second[2] - roasted[2], LEADING, 0.1), `its lines are ${second[2] - roasted[2]} apart`);
  assert.ok(!words[0].some(([w]) => w === "Coffee"));
});

test("where a cell has a picture, new text starts where it's typed", async () => {
  const rows = withRow(["Coffee"], [], ["3.00"]);
  const [, , top, bottom] = topsOf(rows, 100);
  const bytes = await tablePdf({ rows, draw: ({ page }) => page.drawCircle({ x: XS[1] + 20, y: HEIGHT - (top + bottom) / 2, size: 5, color: rgb(0.8, 0, 0) }) });

  const para = newParagraph(bytes, 0, [XS[1] + 90, HEIGHT - (top + 13)]);

  assert.ok(near(para.layout.firstPage[0], XS[1] + 90, 0.1), `it starts at ${para.layout.firstPage[0]}`);
});

// ---------- adding a row ----------

const ROWS = withRow(["Coffee"], ["Roasted beans in hot water"], ["3.00"]);
const EMPTY = [[""], [""], [""]];
const TOPS = topsOf(ROWS, 100);
const [BLUE, SAND, WHITE] = [[0.2, 0.3, 0.6], [0.97, 0.94, 0.88], [1, 1, 1]];
const inBytes = (color) => color.map((v) => Math.round(v * 255));
/** `rows` with an empty one under row `r`. */
const withEmpty = (rows, r) => [...rows.slice(0, r + 1), EMPTY, ...rows.slice(r + 1)];

/** The paragraph with this text. */
const paraOf = (bytes, text, pageIndex = 0) => paragraphsOn(bytes, pageIndex).find((p) => p.text === text);
/** New text in the first cell of a row that was added, from addRow's `place`. */
const emptyCellIn = (bytes, { pageIndex, x, y }) => newParagraph(bytes, pageIndex, [x, HEIGHT - y]);
/** The page's tables as they're read: each cell's place and text. */
function cellsOn(bytes, pageIndex = 0) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const tables = new Set(readAll(doc.loadPage(pageIndex)).lines.map((l) => l.cell?.table).filter(Boolean));
    return [...tables].flatMap((t) => t.cells.map(({ rect, lines }) => `${rect.map((v) => Math.round(v))} ${lines.map((l) => l.text.trim()).join(" ")}`));
  } finally {
    doc.destroy();
  }
}

for (const [r, name] of ["Drink", "Tea", "Coffee", "Water"].entries()) {
  test(`a row added under "${name}" is empty, and what's below goes down`, async () => {
    const under = ({ text, tops }) => text("What's under the table", 60, tops.at(-1) + 30);
    const bytes = await tablePdf({ rows: ROWS, draw: under });

    const { bytes: added } = await addRow(bytes, paraOf(bytes, name));

    assertSame(added, await tablePdf({ rows: withEmpty(ROWS, r), draw: under }));
  });

  test(`with borders drawn cell by cell, the row added under "${name}" has cells like the others`, async () => {
    const bytes = await tablePdf({ rows: ROWS, pieces: true });

    const { bytes: added } = await addRow(bytes, paraOf(bytes, name));

    assert.deepEqual(cellsOn(added), cellsOn(await tablePdf({ rows: withEmpty(ROWS, r), pieces: true })));
  });
}

test("a row added under the header looks like the rows, not like the header", async () => {
  const bytes = await tablePdf({ rows: ROWS, fills: [BLUE, SAND, WHITE, SAND] });

  const { bytes: added } = await addRow(bytes, paraOf(bytes, "Drink"));

  const [header, row, next] = coloursAt(added, 0, [[300, TOPS[1] - 3], [300, TOPS[1] + 13], [300, TOPS[1] + 26 + 3]]);
  assert.ok(isNear(header, inBytes(BLUE)) && isNear(row, inBytes(SAND)) && isNear(next, inBytes(SAND)), `${header} | ${row} | ${next}`);
});

test("a row added under another has the shade of that", async () => {
  const bytes = await tablePdf({ rows: ROWS, fills: [BLUE, WHITE, SAND, WHITE] });

  const { bytes: added } = await addRow(bytes, paraOf(bytes, "Coffee"));

  const [row, next] = coloursAt(added, 0, [[300, TOPS[3] + 13], [300, TOPS[3] + 26 + 3]]);
  assert.ok(isNear(row, inBytes(SAND)) && isNear(next, inBytes(WHITE)), `${row} | ${next}`);
});

/** Which rows' edges show a thick blue line, as heights from the top of the table. */
const thickLines = (bytes, heights) => coloursAt(bytes, 0, heights.map((y) => [300, y - 2])).map((c) => isNear(c, inBytes(BLUE)));

for (const [name, options, colour, paper] of [
  ["on white paper", {}, [217, 217, 217], [255, 255, 255]],
  ["on a dark page", { ink: { color: rgb(1, 1, 1), opacity: 0.2 }, under: ({ page }) => page.drawRectangle({ x: 0, y: 0, width: 600, height: HEIGHT, color: rgb(0, 0, 0) }) }, [51, 51, 51], [0, 0, 0]],
]) {
  test(`a new row's line is as faint as the table's see-through ones: ${name}`, async () => {
    const rows = withRow(["Coffee"], [], ["3.00"]);
    const bytes = await tablePdf({ rows, ink: { color: rgb(0, 0, 0), opacity: 0.15 }, ...options });
    const under = topsOf(rows, 100)[3];

    const { bytes: added } = await addRow(bytes, paraOf(bytes, "Coffee"));

    // the line is 1 pt thick, and half on each of the two pixels there
    const half = colour.map((v, i) => (v + paper[i]) / 2);
    const shown = coloursAt(added, 0, [[XS[1] + 90, under - 1], [XS[1] + 90, under]]);
    assert.ok(shown.every((c) => isNear(c, half)), `it's ${shown.join(" and ")}, not ${half}`);
  });
}

test("the lines under a header and around a table stay where they belong", async () => {
  const thick = ({ page, tops }) => { for (const y of [tops[1], tops.at(-1)]) page.drawLine({ start: { x: 60, y: HEIGHT - y }, end: { x: 540, y: HEIGHT - y }, thickness: 5, color: rgb(...BLUE) }); };
  const bytes = await tablePdf({ rows: ROWS, draw: thick });

  const [underHeader, underLast] = await Promise.all(["Drink", "Water"].map((name) => addRow(bytes, paraOf(bytes, name))));

  const edges = (r) => topsOf(withEmpty(ROWS, r), 100);
  assert.deepEqual(thickLines(underHeader.bytes, edges(0)), [false, true, false, false, false, true]);
  assert.deepEqual(thickLines(underLast.bytes, edges(3)), [false, true, false, false, false, true]);
});

test("on a full page a row added there goes over to the next page with what's below it", async () => {
  const top = HEIGHT - 40 - topsOf(ROWS, 0).at(-1);
  const bytes = await tablePdf({ rows: ROWS, top, draw: ({ text }) => text("What there is to drink", 60, 80) });

  const { bytes: added, place, newPage } = await addRow(bytes, paraOf(bytes, "Coffee"));

  assert.equal(newPage, 1);
  const names = [0, 1].map((page) => shownOn(added, page).map(([word]) => word).filter((word) => ["Drink", "Tea", "Coffee", "Water"].includes(word)));
  assert.deepEqual(names, [["Drink", "Tea", "Coffee"], ["Water", "Water"]]);
  assert.ok(emptyCellIn(added, place).layout.cell && place.pageIndex === 0, "the new row is where it was asked for");
});

for (const [name, rows, xs] of [
  ["whose other cells are empty", [["Name", "Note"], ["Alpha", "x1"], ["Bravo", ""], ["Delta", ""]], [60, 200, 380]],
  ["of a table with one column", [["Alpha"], ["Bravo"], ["Charlie"], ["Delta"]], [60, 380]],
]) {
  test(`a row can be added under the last one on a full page, ${name}`, async () => {
    const cells = rows.map((row) => row.map((cell) => [cell]));
    const bytes = await tablePdf({ rows: cells, xs, top: HEIGHT - 40 - topsOf(cells, 0).at(-1) });

    const { bytes: added, place, newPage } = await addRow(bytes, paraOf(bytes, "Delta"));

    assert.equal(newPage, 1);
    const names = [0, 1].map((page) => shownOn(added, page).map(([word]) => word).filter((word) => rows.some(([first]) => first === word)));
    assert.deepEqual([...new Set(names.flat())], rows.map(([first]) => first), "every row is there");
    assert.equal(names[1].at(-1), "Delta");
    assert.ok(emptyCellIn(added, place).layout.cell && place.pageIndex === 1, "text can be typed in the new row");
  });
}

test("the last row of a table that runs off the page can be changed like other text", async () => {
  const cells = [["Alpha"], ["Bravo"], ["Charlie"], ["Delta"]].map((row) => row.map((cell) => [cell]));
  const bytes = await tablePdf({ rows: cells, xs: [60, 380], top: 700 });

  const para = paraOf(bytes, "Delta");

  assert.ok(para && !para.layout.cell);
  const { bytes: typed } = await replaceParagraph(bytes, para, "Echo");
  assert.ok(shownOn(typed).some(([word]) => word === "Echo"));
});

test("a row can't be added in the middle of a cell that's joined across rows, but under it", async () => {
  const rows = [ROWS[0], [["Hot"], ...ROWS[1].slice(1)], [[""], ...ROWS[2].slice(1)], ROWS[3]];
  const table = { rows, merged: [[1, 0]] };
  const bytes = await tablePdf(table);

  await assert.rejects(addRow(bytes, paraOf(bytes, "2.50")), (err) => err.unsupported && /joined/.test(err.message));
  const { bytes: added } = await addRow(bytes, paraOf(bytes, "3.00"));

  assert.deepEqual(cellsOn(added), cellsOn(await tablePdf({ ...table, rows: withEmpty(rows, 2) })));
});

test("where there's no line between rows, none is added", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, HEIGHT]);
  for (const [x, y, name] of [[60, 100, "One"], [320, 100, "Two"], [60, 170, "Three"], [320, 170, "Four"]]) {
    page.drawRectangle({ x, y: HEIGHT - y - 50, width: 240, height: 50, borderWidth: 1, borderColor: rgb(0.6, 0.6, 0.6) });
    page.drawText(name, { x: x + 10, y: HEIGHT - y - 28, size: SIZE, font });
  }
  const bytes = await doc.save();

  for (const name of ["One", "Four"]) await assert.rejects(addRow(bytes, paraOf(bytes, name)), (err) => err.unsupported && /line/.test(err.message));
});

/** A box with round corners, as drawSvgPath takes it. */
const rounded = (w, h, r) => `M ${r} 0 H ${w - r} Q ${w} 0 ${w} ${r} V ${h - r} Q ${w} ${h} ${w - r} ${h} H ${r} Q 0 ${h} 0 ${h - r} V ${r} Q 0 0 ${r} 0 Z`;
/** A page with a diagram: `boxes` ([x, y, width, name], each 17 high) and the `lines` ([x0, y0, x1, y1]) that join them. */
async function diagram(boxes, lines) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, HEIGHT]);
  const color = rgb(0.2, 0.4, 0.6);
  for (const [x0, y0, x1, y1] of lines) page.drawLine({ start: { x: x0, y: HEIGHT - y0 }, end: { x: x1, y: HEIGHT - y1 }, thickness: 1, color });
  for (const [x, y, width, name] of boxes) {
    page.drawSvgPath(rounded(width, 17, 5), { x, y: HEIGHT - y, borderWidth: 1, borderColor: color });
    page.drawText(name, { x: x + 6, y: HEIGHT - y - 12, size: 8, font });
  }
  return doc.save();
}
for (const [what, boxes, lines, name] of [
  ["one under the other", ["Usability", "Efficiency", "Portability", "Reliability"].map((t, i) => [93, 145 + i * 23, 125, t]),
    [[84, 140, 84, 222.5], ...[0, 1, 2, 3].map((i) => [84, 153.5 + i * 23, 93, 153.5 + i * 23])], "Efficiency"],
  ["side by side", ["Class", "Object", "Component", "Deployment"].map((t, i) => [64 + i * 56, 264, 53, t]),
    [[90, 252, 258, 252], ...[0, 1, 2, 3].map((i) => [90 + i * 56, 252, 90 + i * 56, 264])], "Object"],
]) {
  test(`the boxes of a diagram, ${what} and joined by lines, aren't rows`, async () => {
    const bytes = await diagram(boxes, lines);
    assert.ok(paraOf(bytes, name).layout.cell, "they look like a table");

    for (const change of [addRow, deleteRow]) await assert.rejects(change(bytes, paraOf(bytes, name)), (err) => err.unsupported && /line/.test(err.message), change.name);
  });
}

test("in a table without lines between its rows none is added, and none deleted", async () => {
  const header = ROWS[0];
  const [three, two] = [[["Tea", "Coffee", "Water"], ["Leaves in hot water", "Roasted beans", "From the tap"], ["2.50", "3.00", "0.50"]],
    [["Tea", "Coffee"], ["Leaves in hot water", "Roasted beans"], ["2.50", "3.00"]]];
  for (const names of [three, two]) {
    const bytes = await tablePdf({ rows: [header, names] });
    for (const change of [addRow, deleteRow]) {
      await assert.rejects(change(bytes, paraOf(bytes, "Coffee")), (err) => err.unsupported && /line/.test(err.message), `${change.name} with ${names[0].length} rows`);
    }
    await assert.rejects(addRow(bytes, paraOf(bytes, "Drink")), (err) => err.unsupported && /line/.test(err.message));
  }
});

test("a row whose cells have two paragraphs each is one row where the others have lines between them", async () => {
  const rows = [ROWS[0], [["Tea", "Coffee"], ["Leaves in hot water", "Roasted beans"], ["2.50", "3.00"]], ROWS[3], ROWS[2]];
  const bytes = await tablePdf({ rows });

  const { bytes: added } = await addRow(bytes, paraOf(bytes, "Tea"));

  assertSame(added, await tablePdf({ rows: withEmpty(rows, 1) }));
});

test("links below a new row go down with their words", async () => {
  const doc = await PDFDocument.load(await tablePdf({ rows: ROWS }));
  const link = (y) => doc.getPage(0).node.addAnnot(doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Link", Border: [0, 0, 0],
    Rect: [66, HEIGHT - y - 20, 100, HEIGHT - y - 6], A: { S: "URI", URI: PDFString.of(`https://example.com/${Math.round(y)}`) } })));
  link(TOPS[1]);
  link(TOPS[3]);

  const { bytes: added } = await addRow(await doc.save(), paraOf(await doc.save(), "Coffee"));

  const annots = (await PDFDocument.load(added)).getPage(0).node.Annots();
  const heights = annots.asArray().map((_, i) => HEIGHT - annots.lookup(i).get(annots.lookup(i).context.obj({ Rect: 0 }).keys()[0]).asRectangle().y);
  assert.deepEqual(heights.map((y) => Math.round(y)), [TOPS[1] + 20, TOPS[3] + 26 + 20]);
});

test("rows can be added one after another without the file growing much, and typed in", async () => {
  let bytes = await tablePdf({ rows: ROWS });
  const { length } = bytes;
  let rows = ROWS;
  for (const [i, name] of ["Milk", "Juice", "Cocoa", "Soup", "Wine", "Beer"].entries()) {
    const { bytes: added, place } = await addRow(bytes, paraOf(bytes, i ? rows[2 + i][0][0] : "Coffee"));
    const typed = await replaceParagraph(added, emptyCellIn(added, place), name, { allowOverflow: false });
    bytes = typed.bytes;
    rows = withEmpty(rows, 2 + i).with(3 + i, [[name], [""], [""]]);
  }

  assertSame(bytes, await tablePdf({ rows }));
  assert.ok(bytes.length < length + 6000, `${length} bytes became ${bytes.length}`);
});

test("text that was changed before a row is added is written with it", async () => {
  const bytes = await tablePdf({ rows: ROWS });
  const para = paraOf(bytes, "Roasted beans in hot water");

  const { bytes: added, place } = await replaceParagraphs(bytes, [para], [[{ runs: [{ text: "Roasted and ground beans in water that has just boiled" }] }]], { row: "add" });

  const rows = withRow(["Coffee"], ["Roasted and ground beans in water", "that has just boiled"], ["3.00"]);
  assertSame(added, await tablePdf({ rows: withEmpty(rows, 2) }));
  const { layout } = newParagraph(added, place.pageIndex, place.point);
  assert.ok(near(layout.firstPage[1], topsOf(withEmpty(rows, 2), 100)[3] + 16, 1), `the new row's text starts at ${layout.firstPage}`);
});

test("a row can be added from the empty cell of a new one, with nothing typed in it", async () => {
  const bytes = await tablePdf({ rows: withEmpty(ROWS, 3) });
  const cell = newParagraph(bytes, 0, [100, HEIGHT - topsOf(withEmpty(ROWS, 3), 100)[4] - 13]);

  const { bytes: added, newPage, lastPage } = await replaceParagraphs(bytes, [cell], [null], { row: "add" });

  assertSame(added, await tablePdf({ rows: withEmpty(withEmpty(ROWS, 3), 4) }));
  assert.deepEqual([newPage, lastPage], [null, null]);
});

// ---------- deleting a row ----------

test("a row goes with what was typed in it, whichever of its cells are open", async () => {
  const bytes = await tablePdf({ rows: ROWS });
  const paras = ["Coffee", "3.00"].map((name) => paraOf(bytes, name));

  const result = await replaceParagraphs(bytes, paras, [[{ runs: [{ text: "Cocoa" }] }], null], { row: "delete" });

  assertSame(result.bytes, await tablePdf({ rows: without(ROWS, 2) }));
  assert.deepEqual([result.place, result.newPage, result.lastPage, result.overflows, result.usedOwnFont], [undefined, null, null, false, true]);
});

const without = (rows, r) => rows.toSpliced(r, 1);
const underIt = ({ text, tops }) => text("What's under the table", 60, tops.at(-1) + 30);

for (const [r, name] of ["Drink", "Tea", "Coffee", "Water"].entries()) {
  for (const pieces of [false, true]) {
    test(`without the row "${name}" the table is as if it never had it (borders ${pieces ? "cell by cell" : "across the table"})`, async () => {
      const fills = [BLUE, SAND, WHITE, SAND];
      const bytes = await tablePdf({ rows: ROWS, pieces, fills, draw: underIt });

      const { bytes: left } = await deleteRow(bytes, paraOf(bytes, name));

      assertSame(left, await tablePdf({ rows: without(ROWS, r), pieces, fills: without(fills, r), draw: underIt }));
    });
  }
}

test("lines and shades that reach to the outside of the table's sides go with their row", async () => {
  const wide = 3; // as thick as the sides are, so what's drawn from side to side starts half of that outside them
  const outside = ({ page, tops }, fills) => {
    const from = (y) => ({ x: XS[0] - wide / 2, y: HEIGHT - y, width: XS.at(-1) - XS[0] + wide });
    fills.forEach((color, r) => page.drawRectangle({ ...from(tops[r + 1]), height: tops[r + 1] - tops[r], color: rgb(...color) }));
    for (const y of tops) page.drawRectangle({ ...from(y + 0.5), height: 1, color: rgb(0, 0, 0) });
    for (const x of XS) page.drawRectangle({ x: x - wide / 2, y: HEIGHT - tops.at(-1), width: wide, height: tops.at(-1) - tops[0], color: rgb(0, 0, 0) });
  };
  const fills = [BLUE, SAND, SAND, SAND];
  const table = (rows, own) => tablePdf({ rows, draw: (on) => outside(on, own) });
  const bytes = await table(ROWS, fills);

  for (const [r, name] of ["Drink", "Tea", "Coffee", "Water"].entries()) {
    const { bytes: left } = await deleteRow(bytes, paraOf(bytes, name));
    assertSame(left, await table(without(ROWS, r), without(fills, r)));
  }
});

test("a table's last row leaves with the line above it, any other with the one under it", async () => {
  const lineAt = (page, y) => page.drawLine({ start: { x: 60, y: HEIGHT - y }, end: { x: 540, y: HEIGHT - y }, thickness: 5, color: rgb(...BLUE) });
  const bytes = await tablePdf({ rows: ROWS, draw: ({ page, tops }) => { lineAt(page, tops[1]); lineAt(page, tops.at(-1)); } });

  const shown = [];
  for (const [r, name] of ["Drink", "Tea", "Coffee", "Water"].entries()) {
    const { bytes: left } = await deleteRow(bytes, paraOf(bytes, name));
    shown.push(thickLines(left, topsOf(without(ROWS, r), 100)).map(Number).join(""));
  }

  assert.deepEqual(shown, ["0001", "0101", "0101", "0101"]); // (without its header the table has no line for one either)
});

test("a table goes altogether with its only row", async () => {
  const text = ({ text: write }) => { write("What there is to drink", 60, 80); write("What's under the table", 60, 160); };
  const bytes = await tablePdf({ rows: [ROWS[2]], fills: [SAND], draw: text });

  const { bytes: left } = await deleteRow(bytes, paraOf(bytes, "Coffee"));

  const words = shownOn(left);
  assert.ok(!words.some(([word]) => word === "drawing"), "nothing's left of its lines");
  assert.deepEqual(words.filter(([word]) => ["there", "under", "Coffee"].includes(word)).map(([word, , y]) => [word, Math.round(y)]), [["there", 80], ["under", 134]]);
});

test("a row can also be deleted from an empty cell", async () => {
  const rows = withEmpty(ROWS, 1);
  const bytes = await tablePdf({ rows });
  const middle = (topsOf(rows, 100)[2] + topsOf(rows, 100)[3]) / 2;

  const { bytes: left } = await deleteRow(bytes, newParagraph(bytes, 0, [XS[1] + 40, HEIGHT - middle]));

  assertSame(left, await tablePdf({ rows: ROWS }));
});

test("a row with a cell that's joined to others isn't deleted by itself", async () => {
  const rows = [ROWS[0], [["Hot"], ...ROWS[1].slice(1)], [[""], ...ROWS[2].slice(1)], ROWS[3]];
  const table = { rows, merged: [[1, 0]] };
  const bytes = await tablePdf(table);

  for (const name of ["Hot", "2.50", "3.00"]) await assert.rejects(deleteRow(bytes, paraOf(bytes, name)), (err) => err.unsupported && /joined/.test(err.message));
  const { bytes: left } = await deleteRow(bytes, paraOf(bytes, "0.50"));

  assert.deepEqual(cellsOn(left), cellsOn(await tablePdf({ ...table, rows: without(rows, 3) })));
});

test("a rounded frame around a table keeps its corners when the first or the last row goes", async () => {
  const draw = ({ page, tops }) => page.drawSvgPath(rounded(480, tops.at(-1) - tops[0], 8), { x: 60, y: HEIGHT - tops[0], borderColor: rgb(...BLUE), borderWidth: 1 });
  const bytes = await tablePdf({ rows: ROWS, draw });

  for (const [gone, name] of [[0, "Drink"], [3, "Water"]]) {
    const { bytes: left } = await deleteRow(bytes, paraOf(bytes, name));
    const expected = await tablePdf({ rows: without(ROWS, gone), draw });
    assertSame(left, expected);
    const corners = topsOf(without(ROWS, gone), 100).filter((_, i, all) => i === 0 || i === all.length - 1).flatMap((y, i) => [2, 3, 4].map((d) => [60 + d, y + (i ? -d : d)]));
    assert.deepEqual(coloursAt(left, 0, corners), coloursAt(expected, 0, corners));
  }
});

test("what's hidden above a table stays hidden when its first row goes", async () => {
  // (Word draws all of a cell that started on the page before, and shows what's inside the table)
  const draw = ({ page, tops, font }) => page.pushOperators(pushGraphicsState(), rectangle(58, HEIGHT - tops.at(-1) - 1, 484, tops.at(-1) - tops[0] + 2.2), clip(), endPath(),
    beginText(), setFontAndSize(page.node.newFontDictionary(font.name, font.ref), SIZE), setTextMatrix(1, 0, 0, 1, 70, HEIGHT - tops[0] + 8), showText(font.encodeText("Hidden")), endText(), popGraphicsState());
  const bytes = await tablePdf({ rows: ROWS, draw });

  const { bytes: left } = await deleteRow(bytes, paraOf(bytes, "Drink"));

  assertSame(left, await tablePdf({ rows: without(ROWS, 0), draw }));
});

test("a picture in the row goes too, also from the file", async () => {
  const plain = await tablePdf({ rows: ROWS, extra: [0, 0, 30, 0] });
  const photo = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 60, 60], false);
  let seed = 1;
  photo.getPixels().forEach((_, i, pixels) => { seed = (seed * 16807) % 2147483647; pixels[i] = (seed >> 8) % 256; }); // (noise doesn't compress)
  const doc = await PDFDocument.load(plain);
  doc.getPage(0).drawImage(await doc.embedPng(photo.asPNG()), { x: 200, y: HEIGHT - TOPS[2] - 52, width: 30, height: 30 });
  const bytes = await doc.save();
  assert.ok(shownOn(bytes).some(([what]) => what === "picture"));

  const { bytes: left } = await deleteRow(bytes, paraOf(bytes, "Coffee"));

  assertSame(left, await tablePdf({ rows: without(ROWS, 2) }));
  assert.ok(left.length < plain.length + 2000 && bytes.length > plain.length + 8000, `${plain.length} bytes, with the picture ${bytes.length}, now ${left.length}`);
});

test("links, notes and form fields in the row go too, and those below go up with their words", async () => {
  const doc = await PDFDocument.load(await tablePdf({ rows: ROWS }));
  const { context } = doc;
  const page = doc.getPage(0);
  const annot = (entries, y) => { const ref = context.register(context.obj({ Type: "Annot", Rect: [66, HEIGHT - y - 20, 100, HEIGHT - y - 6], ...entries })); page.node.addAnnot(ref); return ref; };
  for (const r of [1, 2, 3]) annot({ Subtype: "Link", Border: [0, 0, 0], A: { S: "URI", URI: PDFString.of(`https://example.com/${r}`) } }, TOPS[r]);
  const note = annot({ Subtype: "Text", Contents: PDFString.of("about coffee") }, TOPS[2]);
  annot({ Subtype: "Popup", Parent: note }, TOPS[3]);
  const form = doc.getForm();
  const choice = form.createRadioGroup("choice");
  for (const r of [1, 2, 3]) {
    form.createTextField(`amount ${r}`).addToPage(page, { x: 460, y: HEIGHT - TOPS[r] - 20, width: 40, height: 12 });
    choice.addOptionToPage(`option ${r}`, page, { x: 510, y: HEIGHT - TOPS[r] - 20, width: 10, height: 10 });
  }
  const bytes = await doc.save();

  const { bytes: left } = await deleteRow(bytes, paraOf(bytes, "Coffee"));

  const now = await PDFDocument.load(left);
  const kept = now.getPage(0).node.Annots().asArray().map((ref) => now.context.lookup(ref));
  const read = (dict, key) => dict.lookup(PDFName.of(key));
  const uris = kept.filter((d) => read(d, "Subtype").decodeText() === "Link").map((d) => read(read(d, "A"), "URI").asString());
  assert.deepEqual(uris, ["https://example.com/1", "https://example.com/3"]);
  assert.ok(!kept.some((d) => ["Text", "Popup"].includes(read(d, "Subtype").decodeText())), "the note and its popup are gone");
  assert.deepEqual(now.getForm().getFields().map((f) => f.getName()).sort(), ["amount 1", "amount 3", "choice"]);
  assert.equal(now.getForm().getRadioGroup("choice").acroField.getWidgets().length, 2);
  const [link] = kept.filter((d) => read(d, "Subtype").decodeText() === "Link").slice(-1);
  assert.ok(near(HEIGHT - read(link, "Rect").asRectangle().y, TOPS[2] + 20, 0.1), "the last link went up with its row");
});

const NARROW = [["Drink", "Made of", "Price"], ["Tea", "Leaves", "2.50"], ["Coffee", "Beans", "3.00"], ["Water", "Water", "0.50"]].map((row) => row.map((t) => [t]))
  .with(1, [["Tea"], ["Leaves of tea in very", "hot water"], ["2.50"]]);
const TALLER = NARROW.with(2, [["Coffee"], ["Beans that were slowly", "roasted"], ["3.00"]]);
const BESIDE = {
  text({ text }, bottom) { for (let y = 112; y < bottom; y += LEADING) text(`Beside it, level with ${y}`, 380, y); },
  async picture({ page }, bottom) { page.drawImage(await page.doc.embedPng(DOT), { x: 380, y: HEIGHT - bottom, width: 150, height: bottom - 104 }); },
};
for (const [what, before, change, after] of [
  ["deleted", NARROW, (bytes) => deleteRow(bytes, paraOf(bytes, "Coffee")), without(NARROW, 2)],
  ["deleted at the end", NARROW, (bytes) => deleteRow(bytes, paraOf(bytes, "0.50")), without(NARROW, 3)],
  ["added", NARROW, (bytes) => addRow(bytes, paraOf(bytes, "Coffee")), withEmpty(NARROW, 2)],
  ["added at the end", NARROW, (bytes) => addRow(bytes, paraOf(bytes, "0.50")), withEmpty(NARROW, 3)],
  ["made taller", NARROW, (bytes) => replaceParagraph(bytes, paraOf(bytes, "Beans"), "Beans that were slowly roasted"), TALLER],
  ["made lower", TALLER, (bytes) => replaceParagraph(bytes, paraOf(bytes, "Beans that were slowly roasted"), "Beans"), NARROW],
]) {
  for (const [kind, drawBeside] of Object.entries(BESIDE)) {
    test(`when a row is ${what}, a ${kind} beside the table stays whole, and what's under both moves as far as it has to`, async () => {
      const page = (rows, beside, from) => tablePdf({ rows, xs: [60, 130, 260, 330], async draw(on) {
        await drawBeside(on, beside);
        on.text("What's under both of them goes right across the page, as wide as the table and the text", 60, from);
      } });
      const [was, is] = [before, after].map((rows) => topsOf(rows, 100).at(-1));
      for (const beside of [142.5, 198.5, 226.5]) { // (it ends beside the first rows, beside the last one, or lower than the table)
        const { bytes } = await change(await page(before, beside, 250));
        const [, , from] = shownOn(bytes).find(([word]) => word === "What's");

        assertSame(bytes, await page(after, beside, from));
        assert.ok(near(from - 250, Math.max(is, beside) - Math.max(was, beside), 1), `beside something down to ${beside} it went from 250 to ${from}`);
      }
    });
  }
}

/** A table with double lines, as Word writes it: a frame around it all, in pieces, and four thin bars around each cell, 2.2 from those of the next one. */
async function doubleLined(rows) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, HEIGHT]);
  const bar = (x0, y0, x1, y1) => page.drawRectangle({ x: x0, y: HEIGHT - y1, width: x1 - x0, height: y1 - y0, color: rgb(0, 0, 0) });
  const [W, GAP, ROW] = [0.5, 2.2, 20];
  const end = 100 + rows.length * ROW;
  for (const y of [100, end + GAP]) bar(XS[0], y - W, XS.at(-1) + GAP, y);
  const sides = (y0, y1) => { for (const x of [XS[0], XS.at(-1) + GAP]) bar(x - W, y0, x, y1); };
  sides(end, end + GAP);
  rows.forEach((row, r) => {
    const [top, bottom] = [100 + r * ROW + GAP, 100 + (r + 1) * ROW];
    sides(top - GAP, top);
    sides(top, bottom);
    row.forEach((t, c) => {
      const [left, right] = [XS[c] + GAP, XS[c + 1]];
      for (const y of [top, bottom]) bar(left - W, y - W, right, y);
      for (const x of [left, right]) bar(x - W, top, x, bottom - W);
      page.drawText(t, { x: left + 5, y: HEIGHT - bottom + 6, size: SIZE, font });
    });
  });
  return doc.save();
}
test("where rows have double lines between them, a row goes with one of them, and a new one has its own", async () => {
  const rows = [["Year", "Sold", "Bought"], ["2015", "120", "180"], ["2016", "115", "185"], ["2017", "110", "190"]];
  const bytes = await doubleLined(rows);
  for (const [r, [name]] of rows.entries()) {
    const { bytes: left } = await deleteRow(bytes, paraOf(bytes, name));
    assertSame(left, await doubleLined(without(rows, r)));

    const { bytes: more, place } = await addRow(bytes, paraOf(bytes, name));
    const expected = await doubleLined(rows.toSpliced(r + 1, 0, ["", "", ""]));
    const words = (b) => shownOn(b).filter(([what]) => what !== "drawing").map(([what, x, y]) => [what, Math.round(x), Math.round(y)]);
    assert.deepEqual(words(more), words(expected));
    const across = Array.from({ length: 90 }, (_, i) => [100, 95 + i]);
    assert.deepEqual(coloursAt(more, 0, across), coloursAt(expected, 0, across), `down through the rows, with one after "${name}"`);
    assert.ok(emptyCellIn(more, place).layout.cell, `the new row after "${name}" is one of the table's`);
  }
});

/** A list in two columns with a line of small squares under each of its rows, as browsers write a dotted border. */
async function dottedList(rows) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, HEIGHT]);
  rows.forEach((row, r) => row.forEach((t, c) => {
    const [x, y] = [60 + c * 250, HEIGHT - 100 - (r + 1) * 27];
    if (t) page.drawText(t, { x, y: y + 7, size: SIZE, font });
    page.pushOperators(setFillingColor(rgb(0.8, 0.5, 0.2)), ...Array.from({ length: 156 }, (_, i) => rectangle(x + i * 1.5, y - 0.375, 0.75, 0.75)), fill());
  }));
  return doc.save();
}
test("a row is added anywhere in a list with dotted lines under its rows, with a line like theirs, and its cell is found", async () => {
  const list = [["Tea", "Leaves in hot water"], ["Coffee", "Roasted beans"], ["Water", "From the tap"]];
  for (const [r, [name]] of list.entries()) {
    const { bytes, place } = await addRow(await dottedList(list), paraOf(await dottedList(list), name));

    const expected = await dottedList(list.toSpliced(r + 1, 0, ["", ""]));
    assertSame(bytes, expected);
    const along = Array.from({ length: 30 }, (_, i) => [70 + i, 100 + (r + 2) * 27]);
    assert.deepEqual(coloursAt(bytes, 0, along), coloursAt(expected, 0, along), `the line under a row after "${name}"`);

    const empty = emptyCellIn(bytes, place);
    assert.ok(empty.layout.cell, `the new row after "${name}" is one of the table's`);
    const { bytes: typed } = await replaceParagraph(bytes, empty, "Milk");
    assertSame(typed, await dottedList(list.toSpliced(r + 1, 0, ["Milk", ""])));
  }
});

test("of two tables side by side with level rows only the one that's edited changes, and what's under both moves as far as it has to", async () => {
  const drinks = [[["Drink"], ["Price"]], [["Tea from the hills", "around the lake"], ["2.50"]], [["Coffee"], ["3.00"]]];
  const cups = [[["Size"], ["Cups"]], [["Small ones, one", "for each of us"], ["12"]], [["Medium"], ["7"]], [["Large"], ["4"]], [["Huge"], ["1"]]];
  const inTurns = (rows) => rows.map((_, r) => (r % 2 ? SAND : null));
  for (const count of [3, 5]) { // (the second table ends level with the first one, or 52 lower)
    const page = (rows, down, fills = inTurns(drinks)) => tablePdf({ rows, xs: [60, 170, 280], fills, draw(on) {
      on.table({ rows: cups.slice(0, count), xs: [300, 410, 540], fills: inTurns(cups.slice(0, count)) });
      on.text("What's under both of them goes right across the page, as wide as both tables are", 60, 280 + (count === 3 ? down : 0));
    } });
    const bytes = await page(drinks, 0);

    const { bytes: taller } = await replaceParagraph(bytes, paraOf(bytes, "Tea from the hills around the lake"), "Tea from the hills around the lake and from beyond them");
    assertSame(taller, await page(drinks.with(1, [["Tea from the hills", "around the lake and", "from beyond them"], ["2.50"]]), LEADING));

    const { bytes: left } = await deleteRow(bytes, paraOf(bytes, "Tea from the hills around the lake"));
    assertSame(left, await page(without(drinks, 1), 0, without(inTurns(drinks), 1)));

    const { bytes: more } = await addRow(bytes, paraOf(bytes, "Coffee"));
    assertSame(more, await page([...drinks, [[""], [""]]], 26));
  }
});

test("a box around a text has no rows to add or delete, also where the edge of a card runs through it, but a table of one row does", async () => {
  const card = await tablePdf({ rows: [[["0"]], [[""]]], xs: [60, 130] });
  const row = await tablePdf({ rows: [[["0"], ["1"]]], xs: [60, 130, 200] });

  assert.deepEqual([paraOf(card, "0").layout.cell.add, paraOf(card, "0").layout.cell.remove], [null, null]);
  assert.ok(paraOf(row, "0").layout.cell.add.height > 0 && paraOf(row, "0").layout.cell.remove.by < 0);
});

test("a table's last row isn't taken for the heading of text right under it", async () => {
  const page = (rows, from) => tablePdf({ rows, xs: [60, 130, 260, 330], pad: 20, async draw(on) {
    await BESIDE.picture(on, 230);
    on.text("What's under both of them goes right across the page, as wide as the table and the text", 60, from);
  } });
  const from = topsOf(ROWS, 100, 20).at(-1) + 14;
  const { bytes } = await deleteRow(await page(ROWS, from), paraOf(await page(ROWS, from), "Tea"));

  assertSame(bytes, await page(without(ROWS, 1), from - heightOf(ROWS[1], 20)));
});

/** A page with a picture and a table beside it (100 to 218), which ends higher than the picture (230), and more under them, `down` points further down. */
const besidePicture = (rows, down, under) => tablePdf({ rows, xs: [300, 370, 500, 570], async draw(on) {
  const image = await on.page.doc.embedPng(DOT);
  const picture = (top) => on.page.drawImage(image, { x: 60, y: HEIGHT - top - 126, width: 220, height: 126 });
  picture(104);
  under({ picture: (y) => picture(y + down), text: (t, x, y) => on.text(t, x, y + down) });
} });
for (const [what, under] of [
  ["a heading stays with the text under it that goes right across", ({ text }) => {
    text("The next part", 60, 270);
    text("What's under both of them goes right across the page, as wide as the table and the picture", 60, 285);
  }],
  ["the next picture stays level with what's beside it, under a short text", ({ text, picture }) => {
    text("The next part", 60, 270);
    picture(290);
    for (const y of [310, 324, 338]) text(`Beside it, level with ${y}`, 310, y);
  }],
]) {
  test(`under a picture with a table beside it, ${what}`, async () => {
    const { bytes: more } = await addRow(await besidePicture(NARROW, 0, under), paraOf(await besidePicture(NARROW, 0, under), "0.50"));
    assertSame(more, await besidePicture(withEmpty(NARROW, 3), 14, under));

    const { bytes: left } = await deleteRow(more, paraOf(more, "0.50"));
    assertSame(left, await besidePicture(withEmpty(without(NARROW, 3), 2), 0, under));
  });
}

for (const rotate of [90, 180, 270]) {
  test(`rows are added and deleted on a page that's turned ${rotate}° as on any other`, async () => {
    const turned = async (table) => {
      const doc = await PDFDocument.create();
      const [upright] = await doc.embedPdf(await tablePdf(table));
      const [w, h] = rotate === 180 ? [600, HEIGHT] : [HEIGHT, 600];
      const page = doc.addPage([w, h]);
      page.drawPage(upright, { x: rotate === 270 ? 0 : w, y: rotate === 90 ? 0 : h, rotate: degrees(rotate) });
      page.setRotation(degrees(rotate));
      return doc.save();
    };
    const bytes = await turned({ rows: ROWS, draw: underIt });

    const [added, left] = await Promise.all([addRow, deleteRow].map((change) => change(bytes, paraOf(bytes, "Coffee"))));

    assertSame(added.bytes, await tablePdf({ rows: withEmpty(ROWS, 2), draw: underIt }));
    assertSame(left.bytes, await tablePdf({ rows: without(ROWS, 2), draw: underIt }));
  });
}

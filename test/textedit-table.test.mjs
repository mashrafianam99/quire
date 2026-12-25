// Editing text in tables: a cell is read by itself, and its row grows and shrinks with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, PDFOperator, PDFString, StandardFonts, degrees, fill, rectangle, rgb } from "pdf-lib";
import * as mupdf from "mupdf";
import { withSharedStyles } from "../src/textedit-group.js";
import { findParagraph, paragraphsOn, replaceParagraph } from "../src/textedit-pdf.js";
import { allParagraphs, readAll } from "../src/textedit-read.js";
import { replaceParagraphs } from "../src/textedit-several.js";
import { rowAround } from "../src/textedit-table.js";
import { HEIGHT, LEADING, PAD, SIZE, XS, assertSame, edgesFor, heightOf, helvetica, near, shownOn, tablePdf, topsOf } from "./tables.mjs";

/** The paragraph at [x, y], from the top of the page. */
const at = (bytes, x, y, pageIndex = 0) => findParagraph(bytes, pageIndex, [x, HEIGHT - y]);

const ROWS = [
  [["Item"], ["What it is for"], ["Price"]],
  [["Paper and pens 12"], ["Writing down what was said", "at every meeting this year"], ["12.50"]],
  [["Tape"], ["Fixing what is broken"], ["3.00"]],
];

// ---------- reading ----------

for (const pieces of [false, true]) {
  test(`a cell's text is read by itself, as wide as the cell (borders ${pieces ? "cell by cell" : "across the table"})`, async () => {
    const xs = edgesFor("Paper and pens 12", "Writing down what was said", "Price of it"); // each column's text starts right after the last one's
    const bytes = await tablePdf({ rows: ROWS, xs, pieces });
    const tops = topsOf(ROWS, 100);

    const first = at(bytes, xs[0] + 20, tops[1] + 12);
    const second = at(bytes, xs[1] + 20, tops[1] + 26);

    assert.equal(first.text, "Paper and pens 12");
    assert.ok(near(first.layout.right, xs[1] - PAD, 1.5), `its text may go on to ${first.layout.right}`);
    assert.equal(second.text, "Writing down what was said at every meeting this year");
    assert.ok(near(second.layout.right, xs[2] - PAD, 1.5), `its text may go on to ${second.layout.right}`);
  });
}

test("a cell's box is as high as its own text, whatever is beside it", async () => {
  const xs = edgesFor("Paper and pens 12", "Writing down what was said", "Price of it");
  const table = { rows: ROWS, xs };
  const bytes = await tablePdf({ ...table, rows: [ROWS[0], [ROWS[1][0], [""], [""]], ROWS[2]],
    draw: ({ page, tops, font }) => page.drawText("Big", { x: xs[1] + PAD, y: HEIGHT - tops[1] - PAD - 10, size: 16, font }) });

  const [alone, beside] = [await tablePdf(table), bytes].map((b) => at(b, xs[0] + 20, topsOf(ROWS, 100)[1] + 12));

  assert.equal(beside.text, alone.text);
  assert.ok(beside.rect.every((v, i) => near(v, alone.rect[i], 0.1)), `${beside.rect} instead of ${alone.rect}`);
});

test("the rows of a tightly set table aren't lines of one paragraph", async () => {
  const rows = [[["one two three four"], ["first"]], [["five six seven eight"], ["second"]], [["nine ten eleven"], ["third"]]];
  const xs = edgesFor("five six seven eight", "a second column");
  const bytes = await tablePdf({ rows, xs, pad: 1 });
  const tops = topsOf(rows, 100, 1);

  assert.equal(at(bytes, 80, tops[1] + 8).text, "five six seven eight");
  const listed = (await allParagraphs(bytes)).map((p) => p.text);
  assert.deepEqual(listed.toSorted(), rows.flat(2).toSorted(), "find & replace reads them the same way");
});

test("a cell's alignment is told by the cell and its column", async () => {
  const rows = [
    [["Name"], ["Number"], ["Price"]],
    [["Ada"], ["7"], ["1,250.00"]],
    [["Grace"], ["a number that fills its whole cell"], ["80.00"]],
    [["Edsger"], ["11"], ["7.50"]],
  ];
  const bytes = await tablePdf({ rows, align: [0, 0.5, 1] });
  const tops = topsOf(rows, 100);
  const [left, centred, full, right] = [at(bytes, 72, tops[1] + 12), at(bytes, 280, tops[1] + 12), at(bytes, 280, tops[2] + 12), at(bytes, 525, tops[1] + 12)];

  assert.deepEqual([left, centred, full, right].map((p) => p.layout.align), ["left", "center", "center", "right"]);
  assert.ok(near(centred.layout.columnLeft, XS[1] + PAD, 2) && near(centred.layout.right, XS[2] - PAD, 2), `${centred.layout.columnLeft} ${centred.layout.right}`);
  assert.ok(near(right.layout.columnLeft, XS[2] + PAD, 2) && near(right.layout.right, XS[3] - PAD, 1), `${right.layout.columnLeft} ${right.layout.right}`);
});

test("a line in the middle of its cell is centred, even when another one happens to start where it does", async () => {
  const rows = [[["Name"], ["Number"]], [["Ada"], ["241-115-120"]], [["Grace"], [""]]];
  const middle = helvetica.widthOfTextAtSize("241-115-120", SIZE) / 2;
  const bytes = await tablePdf({ rows, xs: [60, 180, 380], align: [0, 0.5],
    draw: ({ text, tops }) => text("241-115-120 and 7", 280 - middle, tops[2] + 16) });

  assert.equal(at(bytes, 280, topsOf(rows, 100)[1] + 12).layout.align, "center");
});

test("centred lines that would have had room beside each other are paragraphs of their own", async () => {
  const rows = [[["Group"], ["Students"]], [["A"], ["241-115-120"]], [["B"], ["241-115-151", "241-115-184", "241-115-160"]]];
  const bytes = await tablePdf({ rows, xs: [60, 180, 380], align: [0.5, 0.5], valign: 0.5 });

  assert.equal(at(bytes, 280, topsOf(rows, 100)[2] + 26).text, "241-115-184");
});

test("text that runs out of its cell belongs to the cell it starts in, and may be as wide as that", async () => {
  const rows = [[["Rule"], ["Example"]], [["Use an before a vowel"], ["an increase"]], [["Use a before the rest"], ["a decline, a rise, a fall, a drop and a peak too"]], [["Use the"], ["the rise"]]];
  const xs = [60, 220, 400];
  const bytes = await tablePdf({ rows, xs });

  const para = at(bytes, 240, topsOf(rows, 100)[2] + 12);

  assert.equal(para.text, rows[2][1][0]);
  assert.ok(near(para.layout.right, xs[2] - PAD, 1.5), `its text may go on to ${para.layout.right}`);
});

test("lines with text running across them aren't a table", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, HEIGHT]);
  for (const y of [100, 130, 160, 190]) page.drawLine({ start: { x: 60, y: HEIGHT - y }, end: { x: 400, y: HEIGHT - y } });
  for (const x of [60, 200, 400]) page.drawLine({ start: { x, y: HEIGHT - 100 }, end: { x, y: HEIGHT - 190 } });
  ["Problem one asks for the count of every letter", "Problem two asks for the sum of every number", "Problem three asks for the longest word there"]
    .forEach((t, i) => page.drawText(t, { x: 70, y: HEIGHT - 120 - i * 30, size: SIZE, font }));
  const bytes = await doc.save();

  const para = at(bytes, 80, 117);

  assert.equal(para.text, "Problem one asks for the count of every letter");
  assert.equal(para.layout.cell ?? null, null);
});

// ---------- typing in a cell ----------

/**
 * Give the cell of `table` (see tablePdf) that has the text `old` the text `text`, and check that the page is as if it had been made
 * with `lines` there (and with what's in `now`).
 */
async function type(table, old, text, lines, now = {}) {
  const before = await tablePdf(table);
  const para = paragraphsOn(before, 0).find((p) => p.text === old);
  const result = await replaceParagraph(before, para, text, { allowOverflow: false, close: true });
  assert.ok(result.bytes, "it fits");
  const own = old.split(" ")[0];
  const rows = table.rows.map((row) => row.map((cell) => (cell.join(" ").includes(old) && cell[0].startsWith(own) ? lines : cell)));
  assert.notDeepEqual(rows, table.rows);
  assertSame(result.bytes, await tablePdf({ ...table, rows, ...now }));
  return result;
}

const FITTED = edgesFor("Paper and pens 12", "Writing down what was said", "Price of it"); // as wide as the longest lines
const MEETING = "Writing down what was said at every meeting this year";
const LONGER = ["Writing down what was said", "at every meeting this year", "and in the next one"];
const underneath = ({ text, tops }) => text("Under the table", 60, tops.at(-1) + 30);
const SHADES = [[0.8, 0.85, 1], [0.95, 0.95, 0.95], [1, 1, 0.9]];

for (const pieces of [false, true]) {
  test(`a row gets taller with its text, and what's under it moves down (borders ${pieces ? "cell by cell" : "across the table"})`, async () => {
    const table = { rows: ROWS, xs: FITTED, pieces, fills: SHADES, draw: underneath };
    const { pushed } = await type(table, MEETING, LONGER.join(" "), LONGER);
    assert.ok(near(pushed, LEADING, 0.1), `pushed ${pushed}`);
  });
}

test("the last row gets taller too", async () => {
  await type({ rows: ROWS, xs: FITTED, fills: SHADES, draw: underneath }, "Fixing what is broken", "Fixing what is broken and what will be", ["Fixing what is broken and", "what will be"]);
});

test("a word that's wider than its cell goes on in the next line instead of running into the next cell", async () => {
  const rows = [[["Item"], ["What it is for"], ["Price"]], [["Tape"], ["Fixing things"], ["3.00"]], [["Glue"], ["More of that", "and of this"], ["4.00"]]];
  const xs = edgesFor("Responsibi", "What it is for", "Price of it");
  await type({ rows, xs, fills: SHADES, draw: underneath }, "Tape", "Responsibilities now", ["Responsibi", "lities now"]);
});

test("a word that only takes the space beside its cell's text stays whole", async () => {
  const rows = [[["No"], ["Name"]], [["9"], ["Ada"]], [["10"], ["Alan"]]];
  await type({ rows, xs: edgesFor("No", "Somebody"), align: [0.5] }, "10", "100", ["100"]);
});

test("where all texts are centred with much room beside them, new text gets most of the cell", async () => {
  const rows = [[["1"], ["2"]], [["3"], ["4"]]];
  const xs = [60, 160, 260];
  const bytes = await tablePdf({ rows, xs, align: [0.5, 0.5] });
  const { columnLeft, right } = at(bytes, 110, topsOf(rows, 100)[1] + 12).layout;
  assert.ok(right - columnLeft > 100 - 1.1 * SIZE, `${right - columnLeft} of 100`);
});

test("text that fits beside a taller cell moves nothing", async () => {
  const { pushed } = await type({ rows: ROWS, xs: FITTED, fills: SHADES, draw: underneath }, "Paper and pens 12", "Paper and pens 12 and ink", ["Paper and pens 12", "and ink"]);
  assert.equal(pushed, 0);
});

test("a row gets shorter with its text, down to what its other cells need", async () => {
  const rows = [ROWS[0], [["Paper, pens", "and a ruler", "or two more"], ["Writing down what was said", "at every meeting this year"], ["12.50"]], ROWS[2]];
  const xs = edgesFor("Paper, pens", "Writing down what was said", "Price of it");
  const { pulled } = await type({ rows, xs, fills: SHADES, draw: underneath }, "Paper, pens and a ruler or two more", "Paper", ["Paper"]);
  assert.ok(near(pulled, LEADING, 0.1), `pulled ${pulled}`);
});

test("a row doesn't get shorter than what's drawn in it", async () => {
  const rows = [[["Shape"], ["What it is for"], ["Price"]], [[""], LONGER, ["12.50"]], ROWS[2]];
  const HIGH = 25; // with its outline, in the middle of its cell
  const draw = ({ page, text, tops }) => {
    underneath({ text, tops });
    page.drawRectangle({ x: 80, y: HEIGHT - (tops[1] + tops[2] + HIGH - 1) / 2, width: 30, height: HIGH - 1, borderWidth: 1, borderColor: rgb(0, 0, 0.8) });
  };
  // (it keeps as much free as the letters of the other cells do: 6.1 above and 7.2 below)
  await type({ rows, xs: FITTED, fills: SHADES, draw }, LONGER.join(" "), "Writing", ["Writing"], { extra: [0, HIGH + 13.3 - heightOf([["Writing"]]), 0] });
});

test("an emptied cell keeps the height of a line", async () => {
  await type({ rows: ROWS, xs: FITTED, fills: SHADES, draw: underneath }, "Tape", "", [""]);
  await type({ rows: ROWS, xs: FITTED, fills: SHADES, draw: underneath }, MEETING, "", [""]);
});

test("text in the middle of its cells stays in the middle", async () => {
  const table = { rows: ROWS, xs: FITTED, fills: SHADES, valign: 0.5, draw: underneath };
  await type(table, MEETING, LONGER.join(" "), LONGER);
  await type(table, "Paper and pens 12", "Paper and pens 12 and ink", ["Paper and pens 12", "and ink"]);
  await type(table, MEETING, "Writing", ["Writing"]);
});

test("two cells of a row are edited together, also where that moves the text in the middle of the other one", async () => {
  const table = { rows: ROWS, xs: FITTED, fills: SHADES, valign: 0.5, draw: underneath };
  const before = await tablePdf(table);
  const paras = withSharedStyles(["Paper and pens 12", MEETING].map((text) => paragraphsOn(before, 0).find((p) => p.text === text)));
  const edits = ["Paper", LONGER.join(" ")].map((text, i) => [{ runs: [{ text, style: paras[i].runs[0].style }] }]);

  const { bytes } = await replaceParagraphs(before, paras, edits, { allowOverflow: false });

  assertSame(bytes, await tablePdf({ ...table, rows: [ROWS[0], [["Paper"], LONGER, ["12.50"]], ROWS[2]] }));
});

test("what's under a paragraph in its cell moves with it", async () => {
  const rows = [ROWS[0], [["Paper and pens 12"], ["First thing.", "Second thing."], ["12.50"]], ROWS[2]];
  const table = { rows, xs: FITTED, fills: SHADES, draw: underneath };
  const before = await tablePdf(table);
  const para = paragraphsOn(before, 0).find((p) => p.text === "First thing.");

  const { bytes } = await replaceParagraph(before, para, "First thing, which now takes two lines.", { allowOverflow: false });

  const now = [ROWS[0], [rows[1][0], ["First thing, which now takes", "two lines.", "Second thing."], rows[1][2]], ROWS[2]];
  assertSame(bytes, await tablePdf({ ...table, rows: now }));
});

test("text that's too long for its cell, over the line beside it, doesn't stop it being a table: its rows stay whole", async () => {
  const xs = edgesFor("Use THE for all the things", "THE increase was sharp");
  const table = (rows) => tablePdf({ rows, xs, fills: SHADES });
  const rows = [[["Rule"], ["Example"]], [["Use AN before vowels"], ["showed AN increase and then AN upward trend"]],
    [["Use A before the others"], ["showed A decline, recorded A fall again"]], [["Use THE for all the things", "that are known"], ["THE increase was sharp"]]];
  const before = await table(rows);
  const para = paragraphsOn(before, 0).find((p) => p.text === "Use AN before vowels");
  const { bytes } = await replaceParagraph(before, para, "Use AN before vowels or thereabouts", { allowOverflow: false });
  assertSame(bytes, await table([rows[0], [["Use AN before vowels or", "thereabouts"], rows[1][1]], rows[2], rows[3]]));
});

// as browsers draw a word's background; behind the first line of the cell, or from the last one down to its edge
const SHADED = { first: (lines, [, top]) => [top, top + PAD + (lines - 1) * LEADING], last: (lines, [, top, bottom]) => [top + PAD + (lines - 1) * LEADING, bottom + 0.2] };
for (const [which, spare] of [["last", 0], ["last", LEADING], ["first", 0]]) {
  test(`a shade behind only the ${which} line of a cell, up to its edge, stays behind that when the text above it or in it grows${spare ? " in a row with room for it" : ""}`, async () => {
    const lines = ["First thing.", "Second thing."];
    const more = ["First thing, which now takes", "two lines.", "Second thing."];
    const table = (cell, room) => tablePdf({ rows: [ROWS[0], [["Paper and pens 12"], cell, ["12.50"]], ROWS[2]], xs: FITTED, fills: SHADES, extra: [0, room, 0], draw({ page, text, tops }) {
      underneath({ text, tops });
      const [from, to] = SHADED[which](cell.length, tops);
      page.drawRectangle({ x: FITTED[1] + PAD, y: HEIGHT - to, width: 130, height: to - from, color: rgb(1, 1, 0.6) });
    } });
    const before = await table(lines, spare);
    const para = paragraphsOn(before, 0).find((p) => p.text === "First thing.");

    const { bytes } = await replaceParagraph(before, para, more.slice(0, 2).join(" "), { allowOverflow: false });

    assertSame(bytes, await table(more, 0));
  });
}

const SPANNING = { xs: FITTED, merged: [[1, 0]], draw: underneath, // its first column's cell goes on in the next row
  rows: [ROWS[0], [["Paper and pens 12"], ["Writing down what was said"], ["12.50"]], [[""], ["Fixing what is broken and", "what will be"], ["3.00"]], [["Tape"], ["Tying it up"], ["1.00"]]] };

for (const valign of [0, 0.5]) {
  test(`beside a cell that spans two rows, whose text stays ${valign ? "in its middle" : "at its top"}, a row gets taller`, async () => {
    const lines = ["Writing down what was said", "at every meeting this year"];
    const { pushed } = await type({ ...SPANNING, valign }, "Writing down what was said", lines.join(" "), lines);
    assert.ok(near(pushed, LEADING, 0.1), `pushed ${pushed}`);
  });
}

test("a cell that spans two rows takes the room of both before the last one gets taller", async () => {
  const [few, many] = [["Paper and pens 12", "pencils and a pen", "and ink"], ["Paper and pens 12", "pencils and a pen", "rubbers and tapes", "stamps and stamp", "pads and ink"]];
  await type(SPANNING, "Paper and pens 12", few.join(" "), few);
  const growth = 5 * LEADING + 2 * PAD - (3 * LEADING + 4 * PAD); // what its lines need, less the height of the two rows
  const { pushed } = await type(SPANNING, "Paper and pens 12", many.join(" "), many, { extra: [0, 0, growth] });
  assert.ok(near(pushed, growth, 0.1), `pushed ${pushed}`);
});

test("a row with room to spare takes another line as it is", async () => {
  const table = { rows: ROWS, xs: FITTED, fills: SHADES, extra: [0, 0, 18], draw: underneath };
  const { pushed } = await type(table, "Fixing what is broken", "Fixing what is broken and what will be", ["Fixing what is broken and", "what will be"], { extra: [0, 0, 18 - LEADING] });
  assert.equal(pushed, 0);
});

test("a row that can't be made taller in place is refused, however much room there is, and says that it's too long", async () => {
  const twoInOne = ({ page, tops }) => { // one gradient, painted once over a bit of the first row and a bit of the last
    const shading = { ShadingType: 2, ColorSpace: "DeviceRGB", Coords: [0, HEIGHT - tops.at(-1), 0, HEIGHT - tops[0]], Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 } };
    page.node.Resources().set(PDFName.of("Pattern"), page.doc.context.obj({ Fade: { Type: "Pattern", PatternType: 2, Shading: shading } }));
    const strip = (top) => rectangle(XS[0] + 2, HEIGHT - top - 4, 100, 3);
    page.pushOperators(PDFOperator.of("cs", [PDFName.of("Pattern")]), PDFOperator.of("scn", [PDFName.of("Fade")]), strip(tops[0]), strip(tops[2]), fill());
  };
  const before = await tablePdf({ rows: ROWS, draw: twoInOne });
  const { bytes, overflows, overflowLines } = await replaceParagraph(before, at(before, XS[0] + 20, topsOf(ROWS, 100)[0] + 12), "Item\nand more\nand more", { allowOverflow: false });
  assert.deepEqual([bytes, overflows], [null, true]);
  assert.ok(overflowLines >= 1, `${overflowLines} lines too long`);
});

test("a table on a turned page works like any other", async () => {
  const turned = async (bytes) => { const doc = await PDFDocument.load(bytes); doc.getPage(0).setRotation(degrees(90)); return doc.save(); };
  const doc = await PDFDocument.create();
  const page = doc.addPage([HEIGHT, 600]); // drawn sideways, so that it's upright once turned
  const [upright] = await doc.embedPdf(await tablePdf({ rows: ROWS, xs: FITTED, fills: SHADES, draw: underneath }));
  page.drawPage(upright, { x: HEIGHT, y: 0, rotate: degrees(90) });
  const before = await turned(await doc.save());
  const para = paragraphsOn(before, 0).find((p) => p.text === MEETING);
  assert.ok(para, paragraphsOn(before, 0).map((p) => p.text).join(" | "));

  const { bytes, pushed } = await replaceParagraph(before, para, LONGER.join(" "), { allowOverflow: false });

  assert.ok(near(pushed, LEADING, 0.1), `pushed ${pushed}`);
  assertSame(bytes, await tablePdf({ rows: [ROWS[0], [ROWS[1][0], LONGER, ROWS[1][2]], ROWS[2]], xs: FITTED, fills: SHADES, draw: underneath }));
});

test("links and form fields in the rows below, and in cells whose text moves, go along", async () => {
  const withNotes = async (table) => {
    const doc = await PDFDocument.load(await tablePdf(table));
    const [page] = doc.getPages();
    const tops = topsOf(table.rows, 100);
    const link = (x, y) => page.node.addAnnot(doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Link", Border: [0, 0, 0],
      Rect: [x, HEIGHT - y - 3, x + 30, HEIGHT - y + 9], A: { S: "URI", URI: PDFString.of("https://example.org") } })));
    const middle = (r) => (tops[r] + tops[r + 1] + SIZE * 0.7) / 2;
    link(FITTED[0] + PAD, middle(2));
    link(FITTED[2] + PAD, middle(1));
    doc.getForm().createTextField("price").addToPage(page, { x: FITTED[2] + 40, y: HEIGHT - middle(2) - 3, width: 15, height: 12, borderWidth: 0 });
    return doc.save();
  };
  const placesOf = (bytes) => {
    const doc = mupdf.Document.openDocument(bytes, "application/pdf");
    try { const page = doc.loadPage(0); return [...page.getLinks(), ...page.getWidgets()].map((a) => a.getBounds()).sort((a, b) => a[1] - b[1] || a[0] - b[0]); } finally { doc.destroy(); }
  };
  const table = { rows: ROWS, xs: FITTED, valign: 0.5 };
  const before = await withNotes(table);

  const { bytes } = await replaceParagraph(before, paragraphsOn(before, 0).find((p) => p.text === MEETING), LONGER.join(" "), { allowOverflow: false });

  const [now, wanted] = [placesOf(bytes), placesOf(await withNotes({ ...table, rows: [ROWS[0], [ROWS[1][0], LONGER, ROWS[1][2]], ROWS[2]] }))];
  assert.equal(now.length, 3);
  now.forEach((place, i) => assert.ok(place.every((v, k) => near(v, wanted[i][k], 0.6)), `${place} instead of ${wanted[i]}`));
});

// ---------- what real files have ----------

/** The rows and columns of the page's first table, as [ys, xs]. */
function gridOf(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try { const table = readAll(doc.loadPage(0)).lines.find((l) => l.cell)?.cell.table; return table ? [table.ys, table.xs] : null; } finally { doc.destroy(); }
}
/** A page with `rows` ([y, [text, x, size]…]) between dotted or plain lines at `ys`, without any lines between the columns. */
async function ruledPdf(ys, rows, { dot, draw = () => {} } = {}) {
  const doc = await PDFDocument.create();
  const [font, page] = [await doc.embedFont(StandardFonts.Helvetica), doc.addPage([600, HEIGHT])];
  const box = (x, y, width, height, color = rgb(0.7, 0.7, 0.7)) => page.drawRectangle({ x, y: HEIGHT - y - height, width, height, color });
  for (const y of ys) {
    if (dot) for (let x = 60; x < 540; x += 1.5) box(x, y, dot(x), 0.75); else box(60, y, 480, 0.75);
  }
  draw(box);
  for (const [y, ...texts] of rows) for (const [t, x, size = SIZE] of texts) page.drawText(t, { x, y: HEIGHT - y, size, font });
  return doc.save();
}

test("a dot of a dotted line that's a hair wider than high isn't the start of a column", async () => {
  const rows = [118, 138, 158].map((y) => [y, ["Paper and pens", 64], ["Writing down what was said", 304]]);
  const bytes = await ruledPdf([100, 124, 144, 164], rows, { dot: (x) => (Math.abs(x - 150) < 0.1 ? 0.76 : 0.75) });
  assert.deepEqual(gridOf(bytes)?.[1].map(Math.round), [60, 300, 539]);
});

test("a table is still whole when its header has more lines than the rest, in smaller letters", async () => {
  const [header, body] = [[["Name of it", 64, 9], ["What it is for", 304, 9]], [["Paper and pens", 64], ["Writing down what was said", 304]]];
  const before = await ruledPdf([100, 120, 140], [[113, ...header], [134, ...body]]);
  assert.deepEqual(gridOf(before)?.[0].map(Math.round), [100, 120, 140]);

  const { bytes } = await replaceParagraph(before, paragraphsOn(before, 0).find((p) => p.text === "Name of it"),
    "Name of it, which goes on for so long that it takes three lines, however wide this column of the table is", { allowOverflow: false });

  assert.equal(gridOf(bytes)?.[0].length, 3);
});

test("a picture behind the whole page isn't in the cell in its middle", async () => {
  const rows = ROWS.map((row) => row.map((cell) => [cell[0]]));
  const tall = Array.from({ length: 24 }, (_, i) => rows[i % 3]); // the page's middle is in one of its cells
  const doc = await PDFDocument.load(await tablePdf({ rows: tall, xs: FITTED, top: 50 }));
  const scan = await doc.embedPng(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  doc.getPage(0).drawImage(scan, { x: 0, y: 0, width: 600, height: HEIGHT });
  const { cell } = paragraphsOn(await doc.save(), 0).find((p) => p.text === "Item").layout;
  assert.ok(cell.free < 1, `free ${cell.free}`);
});

test("letters whose font says they're several lines high don't make room in a row", async () => {
  const doc = mupdf.Document.openDocument(await tablePdf({ rows: ROWS, xs: FITTED }), "application/pdf");
  const { lines } = readAll(doc.loadPage(0));
  const [tape, price] = ["Tape", "3.00"].map((t) => lines.find((l) => l.text.trim() === t));
  price.bbox = [price.bbox[0], price.bbox[1] - 20, price.bbox[2], price.bbox[3] + 20];
  assert.ok(rowAround([tape], [], [], LEADING).free < 1);
  doc.destroy();
});

test("the space before the text of code boxes isn't a table's first column", async () => {
  const isText = (i) => i === 2 || i === 5;
  const rows = Array.from({ length: 8 }, (_, i) => 113 + i * 30).flatMap((y, i) => (isText(i)
    ? [[y, ["This sentence is between two of the boxes and starts at their side.", 60]]] : [[y, ["let a = 1;", 72]], [y + 13, ["let b = 2;", 72]]]));
  const bytes = await ruledPdf(Array.from({ length: 9 }, (_, i) => 100 + i * 30), rows);
  assert.equal(gridOf(bytes), null);
});

test("without a line between two columns, text keeps clear of the next one", async () => {
  const rows = [118, 138, 158].map((y) => [y, ["Paper and pens", 60], ["Writing down what was said", 304]]);
  const { layout } = paragraphsOn(await ruledPdf([100, 124, 144, 164], rows), 0).find((p) => p.text === "Paper and pens");
  assert.ok(layout.right <= 304 - 0.75 * SIZE && layout.right > 280, `right ${layout.right}`);
});

// ---------- tables without lines between their rows ----------

/** A table with lines only around its header and at its end; `rows` are [text, …] with the lines of each cell, one under the other. */
function openPdfTable(rows, columns = [64, 204, 404], apart = 0) {
  const lines = [[113, ["Name of it", columns[0]], ["What it is for", columns[1]], ["Price", columns[2]]]];
  let y = 134;
  for (const row of rows) {
    const high = Math.max(...row.map((cell) => cell.length));
    for (let i = 0; i < high; i++) lines.push([y + i * LEADING, ...row.flatMap((cell, c) => (cell[i] ? [[cell[i], columns[c]]] : []))]);
    y += high * LEADING + apart;
  }
  return ruledPdf([100, 120, y - 4], [...lines, [y + 40, ["Under the table", 60]]]);
}
const OPEN_ROWS = [
  [["Paper"], ["Writing down what was said"], ["12.50"]],
  [["Tape"], ["Fixing what is broken"], ["3.00"]],
  [["Ink"], ["Filling pens that are empty"], ["4.00"]],
];
const change = (rows, r, c, cell) => rows.map((row, i) => (i === r ? row.map((old, k) => (k === c ? cell : old)) : row));

/** Give the cell with the text `old` in such a table the text of `cell`, and check that its rows are still rows. */
async function typeInOpen(rows, r, c, cell, apart) {
  const before = await openPdfTable(rows, undefined, apart);
  const para = paragraphsOn(before, 0).find((p) => p.text === rows[r][c].join(" "));
  assert.ok(para, paragraphsOn(before, 0).map((p) => p.text).join(" | "));
  const { bytes } = await replaceParagraph(before, para, cell.join(" "), { allowOverflow: false });
  assert.ok(bytes, "it fits");
  assertSame(bytes, await openPdfTable(change(rows, r, c, cell), undefined, apart));
}

test("without lines between them, the rows under a cell that gets taller go down in all columns", async () => {
  await typeInOpen(OPEN_ROWS, 1, 1, ["Fixing what is broken and also what", "will be"]);
  await typeInOpen(OPEN_ROWS, 0, 0, ["Paper that has no lines on", "it"]);
});

test("without lines between them, rows that are further apart than a cell's lines stay so", async () => {
  const rows = change(OPEN_ROWS, 2, 1, ["Filling pens that are empty and", "a few others"]); // (shows how far apart lines are)
  await typeInOpen(rows, 1, 1, ["Fixing what is broken and also what", "will be"], 5);
});

test("a table with lines only around its header and at its end is one however many rows it has", async () => {
  const many = ["Paper", "Tape", "Ink", "Pens", "Chalk", "Glue", "Clips", "Rulers", "Pins", "Paint", "String", "Labels"].map((name, i) => [[name], [`Used for thing number ${i + 1}`], [`${i + 1}.50`]]);
  await typeInOpen(many, 2, 1, ["Used for thing number 3 and also for", "another one"]);
});

test("text in two columns between a page's header and its last line isn't a table", async () => {
  const words = "the reader sees how each part of this work was done and why it matters to those who go on with it".split(" ");
  const line = (i) => Array.from({ length: 10 }, (_, k) => words[(i * 5 + k * 3) % words.length]).join(" ");
  const texts = Array.from({ length: 24 }, (_, i) => [140 + i * LEADING, [line(i), 60], [line(i + 7), 320]]);
  const bytes = await ruledPdf([100, 120, 140 + 24 * LEADING], [[113, ["A. Writer and B. Reader", 60], ["Journal of things, 12", 320]], ...texts]);
  assert.ok(paragraphsOn(bytes, 0).every((p) => !p.layout.cell));
});

test("without lines between them, a row gets shorter with its text, down to what its other cells need", async () => {
  const rows = change(OPEN_ROWS, 1, 1, ["Fixing what is broken and also what", "will be"]);
  await typeInOpen(rows, 1, 1, ["Fixing"]);
  await typeInOpen(change(rows, 1, 0, ["Tape that is quite clear", "and sticky"]), 1, 1, ["Fixing"]);
  await typeInOpen(change(OPEN_ROWS, 1, 0, ["Tape that is quite clear", "and sticky"]), 1, 1, ["Fixing what is broken and also what", "will be"]);
});

test("paragraphs beside a paragraph that goes on aren't rows", async () => {
  const cell = ["First thing, which now takes", "two lines.", "Second thing."];
  const long = ["Paper and pens 12", "pencils and a pen", "rubbers and tapes"];
  await type({ rows: [ROWS[0], [long, ["First thing.", "Second thing."], ["12.50"]], ROWS[2]], xs: FITTED, draw: underneath }, "First thing.", cell.slice(0, 2).join(" "), cell);
});

test("without lines between them, rows are told apart even where a name is as wide as its column", async () => {
  const rows = [[["Dipole"], ["HF / VHF"], ["Broadcasting"]], [["Horn"], ["Microwave"], ["Radar, feeds"]], [["Parabolic"], ["Microwave"], ["Space links"]]];
  const columns = [64, 130, 215];
  const texts = paragraphsOn(await openPdfTable(rows, columns), 0).map((p) => p.text);
  assert.deepEqual(texts.slice(3, -1), rows.flat(2));
});

test("rows are told apart beside cells that have fewer lines, and where two columns are read as one", async () => {
  const [numbers, names] = [["101-01", "101-02", "101-03", "101-04"], ["Paper and pens", "Tape and glues", "Ink for a pen", "Rubbers, chalk"]];
  const group = await tablePdf({ rows: [[["No"], ["Name of it"], ["What it is for"]], [numbers, names, ["Writing down what", "was said there"]]], xs: edgesFor("101-01", "Paper and pens", "Writing down what") });
  assert.deepEqual(paragraphsOn(group, 0).map((p) => p.text).filter((t) => names.includes(t)), names);
  const rows = [["Dipole", "2.15 dBi", "HF / VHF"], ["Horn", "10-25 dBi", "Microwave"], ["Parabolic", "30-50 dBi", "Microwave"], ["Patch", "5-8 dBi", "UHF"]];
  const antennas = await ruledPdf([100, 120, 190], [[113, ["Class", 64], ["Typical gain, frequency", 130], ["Used for", 290]],
    ...rows.map(([name, gain, band], i) => [134 + i * LEADING, [name, 64], [gain, 130], [band, 200], ["Radio", 290]])]);
  assert.deepEqual(paragraphsOn(antennas, 0).slice(3).map((p) => p.text).sort(), rows.flatMap((row) => [...row, "Radio"]).sort());
});

test("side by side, paragraphs whose lines are level aren't rows", async () => {
  const cells = [["Paper and pens 12", "Pencils and a pen", "rubbers and tapes"], ["Writing down what was said", "at every meeting this year", "Paper is good for all of it"]];
  const xs = edgesFor("Paper and pens 12", "Writing down what was said");
  const texts = paragraphsOn(await tablePdf({ rows: [[["Item"], ["What it is for"]], cells], xs }), 0).map((p) => p.text);
  assert.deepEqual(texts.slice(2), cells.map((c) => c.join(" ")));
});

test("lists side by side aren't rows either", async () => {
  const lists = [["- Paper", "- Tape and glue", "- Ink"], ["- Writing it down", "- Fixing it", "- Filling pens"], ["12.50"]];
  const before = await tablePdf({ rows: [ROWS[0], lists, [["Glue"], ["Holding it together"], ["3.00"]]], xs: FITTED, extra: [0, LEADING, 0] });
  const para = paragraphsOn(before, 0).find((p) => p.text === "- Paper");
  const { bytes } = await replaceParagraph(before, para, "- Paper with lines on it", { allowOverflow: false });
  const placesOf = (...words) => shownOn(bytes).filter(([word]) => words.includes(word)).map((w) => Math.round(w[2]));
  assert.deepEqual(placesOf("Tape", "Ink"), [156, 170].map((y) => y + LEADING));
  assert.deepEqual(placesOf("Writing", "Fixing", "Filling"), [142, 156, 170]);
});

test("a number set a little higher than the text beside it is in the same row", async () => {
  const before = await ruledPdf([100, 120, 150], [[113, ["No", 64], ["What it is for", 84], ["No", 264], ["What it is for", 284]],
    [135, ["3", 64], ["4", 264]], [136.5, ["Fixing what is broken", 84], ["Filling empty pens", 284]], [190, ["Under the table", 60]]]);
  const { layout: { cell } } = paragraphsOn(before, 0).find((p) => p.text === "3");
  assert.equal(cell.open, null);
});

test("what's under the titles of two cards isn't a row: only the card that's edited changes", async () => {
  const doc = await PDFDocument.load(await tablePdf({ rows: [[["Paper and pens 12"], ["Tape and glue 125"]], [["", "What to write with"], ["", "What to fix it with"]]], xs: [60, 180, 300], extra: [0, LEADING] }));
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const [text, x] of [["Writing", 66], ["Fixing", 186]]) doc.getPage(0).drawText(text, { x, y: HEIGHT - 142, size: SIZE, font: bold });
  const before = await doc.save();
  const para = paragraphsOn(before, 0).find((p) => p.text === "Writing");
  const { bytes } = await replaceParagraph(before, para, "Writing what was said there", { allowOverflow: false });
  const heights = (b) => shownOn(b).filter(([word]) => word === "What").map((w) => Math.round(w[2]));
  assert.deepEqual([heights(before), heights(bytes)], [[156, 156], [156 + LEADING, 156]]);
});

test("lines drawn through a soft mask, as the shadows of boxes are, don't make a table", () => {
  const sides = "20 100 340 1 re f 20 200 340 1 re f 20 100 1 100 re f 190 100 1 100 re f 359 100 1 100 re f";
  const cellsWith = (state, inMask = "/Fade sh") => {
    const pdf = new mupdf.PDFDocument();
    const Fade = { ShadingType: 2, ColorSpace: "DeviceGray", Coords: [0, 0, 400, 0], Extend: [true, true], Function: { FunctionType: 2, Domain: [0, 1], C0: [0.5], C1: [1], N: 1 } };
    const mask = pdf.addStream(inMask, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 400, 300], Group: { S: "Transparency", CS: "DeviceGray" }, Resources: { Shading: { Fade } } });
    const resources = pdf.addObject({ Font: { F: pdf.addSimpleFont(new mupdf.Font("Helvetica"), "Latin") }, ExtGState: { Mask: { SMask: { S: "Luminosity", G: mask } } } });
    pdf.insertPage(-1, pdf.addPage([0, 0, 400, 300], 0, resources, `q ${state} 0 g ${sides} Q BT /F 12 Tf 30 180 Td (first box) Tj 170 0 Td (second box) Tj ET`));
    return paragraphsOn(pdf.saveToBuffer("").asUint8Array().slice(), 0).filter((p) => p.layout.cell).length;
  };
  assert.equal(cellsWith(""), 2);
  assert.equal(cellsWith("/Mask gs"), 0);
  assert.equal(cellsWith("/Mask gs 0 0 1 1 re f Q q"), 2, "what's drawn after it counts");
  assert.equal(cellsWith(`/Mask gs 0 0 1 1 re f Q q 1 0 0 1 0 9 cm`, `1 g ${sides}`), 2, "what's in the mask itself doesn't");
});

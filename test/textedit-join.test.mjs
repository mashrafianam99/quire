// A table that goes on on the next page stays one table when an edit moves rows from one page to the other.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, rgb } from "pdf-lib";
import * as mupdf from "mupdf";
import { paragraphsOn, replaceParagraph } from "../src/textedit-pdf.js";
import { HEIGHT, edgesFor, near, shownOn, tablePdf, topsOf } from "./tables.mjs";

const xs = edgesFor("Paper and pens 12", "Writing down what was said", "12.50 or less");
const row = (name, i) => [[name], [`Use ${i} for it`], [`${i}.50`]];
const HEADER = [["Item"], ["What it is for"], ["Price"]];
const TWO_LINES = [["Tape"], ["Use 2 for what the others", "are too good for"], ["2.50"]]; // (they show the line spacing)
const ROWS = [HEADER, row("Paper", 1), TWO_LINES, row("Ink", 3), row("Chalk", 4), row("Glue", 5), row("Pins", 6)];
const REST = [row("Clips", 7), row("Cards", 8), row("Stamps", 9)];
const [TYPED, TWO] = [" that is used for much more", ["Use 1 for it that is used for", "much more"]];
const TOP = 60; // where the table goes on on the next page
const LINE = 1.1; // how thick its lines are, about: they may end at either side of one another
const change = (rows, r, c, cell) => rows.map((cells, i) => (i === r ? cells.map((old, k) => (k === c ? cell : old)) : cells));
/** Where a table starts for its last line to be `bottom` points from the top of the page. */
const topFor = (rows, bottom) => bottom - topsOf(rows, 0, 6).at(-1);

/** One document of the first pages of several, each a table: {rows, top, …}. */
async function pagesOf(...tables) {
  const doc = await PDFDocument.create();
  for (const table of tables) {
    const [page] = await doc.copyPages(await PDFDocument.load(await tablePdf({ xs, ...table })), [0]);
    doc.addPage(page);
  }
  return doc.save();
}
const countOf = (bytes) => { const doc = mupdf.Document.openDocument(bytes, "application/pdf"); try { return doc.countPages(); } finally { doc.destroy(); } };
const paraOf = (bytes, text, page = 0) => paragraphsOn(bytes, page).find((p) => p.text === text);
const grow = (bytes, text, page = 0) => replaceParagraph(bytes, paraOf(bytes, text, page), `${text}${TYPED}`, { allowOverflow: false });

/** Check that a page shows this table: its words in the same places, and its lines, some of which may be drawn twice. */
async function assertShows(bytes, pageIndex, table) {
  const [is, wanted] = [shownOn(bytes, pageIndex), shownOn(await tablePdf({ xs, ...table }))];
  const isLine = ([what]) => what === "drawing";
  const listed = (items) => items.map(([what, ...place]) => `${what} ${place.map((v) => v.toFixed(1)).join(" ")}`);
  const isAt = ([a, ...p]) => ([b, ...q]) => a === b && p.every((v, i) => near(v, q[i], a === "drawing" ? LINE : 0.6));
  const isOn = ([, a, b, c, d]) => ([, x0, y0, x1, y1]) => a > x0 - LINE && b > y0 - LINE && c < x1 + LINE && d < y1 + LINE;
  assert.deepEqual({ missing: listed(wanted.filter((item) => !is.some(isAt(item)))),
    extra: listed(is.filter((item) => !wanted.some(isLine(item) ? (other) => isLine(other) && isOn(item)(other) : isAt(item)))),
    words: is.filter((item) => !isLine(item)).length }, { missing: [], extra: [], words: wanted.filter((item) => !isLine(item)).length });
}

for (const pieces of [true, false]) {
  test(`rows that go over go under the header that the table repeats on the next page (borders ${pieces ? "cell by cell" : "along the whole table"})`, async () => {
    const top = topFor(ROWS, 768);
    const before = await pagesOf({ rows: ROWS, top, pieces }, { rows: [HEADER, ...REST], top: TOP, pieces });
    const { bytes, newPage, lastPage } = await grow(before, "Use 1 for it");
    assert.deepEqual([countOf(bytes), newPage, lastPage], [2, null, 1]);
    await assertShows(bytes, 0, { rows: change(ROWS, 1, 1, TWO).slice(0, -1), top, pieces });
    await assertShows(bytes, 1, { rows: [HEADER, ROWS.at(-1), ...REST], top: TOP, pieces });
  });
}

test("they go on top of the rest of a table that doesn't repeat its header", async () => {
  const top = topFor(ROWS, 768);
  const before = await pagesOf({ rows: ROWS, top, pieces: true }, { rows: REST, top: TOP, pieces: true });
  const { bytes, newPage, lastPage } = await grow(before, "Use 1 for it");
  assert.deepEqual([countOf(bytes), newPage, lastPage], [2, null, 1]);
  await assertShows(bytes, 1, { rows: [ROWS.at(-1), ...REST], top: TOP, pieces: true });
});

test("a row that gets longer goes over whole and joins the rest there", async () => {
  const top = topFor(ROWS, 768);
  const before = await pagesOf({ rows: ROWS, top, pieces: true }, { rows: [HEADER, ...REST], top: TOP, pieces: true });
  const { bytes } = await grow(before, "Use 6 for it");
  await assertShows(bytes, 0, { rows: ROWS.slice(0, -1), top, pieces: true });
  await assertShows(bytes, 1, { rows: [HEADER, [["Pins"], ["Use 6 for it that is used for", "much more"], ["6.50"]], ...REST], top: TOP, pieces: true });
});

test("a row without text that goes over joins the rest there too", async () => {
  const empty = [[""], [""], [""]]; // to be filled in, or where a page ends in the middle of a row
  const rows = [...ROWS.slice(0, -1), empty];
  const top = topFor(rows, 768);
  const before = await pagesOf({ rows, top, pieces: true }, { rows: [HEADER, ...REST], top: TOP, pieces: true });
  const { bytes, newPage, lastPage } = await grow(before, "Use 1 for it");
  assert.deepEqual([countOf(bytes), newPage, lastPage], [2, null, 1]);
  await assertShows(bytes, 0, { rows: change(rows, 1, 1, TWO).slice(0, -1), top, pieces: true });
  await assertShows(bytes, 1, { rows: [HEADER, empty, ...REST], top: TOP, pieces: true });
});

test("the header itself may be what's edited", async () => {
  const top = topFor(ROWS, 768);
  const before = await pagesOf({ rows: ROWS, top, pieces: true }, { rows: [HEADER, ...REST], top: TOP, pieces: true });
  const { bytes } = await grow(before, "What it is for");
  await assertShows(bytes, 1, { rows: [HEADER, ROWS.at(-1), ...REST], top: TOP, pieces: true });
});

test("a header isn't left alone at the end of a page when it gets longer: it goes over too", async () => {
  const above = ({ text }) => text("Something else that is on this page.", 60, 100);
  const top = topFor([HEADER, TWO_LINES], 768);
  const before = await pagesOf({ rows: [HEADER, TWO_LINES], top, pieces: true, draw: above }, { rows: REST, top: TOP, pieces: true });
  const { bytes, newPage, lastPage } = await replaceParagraph(before, paraOf(before, "What it is for"), "What it is for, and what else it may be used for", { allowOverflow: false });
  assert.deepEqual([countOf(bytes), newPage, lastPage], [2, null, 1]);
  assert.equal(shownOn(bytes, 0).map(([what]) => what).join(" "), "Something else that is on this page.");
  await assertShows(bytes, 1, { rows: [[["Item"], ["What it is for, and what else", "it may be used for"], ["Price"]], TWO_LINES, ...REST], top: TOP, pieces: true });
});

test("the rows that this pushes out of the next page join the table on the page after it", async () => {
  const names = ["Clips", "Cards", "Stamps", "Maps", "Labels", "Threads", "Buttons"];
  const [full, last] = [[HEADER, ...names.map((name, i) => row(name, 7 + i))], [row("Hooks", 14), row("Pegs", 15)]];
  const top = topFor(ROWS, 768);
  const [second, third] = [{ top: topFor(full, 768), pieces: true }, { top: TOP, pieces: true }];
  const before = await pagesOf({ rows: ROWS, top, pieces: true }, { rows: full, ...second }, { rows: [HEADER, ...last], ...third });
  const { bytes, newPage, lastPage } = await grow(before, "Use 1 for it");
  assert.deepEqual([countOf(bytes), newPage, lastPage], [3, null, 2]);
  await assertShows(bytes, 1, { rows: [HEADER, ROWS.at(-1), ...full.slice(1, -1)], ...second });
  await assertShows(bytes, 2, { rows: [HEADER, full.at(-1), ...last], ...third });
});

test("a table on the next page is only cut between its rows", async () => {
  const names = ["Clips", "Cards", "Stamps", "Maps", "Labels", "Threads", "Buttons"];
  const other = [[["Another"], ["table"]], ...names.map((name, i) => [[name], [`Kept in box ${i}`]])];
  const columns = { xs: [60, 260, 500], pieces: false };
  const before = await pagesOf({ rows: ROWS, top: topFor(ROWS, 768) }, { rows: other, top: topFor(other, 768), ...columns });
  const { bytes } = await grow(before, "Use 1 for it");
  assert.equal(countOf(bytes), 3);
  const words = (page) => shownOn(bytes, page).map(([word]) => word);
  // the row and the space after it take more than one row of the other table
  assert.deepEqual(["Pins", ...names].map((name) => [1, 2].find((page) => words(page).includes(name))), [1, 1, 1, 1, 1, 1, 2, 2]);
  const start = shownOn(bytes, 1).find(([word]) => word === "Another")[2] - 16;
  const rest = shownOn(bytes, 1).filter(([what, , y]) => what === "drawing" && y > start - 2);
  assert.ok(Math.abs(Math.max(...rest.map((d) => d[4])) - start - topsOf(other, 0, 6).at(-3)) < 2, "its sides end with its last row");
  await assertShows(bytes, 2, { rows: other.slice(-2), top: shownOn(bytes, 2).find(([word]) => word === "Threads")[2] - 16, ...columns });
});

for (const [where, isRepeated] of [["under the header", true], ["above the rest", false]]) {
  test(`the shade of a row that goes over doesn't cover a thicker line ${where}`, async () => {
    const [top, rest, thick] = [topFor(ROWS, 768), isRepeated ? [HEADER, ...REST] : REST, 4];
    const line = ({ page, tops }) => page.drawLine({ start: { x: xs[0], y: HEIGHT - tops[Number(isRepeated)] }, end: { x: xs.at(-1), y: HEIGHT - tops[Number(isRepeated)] }, thickness: thick });
    const before = await pagesOf({ rows: ROWS, top, fills: ROWS.map((_, i) => i === 6 && [1, 0.9, 0.8]) }, { rows: rest, top: TOP, draw: line });
    const { bytes } = await grow(before, "Use 1 for it");
    const drawn = shownOn(bytes, 1).filter(([what]) => what === "drawing").map(([, x0, y0, , y1]) => ({ x0, y0, y1, height: y1 - y0 }));
    const [shade] = drawn.filter(({ x0, height }) => near(x0, 60, 0.1) && height > 20);
    const { y0, y1 } = drawn.find(({ height }) => near(height, thick, 0.2));
    assert.ok(isRepeated ? shade.y0 > y1 - 0.01 : shade.y1 < y0 + 0.01, `${shade.y0} to ${shade.y1}, the line ${y0} to ${y1}`);
  });
}

test("on a new page the rows start as high as the text on their own page, not where its running header is", async () => {
  const head = (name) => ({ text }) => { text("A list of everything", 60, 30); text(name, 60, 60); };
  const before = await pagesOf({ rows: [HEADER, ...REST], top: 100, draw: head("Things to keep") }, { rows: ROWS, top: topFor(ROWS, 768), draw: head("Things to write with") });
  const { bytes, newPage } = await grow(before, "Use 1 for it", 1);
  assert.equal(newPage, 2);
  const start = Math.min(...shownOn(bytes, 2).filter(([what]) => what === "drawing").map((d) => d[2]));
  assert.ok(start > 45 && start < 60, String(start));
});

for (const isRepeated of [true, false]) {
  test(`a table that goes over with its heading goes on in its rest there, which ${isRepeated ? "loses the header it repeated" : "has no header"}`, async () => {
    const [heading, own] = [(y) => ({ page, font }) => page.drawText("What we have", { x: 60, y: HEIGHT - y, size: 14, font }), [[["Item"], ["What it is for,", "or may be"], ["Price"]], row("Paper", 1)]];
    const top = topFor(own, 768);
    const rest = { rows: isRepeated ? [own[0], ...REST] : REST, top: TOP, pieces: true };
    const before = await pagesOf({ rows: own, top, pieces: true, draw: (shown) => { shown.text("Before it.", 60, 60); heading(top - 12)(shown); } }, rest);
    const { bytes, newPage, lastPage } = await grow(before, "Use 1 for it");
    assert.deepEqual([countOf(bytes), newPage, lastPage], [2, null, 1]);
    assert.deepEqual(shownOn(bytes, 0).map(([word]) => word), ["Before", "it."]);
    const start = shownOn(bytes, 1).find(([word]) => word === "Item")[2] - 16;
    assert.ok(start > TOP + 10 && start < TOP + 30, String(start));
    await assertShows(bytes, 1, { rows: [...change(own, 1, 1, TWO), ...REST], top: start, pieces: true, draw: heading(start - 12) });
  });
}

test("the header that a table repeats on every page isn't taken for the pages' running header", async () => {
  const before = await pagesOf({ rows: ROWS, top: topFor(ROWS, 768), pieces: true }, { rows: [HEADER, ...REST], top: TOP, pieces: true }, { rows: [HEADER, ...REST], top: TOP, pieces: true });
  const { bytes, newPage, lastPage } = await grow(before, "Use 1 for it");
  assert.deepEqual([newPage, lastPage], [null, 1]);
  await assertShows(bytes, 1, { rows: [HEADER, ROWS.at(-1), ...REST], top: TOP, pieces: true });
});

test("the rows of a table on wide pages join the rest of it too", async () => {
  const [wide, rows] = [450, ROWS];
  const cropped = async (bytes) => { const doc = await PDFDocument.load(bytes); doc.getPages().forEach((page) => page.setMediaBox(0, HEIGHT - wide, 600, wide)); return doc.save(); };
  const before = await cropped(await pagesOf({ rows, top: topFor(rows, wide - 32), pieces: true }, { rows: [HEADER, ...REST], top: TOP, pieces: true }));
  const { newPage, lastPage } = await grow(before, "Use 1 for it");
  assert.deepEqual([newPage, lastPage], [null, 1]);
});

test("a row that goes over by itself still has its text in the middle of its cells", async () => {
  const table = { rows: ROWS, top: topFor(ROWS, 768), valign: 0.5 };
  const { bytes } = await grow(await pagesOf(table), "Use 6 for it");
  const rows = change(ROWS, 6, 1, ["Use 6 for it that is used for", "much more"]);
  await assertShows(bytes, 1, { ...table, rows: rows.slice(-1), top: 72 }); // (the page it left had nothing in its upper half)
});

for (const next of ["and joins the rest there", "and comes above other text", "to a page of its own"]) {
  test(`a row without lines at its sides grows with its text when it goes over ${next}`, async () => {
    // only lines under the cells, and every other row shaded (a plain one by itself doesn't look like a table)
    const onPaper = (draw) => ({ rows: [], draw: ({ page, text }) => { // (it hides the lines that tablePdf draws)
      page.drawRectangle({ x: 0, y: 0, width: 600, height: HEIGHT, color: rgb(1, 1, 1) });
      draw(page, text);
    } });
    const striped = (rows, top) => onPaper((page, text) => {
      const tops = topsOf(rows, top, 6);
      rows.forEach((cells, r) => {
        cells.forEach((lines, c) => {
          const [x, y, width] = [xs[c], HEIGHT - tops[r + 1], xs[c + 1] - xs[c]];
          if (r % 2 || !r) page.drawRectangle({ x, y, width, height: tops[r + 1] - tops[r], color: r ? rgb(0.95, 0.95, 0.95) : rgb(0.6, 0.8, 1) });
          page.drawRectangle({ x, y, width, height: 0.8, color: rgb(0.7, 0.7, 0.7) });
          const [free, high] = [tops[r + 1] - tops[r] - 12, lines.length * 14];
          lines.forEach((line, i) => text(line, x + 6, tops[r] + 16 + i * 14 + (free - high) / 2));
        });
      });
    });
    const joins = next.includes("joins");
    const other = onPaper((_, text) => ["What comes after the table is told", "in the next few lines, which go on", "for a while."].forEach((line, i) => text(line, 60, 71 + i * 14)));
    const before = await pagesOf(striped(ROWS, topFor(ROWS, 768)), ...(joins ? [striped([HEADER, ...REST], TOP)] : next.includes("other") ? [other] : []));
    const { bytes } = await grow(before, "Use 6 for it");
    const shown = shownOn(bytes, 1);
    const at = (word) => shown.find(([w]) => w === word)?.[2];
    assert.ok(at("more") - at("Pins") > 6, "the typed text is there");
    assert.ok(near(at("Pins") * 2, at("used") + at("more"), 1), "what's beside it is in the middle");
    const line = Math.min(...shown.filter(([what, , y0, , y1]) => what === "drawing" && y1 - y0 < 2 && y0 > at("Pins")).map((d) => d[2]));
    assert.ok(near(line - at("more"), 26 - 16, 1.5), `the line under the row is ${line - at("more")} pt under its last line`);
    if (joins) assert.ok(near(at("Clips") - at("Pins"), 33, 1), `the next row is ${at("Clips") - at("Pins")} pt lower`);
    if (next.includes("other")) assert.ok(at("comes") > line + 8, "what's below makes room");
  });
}

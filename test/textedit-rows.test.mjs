// When a paragraph gets longer, what's under it moves down: the rows of a table or a form whole, but not a column of its own beside it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { paragraphsOn, replaceParagraph } from "../src/textedit-pdf.js";
import { DOT, HEIGHT, LEADING, SIZE, assertSame, edgesFor, helvetica, shownOn, tablePdf } from "./tables.mjs";

/** A page of texts, [text, x, y: from the top of the page, size], and boxes, [x0, y0, x1, y1]; `draw(page)` adds the rest. */
async function pageOf(texts, boxes = [], draw = () => {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, HEIGHT]);
  for (const [x0, y0, x1, y1] of boxes) page.drawRectangle({ x: x0, y: HEIGHT - y1, width: x1 - x0, height: y1 - y0, borderWidth: 1, borderColor: rgb(0.4, 0.4, 0.4) });
  for (const [text, x, y, size = SIZE] of texts) page.drawText(text, { x, y: HEIGHT - y, size, font });
  await draw(page, doc);
  return doc.save();
}
/** The document after its paragraph `text` got `added` as another line. */
async function withLine(bytes, text, added) {
  const para = paragraphsOn(bytes, 0).find((p) => p.text === text);
  const result = await replaceParagraph(bytes, para, `${text}\n${added}`, { allowOverflow: false });
  assert.ok(result.bytes, "it's written");
  return result.bytes;
}

test("a table under a short heading goes down whole", async () => {
  const rows = [["Item", "What it is for", "Price"], ["Paper", "Writing", "1.50"], ["Tape", "Mending", "2.50"]].map((row) => row.map((cell) => [cell]));
  const xs = edgesFor("Paper and pens", "Writing down what was said", "12.50");
  const heading = (more) => ({ text }) => ["Prices", ...more].forEach((t, i) => text(t, 60, 80 + i * LEADING));
  const before = await tablePdf({ rows, xs, top: 100, draw: heading([]) });
  const after = await withLine(before, "Prices", "this year");
  const down = Number((paragraphsOn(after, 0).find((p) => p.text === "Paper").starts[0][1] - paragraphsOn(before, 0).find((p) => p.text === "Paper").starts[0][1]).toFixed(1));
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await tablePdf({ rows, xs, top: 100 + down, draw: ({ text }) => { text("Prices", 60, 80); text("this year", 60, 80 + down); } }));
});

test("the rows of a form go down whole", async () => {
  const fields = [["Name", "Ada Lovelace"], ["Born", "10 December 1815"], ["Town", "London"], ["Work", "Notes on the engine"]];
  const form = (from, first) => pageOf([...first, ...fields.flatMap(([label, value], i) => [[label, 60, from + i * 24], [value, 300, from + i * 24]])]);
  const after = await withLine(await form(110, [["Details", 60, 80]]), "Details", "of the writer");
  const down = paragraphsOn(after, 0).find((p) => p.text === "Name").starts[0][1] - 110;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await form(110 + down, [["Details", 60, 80], ["of the writer", 60, 80 + down]]));
});

test("a large number a little lower than the heading beside it goes down with that", async () => {
  const parts = (down, first) => pageOf([...first, ...["Seeds", "Bulbs"].flatMap((t, i) => [[String(i + 1), 60, 122 + down + i * 50, 24], [t, 110, 120 + down + i * 50, 18]])]);
  const after = await withLine(await parts(0, [["Parts", 60, 80]]), "Parts", "of it");
  const down = paragraphsOn(after, 0).find((p) => p.text === "1").starts[0][1] - 122;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await parts(down, [["Parts", 60, 80], ["of it", 60, 80 + down]]));
});

const CARDS = [["Seeds are for", "the spring."], ["Bulbs go into", "the ground."], ["Trees will do", "at any time."]];
/** Cards of the same size side by side, 130 wide, with a text of two lines each. */
const cards = (first, top, count) => pageOf([...first, ...CARDS.slice(0, count).flatMap((lines, i) => lines.map((t, k) => [t, 70 + i * 140, top + 20 + k * LEADING]))],
  Array.from({ length: count }, (_, i) => [60 + i * 140, top, 190 + i * 140, top + 50]));

test("a row of cards under a title goes down whole, also those further right than the title", async () => {
  const title = "What is for sale in here, and when";
  const after = await withLine(await cards([[title, 60, 80]], 100, 3), title, "of the year");
  const down = paragraphsOn(after, 0).find((p) => p.text.startsWith("Seeds")).starts[0][1] - 120;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await cards([[title, 60, 80], ["of the year", 60, 80 + down]], 100 + down, 3));
});

test("a card under the heading next to it stays where it is", async () => {
  const after = await withLine(await cards([["First", 70, 80], ["Second", 210, 80]], 100, 2), "First", "of them");
  const found = (start) => paragraphsOn(after, 0).find((p) => p.text.startsWith(start)).starts[0][1];
  assert.ok(found("Seeds") - 120 > SIZE, "its own went down");
  assert.equal(found("Bulbs"), 120);
});

test("the dots drawn before a list's items go down with them, also when it's taken along from beside", async () => {
  const items = [["Peas", "Tulips"], ["Beans", "Crocuses"], ["Carrots", "Daffodils"]];
  // (what's further left has lines of its own, so it isn't in these rows)
  for (const notes of [[], [["a", 20, 117], ["b", 20, 141]]]) {
    const lists = (from, first) => pageOf([["Seeds", 60, 80], ...notes, ...first, ...items.flatMap(([a, b], i) => [[a, 60, from + i * 24], [b, 320, from + i * 24]])],
      items.map((_, i) => [48, from + i * 24 - 6, 52, from + i * 24 - 2]));
    const after = await withLine(await lists(110, [["Bulbs", 320, 80]]), "Bulbs", "indoors");
    const down = paragraphsOn(after, 0).find((p) => p.text === "Peas").starts[0][1] - 110;
    assert.ok(down > SIZE, `it went down ${down}`);
    assertSame(after, await lists(110 + down, [["Bulbs", 320, 80], ["indoors", 320, 80 + down]]));
  }
});

const LEFT = ["Seeds are sown in early spring", "and watered every other day", "until the first leaves show."];
const RIGHT = ["Bulbs are put in the ground in", "autumn, before the first frost,", "and flower when it gets warm."];

test("text in a column of its own beside it stays", async () => {
  const columns = (from, first) => pageOf([...first, ["Bulbs", 320, 80], ...LEFT.map((t, i) => [t, 60, from + i * LEADING]), ...RIGHT.map((t, i) => [t, 320, 110 + i * LEADING])]);
  const after = await withLine(await columns(110, [["Seeds", 60, 80]]), "Seeds", "for the garden");
  const down = paragraphsOn(after, 0).find((p) => p.text.startsWith("Seeds are")).starts[0][1] - 110;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await columns(110 + down, [["Seeds", 60, 80], ["for the garden", 60, 80 + down]]));
});

test("a box beside the one it's in stays, even if their lines are level", async () => {
  const [left, right] = [["Small", "Cheap", "Quick"], ["Large", "Dear", "Slow"]];
  const boxes = (down, first) => pageOf([...first, ["Buses", 320, 80], ...left.map((t, i) => [t, 60, 110 + down + i * 24]), ...right.map((t, i) => [t, 320, 110 + i * 24])],
    [[50, 60, 290, 180 + down], [310, 60, 550, 180]]);
  const after = await withLine(await boxes(0, [["Bikes", 60, 80]]), "Bikes", "and scooters");
  const down = paragraphsOn(after, 0).find((p) => p.text === "Small").starts[0][1] - 110;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await boxes(down, [["Bikes", 60, 80], ["and scooters", 60, 80 + down]]));
});

test("a table under two columns goes down whole, and the text beside stays", async () => {
  const rows = [["Kind", "When"], ["Seeds", "Spring"], ["Bulbs", "Autumn"]];
  const page = (down, first) => pageOf([...first, ...RIGHT.map((t, i) => [t, 320, 80 + i * LEADING]), ...rows.flatMap(([a, b], i) => [[a, 60, 150 + down + i * 24], [b, 320, 150 + down + i * 24]])]);
  const own = LEFT.map((t, i) => [t, 60, 80 + i * LEADING]);
  const after = await withLine(await page(0, own), LEFT.join(" "), "Then they are planted out.");
  const down = paragraphsOn(after, 0).find((p) => p.text === "Kind").starts[0][1] - 150;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await page(down, [...own, ["Then they are planted out.", 60, 80 + 3 * LEADING]]));
});

/**
 * A receipt: a label at the right with a number and a date under it (`down` further down than at first), beside them a title and an address
 * that ends at `billTo`, and under all of that an empty form across the page from `form` on.
 */
const receipt = (label, { down = 0, leading = LEADING, billTo = 160, form = 220, size = 90 } = {}) => pageOf([
  ["PAYMENT", 60, 80, 24], ["RECEIPT", 60, 108, 24], ...["Bill to", "A. Reader", "Long Lane 5", "Oldtown"].map((t, i) => [t, 60, 140 + i * 20]).filter(([, , y]) => y <= billTo), ...label.map((t, i) => [t, 460, 70 + i * leading]), ["Number 12", 420, 130 + down], ["Date 3 May", 420, 150 + down], ["Total", 430, form + 20],
], [[60, form, 540, form + size], [60, form + 30, 300, form + size], [420, form + size, 540, form + size + 30]]);
const downBy = (bytes) => paragraphsOn(bytes, 0).find((p) => p.text.startsWith("Number")).starts[0][1] - 130;

test("an empty form that reaches past the side of what's above it goes down whole, as far as the longer column above it gets longer", async () => {
  for (const [billTo, longer] of [[140, 0], [160, 10], [200, 50]]) { // how much lower the address reaches than the date
    const after = await withLine(await receipt(["Fernwood"], { billTo }), "Fernwood", "and sons");
    const down = downBy(after);
    assert.ok(down > SIZE, `the number went down ${down}`);
    assertSame(after, await receipt(["Fernwood", "and sons"], { billTo, down, leading: down, form: 220 + Math.max(0, down - longer) }));
  }
});

test("what's far below in a table doesn't count as the column of a label above it", async () => {
  const heads = [["Item", 70], ["Pieces", 200], ["Price", 330], ["Sum", 460]];
  const page = (label, down) => pageOf([["PAYMENT", 60, 80, 24], ["RECEIPT", 60, 108, 24], ["Name", 60, 160], ["Town", 60, 190], ...label.map((t, i) => [t, 460, 70 + i * down]), ["Number 12", 420, 130 + (label.length - 1) * down],
    ...heads.map(([t, x]) => [t, x, 250]), ...heads.map(([, x], i) => [String(i), x, 280])], [[170, 160, 390, 161], [170, 190, 390, 191], ...heads.map(([, x]) => [x - 10, 235, x + 120, 265]), [60, 265, 580, 295]]);
  const after = await withLine(await page(["Fernwood"], 0), "Fernwood", "and sons");
  const down = downBy(after);
  assert.ok(down > SIZE, `the number went down ${down}`);
  assertSame(after, await page(["Fernwood", "and sons"], down));
});

test("a card beside the one that grows stays whole, and what's under both goes down as far as it has to", async () => {
  const lists = [["Peas", "Beans"], ["Tulips", "Crocuses", "Daffodils"]];
  const page = (title, step = 0, under = 0) => {
    const down = (title.length - 1) * step;
    return pageOf([...title.map((t, i) => [t, 60, 80 + i * step]), ["Bulbs", 320, 80], ...lists.flatMap((list, c) => list.map((t, i) => [t, 60 + c * 260, 106 + (c ? 0 : down) + i * (24 - c * 5)])),
      ["What is under both cards reaches from the left one far into the right one.", 60, 200 + under]], [[50, 64, 290, 140 + down], [310, 64, 550, 160]]);
  };
  const added = ["for the garden", "and the balcony", "and the yard"];
  for (const count of [1, 3]) { // (the card beside is 20 longer)
    const after = await withLine(await page(["Seeds"]), "Seeds", added.slice(0, count).join("\n"));
    const step = (paragraphsOn(after, 0).find((p) => p.text === "Peas").starts[0][1] - 106) / count;
    assert.ok(step > SIZE, `each line takes ${step}`);
    assertSame(after, await page(["Seeds", ...added.slice(0, count)], step, Math.max(0, count * step - 20)));
  }
});

test("the empty boxes of a form stay beside their labels", async () => {
  const labels = ["Name", "Born in", "Town", "Work"];
  for (const [left, width, height] of [[180, 300, 20], [36, 16, 16]]) { // boxes to write in, and boxes to tick
    const form = (first, step = 0, down = 0) => pageOf([...first.map((t, i) => [t, 60, 80 + i * step]), ...labels.slice(1).map((t, i) => [t, 60, 110 + i * 30 + down])],
      labels.map((_, i) => [left, 66 + i * 30 + (i ? down : 0), left + width, 66 + i * 30 + height + (i ? down : 0)]));
    const after = await withLine(await form(["Name"]), "Name", "and surname\nas in the passport");
    const [step, down] = [paragraphsOn(after, 0).find((p) => p.text.startsWith("Born")).starts[0][1] - 110].flatMap((d) => [13.2, d]);
    assert.ok(down > SIZE, `the next one went down ${down}`);
    assertSame(after, await form(["Name", "and surname", "as in the passport"], step, down));
  }
});

test("a card grows by itself, also when its sides are drawn over it, and the bar beside a text doesn't when it's the text's next to it", async () => {
  const lefts = [60, 220, 380];
  const cards = (names, tall, down = 0) => pageOf([...names, ...lefts.map((x, i) => [`Text ${i + 1}`, x + 12, 110 + (i === 1 ? down : 0)])],
    lefts.flatMap((x, i) => [[x + 1, 67, x + 149, tall[i] - 1], [x, 66, x + 3, tall[i]], [x + 147, 66, x + 150, tall[i]], [x, tall[i] - 3, x + 150, tall[i]]]));
  const names = [["One", 72, 80], ["Two", 232, 80], ["Three", 392, 80]];
  const after = await withLine(await cards(names, [140, 140, 140]), "Two", "or more");
  const down = paragraphsOn(after, 0).find((p) => p.text === "Text 2").starts[0][1] - 110;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await cards([...names, ["or more", 232, 80 + down]], [140, 140 + down, 140], down));

  const bars = (first, by = 0) => pageOf([["Before", 60, 90, 18], ...first, ["Text under it", 219, 130 + by]], [[180, 66, 186, 140], [205, 66, 211, 140 + by]]);
  const longer = await withLine(await bars([["After", 219, 90, 18]]), "After", "that");
  const by = paragraphsOn(longer, 0).find((p) => p.text === "Text under it").starts[0][1] - 130;
  assert.ok(by > 18, `it went down ${by}`);
  assertSame(longer, await bars([["After", 219, 90, 18], ["that", 219, 90 + by, 18]], by));
});

test("columns that nearly touch aren't one line, and the steps under them go down level", async () => {
  const wide = "Choose the first numbers and set the counter";
  const right = 60 + helvetica.widthOfTextAtSize(wide, SIZE) + SIZE * 1.05;
  const steps = (more, down = 0) => pageOf([["1. Start", 60, 80], ["2. Next", right, 80], [`${wide} `, 60, 110], ["to none at all.", 60, 124], ["For each of them work out", right, 110], ["what it is now.", right, 124], ...more,
    ["3. Check", 60, 160 + down], ["4. End", right, 160 + down], ["See how far it is off.", 60, 190 + down], ["Tell what came out.", right, 190 + down]]);
  const before = await steps([]);
  const para = paragraphsOn(before, 0).find((p) => p.text.startsWith("For each"));
  assert.equal(para?.text, "For each of them work out what it is now.");
  const { bytes: after } = await replaceParagraph(before, para, `${para.text}\nAnd so on.`, { allowOverflow: false });
  const down = paragraphsOn(after, 0).find((p) => p.text === "4. End").starts[0][1] - 160;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await steps([["And so on.", right, 124 + down]], down));
});

test("the marks of a list go down with their items, also when they stand as far from them as columns do", async () => {
  const left = 60 + helvetica.widthOfTextAtSize("§", SIZE) + SIZE;
  const list = (more, down = 0) => pageOf([["§", 60, 80], ["First of them", left, 80], ...more, ["§", 60, 110 + down], ["Second one here", left, 110 + down], ["§", 60, 140 + down], ["And the last of all", left, 140 + down]]);
  const before = await list([]);
  const para = paragraphsOn(before, 0).find((p) => p.text.includes("First"));
  assert.equal(para.text, "§ First of them");
  const { bytes: after } = await replaceParagraph(before, para, `${para.text}\nand more`, { allowOverflow: false });
  const down = paragraphsOn(after, 0).find((p) => p.text.includes("Second")).starts[0][1] - 110;
  assert.ok(down > SIZE, `it went down ${down}`);
  assert.deepEqual(shownOn(after).filter(([word]) => word === "§").map(([, , y]) => Math.round(y - down)).sort((a, b) => a - b), [Math.round(80 - down), 110, 140]);
});

test("a list item with a larger mark is one paragraph with the lines under it, in the size of its text", async () => {
  const items = [["§", 60, 80, 16], ["An item that's as wide as the text on this page gets, so that it", 82, 80], ["goes on under itself", 82, 94], ["§", 60, 120, 16], ["Another one that's as wide as the text on this page gets, so it", 82, 120], ["does so too", 82, 134]];
  const found = paragraphsOn(await pageOf(items), 0);
  assert.deepEqual(found.map(({ text, size }) => [text.slice(0, 9), text.slice(-6), size]), [["§ An item", "itself", SIZE], ["§ Another", "so too", SIZE]]);
});

test("artwork behind a box isn't a card beside it, and stays when that grows", async () => {
  const cover = (first, down = 0) => pageOf([...first, ["Seeds", 80, 150 + down], ["Bulbs", 80, 180 + down], ["Ada Lovelace", 60, 250 + down], ["Read more in the notes", 420, 250 + down]],
    [[60, 100, 500, 210 + down], [60, 230 + down, 540, 231 + down]], (page) => {
      page.drawEllipse({ x: 60, y: HEIGHT - 200, xScale: 110, yScale: 110, color: rgb(0.9, 0.9, 1) });
      const round = "M -60 -0.1 C -60 -33 -33 -60 0 -60 C 33 -60 60 -33 60 -0.1 L 60 0.1 C 60 33 33 60 0 60 C -33 60 -60 33 -60 0.1 Z"; // (a bit of its sides is straight, as browsers write it)
      page.drawSvgPath(round, { x: 470, y: HEIGHT - 110, color: rgb(0.9, 0.9, 1) });
    });
  const after = await withLine(await cover([["In here", 80, 120]]), "In here", "and there");
  const down = paragraphsOn(after, 0).find((p) => p.text === "Seeds").starts[0][1] - 150;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await cover([["In here", 80, 120], ["and there", 80, 120 + down]], down));
});

test("a circle behind a box that text runs across isn't part of that: the box grows where there's room for it", async () => {
  const cover = (first, down = 0) => pageOf([...first, ["Seeds and all of the other things to plant", 80, 630 + down], ["Bulbs", 80, 660 + down]], [[60, 580, 500, 680 + down]],
    (page) => page.drawEllipse({ x: 60, y: HEIGHT - 680, xScale: 110, yScale: 110, color: rgb(0.9, 0.9, 1) })); // (it reaches lower than text may)
  const after = await withLine(await cover([["In here", 80, 600]]), "In here", "and there");
  const down = paragraphsOn(after, 0).find((p) => p.text === "Bulbs").starts[0][1] - 660;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await cover([["In here", 80, 600], ["and there", 80, 600 + down]], down));
});

test("a tag behind the first word of a line keeps its height when the line becomes two", async () => {
  const page = (first, down = 0) => pageOf([...first, ["What comes after it", 60, 110 + down]], [], (sheet) => sheet.drawRectangle({ x: 56, y: HEIGHT - 84, width: 42, height: 16, color: rgb(0.9, 0.9, 1) }));
  const line = "Output  What everybody agreed on";
  const after = await withLine(await page([[line, 60, 80]]), line, "and more");
  const down = paragraphsOn(after, 0).find((p) => p.text === "What comes after it").starts[0][1] - 110;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await page([[line, 60, 80], ["and more", 60, 80 + down]], down));
});

test("the arrows to a circle stay when its text gets longer, and the caption goes down with what's under it", async () => {
  const scheme = (first, down = 0) => pageOf([["In", 100, 124], ...first, ["Out", 480, 124], ["Figure 1. What goes in comes out again, after a while in there", 146, 200 + down], ["1.2 What it does", 60, 224 + down], ["It does nothing at all with what goes in, as everybody can see", 60, 246 + down]],
    [[70, 100, 148, 145], [447, 100, 525, 145], [148, 134, 250, 135], [348, 134, 447, 135]], (page) => page.drawEllipse({ x: 299, y: HEIGHT - 120, xScale: 50, yScale: 50, borderWidth: 1, borderColor: rgb(0.4, 0.4, 0.4) }));
  const centred = (text) => 299 - helvetica.widthOfTextAtSize(text, SIZE) / 2;
  const after = await withLine(await scheme([["Waiting", centred("Waiting"), 118]]), "Waiting", "room");
  const down = paragraphsOn(after, 0).find((p) => p.text.startsWith("1.2")).starts[0][1] - 224;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await scheme([["Waiting", centred("Waiting"), 118], ["room", centred("room"), 118 + down]], down));
});

test("a button grows with its text, and the one right beside it stays", async () => {
  const page = (lines, step = 0) => { const down = (lines.length - 1) * step; return pageOf([...lines.map((t, i) => [t, 66, 80 + i * step]), ["Sign up", 120, 80], ["Hello", 60, 200 + down]], [[60, 66, 108, 86 + down], [114, 66, 170, 86]]); };
  const after = await withLine(await page(["Log in"]), "Log in", "or not");
  const step = paragraphsOn(after, 0).find((p) => p.text === "Hello").starts[0][1] - 200;
  assert.ok(step > SIZE, `it went down ${step}`);
  assertSame(after, await page(["Log in", "or not"], step));
});

test("the head of a box in a diagram grows with its name, and the label and the arrow beside it stay", async () => {
  const scheme = (first, down = 0) => pageOf([...first, ["Target", 250, 81], ["+ charge()", 106, 112 + down], ["Figure 1. What charges what, and how it is done", 60, 170 + down], ["The end of it", 60, 200 + down]],
    [[20, 60, 60, 130], [100, 60, 240, 130 + down], [100, 60, 240, 82 + down], [60, 104, 100, 105]],
    (page) => page.drawSvgPath("M 90 98 L 100.5 104.5 L 90 111", { x: 0, y: HEIGHT, borderWidth: 1, borderColor: rgb(0.4, 0.4, 0.4) }));
  const name = (text, y) => [text, 170 - helvetica.widthOfTextAtSize(text, SIZE) / 2, y];
  const after = await withLine(await scheme([name("Charger", 76)]), "Charger", "or more");
  const down = paragraphsOn(after, 0).find((p) => p.text === "+ charge()").starts[0][1] - 112;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await scheme([name("Charger", 76), name("or more", 76 + down)], down));
});

test("on a full page a button and the shorter column of a slide grow into the gap under them, and what's under that stays", async () => {
  const terms = Array.from({ length: 9 }, (_, i) => [`${i + 1} All of these are for sale, and a few more`, 60, HEIGHT - 120 + i * LEADING]); // down to the page's edge
  // (as browsers write a button that's round at both ends: with a bit of straight side)
  const pill = (x0, y0, x1, y1) => { const r = (y1 - y0) / 2 - 0.1; return `M ${x0} ${y0 + r} C ${x0} ${y0} ${x0} ${y0} ${x0 + r} ${y0} L ${x1 - r} ${y0} C ${x1} ${y0} ${x1} ${y0} ${x1} ${y0 + r} L ${x1} ${y1 - r} C ${x1} ${y1} ${x1} ${y1} ${x1 - r} ${y1} L ${x0 + r} ${y1} C ${x0} ${y1} ${x0} ${y1} ${x0} ${y1 - r} Z`; };
  const site = (lines, step = 0) => pageOf([...lines.map((t, i) => [t, 82 - helvetica.widthOfTextAtSize(t, SIZE) / 2, 80 + i * step]), ["Sign up", 120, 80], ...terms], [], (page) => {
    for (const box of [[56, 64, 108, 88 + (lines.length - 1) * step], [112, 64, 170, 88]]) page.drawSvgPath(pill(...box), { x: 0, y: HEIGHT, color: rgb(0.9, 0.9, 1) });
  });
  const after = await withLine(await site(["Log in"]), "Log in", "Log in");
  const step = Math.max(...paragraphsOn(after, 0).find((p) => p.text.startsWith("Log in")).starts.map(([, y]) => y)) - 80;
  assert.ok(step > SIZE, `it went down ${step}`);
  assertSame(after, await site(["Log in", "Log in"], step));

  const slide = (first, down = 0) => pageOf([...first, ["Pens", 66, 110 + down], ["Many", 266, 80], ["Cups", 266, 110], ["Mugs", 266, 140], ...terms], [[60, 66, 220, 120 + down], [260, 66, 420, 150]],
    async (page, doc) => page.drawImage(await doc.embedPng(DOT), { x: 216, y: HEIGHT - 112, width: 10, height: 42 })); // (the shadow at a box's side)
  const longer = await withLine(await slide([["Few", 66, 80]]), "Few", "or more");
  const down = paragraphsOn(longer, 0).find((p) => p.text === "Pens").starts[0][1] - 110;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(longer, await slide([["Few", 66, 80], ["or more", 66, 80 + down]], down));
});

test("it comes up again as far as what's beside lets it", async () => {
  for (const [billTo, up] of [[130, LEADING], [140, 10], [160, 0]]) {
    const before = await receipt(["Fernwood", "and sons"], { billTo });
    const para = paragraphsOn(before, 0).find((p) => p.text.startsWith("Fernwood"));
    const { bytes } = await replaceParagraph(before, para, "Fernwood");
    assertSame(bytes, await receipt(["Fernwood"], { billTo, down: -LEADING, form: 220 - up }));
  }
});

test("it goes over to the next page whole when the page is full", async () => {
  const before = await receipt(["Fernwood"], { form: 640, size: 100 });
  const para = paragraphsOn(before, 0).find((p) => p.text === "Fernwood");
  const { bytes, newPage } = await replaceParagraph(before, para, `Fernwood${"\nand sons".repeat(20)}`, { allowOverflow: false });
  assert.equal(newPage, 1);
  const [first, second] = [shownOn(bytes, 0), shownOn(bytes, 1)].map((items) => items.filter(([what]) => what === "drawing"));
  assert.deepEqual([first.length, second.length], [0, 3]);
  assert.equal(paragraphsOn(bytes, 0).find((p) => p.text === "Bill to").starts[0][1], 140);
});

test("a title in a bar across the page makes room above both columns under it", async () => {
  const lists = [["Peas", "Beans"], ["Tulips", "Crocuses", "Daffodils"]];
  const page = (title, down) => pageOf([...title.map((t, i) => [t, 70, 50 + i * down]), ...lists.flatMap((list, c) => list.map((t, i) => [t, 70 + c * 260, 120 + down + i * (30 - c * 7)]))],
    [[40, 30, 560, 60 + down], ...lists.map((list, c) => [60 + c * 260, 100 + down, 280 + c * 260, 105 + down + list.length * 30])]);
  const after = await withLine(await page(["Seeds and bulbs"], 0), "Seeds and bulbs", "for the garden");
  const down = paragraphsOn(after, 0).find((p) => p.text === "Peas").starts[0][1] - 120;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await page(["Seeds and bulbs", "for the garden"], down));
});

test("text beside a paragraph stays whole, and what's under both columns goes down", async () => {
  const wide = "What is under both columns starts at the left and reaches far into the right one, as this does.";
  const page = (down, first) => pageOf([...first, ...RIGHT.map((t, i) => [t, 320, 80 + i * LEADING]), ["Peas", 60, 110 + down], [wide, 60, 180 + down], ["Beans", 320, 210 + down]]);
  const after = await withLine(await page(0, [["Seeds", 60, 80]]), "Seeds", "for the garden");
  const down = paragraphsOn(after, 0).find((p) => p.text === "Peas").starts[0][1] - 110;
  assert.ok(down > SIZE, `it went down ${down}`);
  assertSame(after, await page(down, [["Seeds", 60, 80], ["for the garden", 60, 80 + down]]));
});

test("the rows after a date go down whole, and the text beside that date stays", async () => {
  const rows = [["May", RIGHT], ["September", LEFT], ["July", RIGHT]];
  const list = (down, first) => pageOf(rows.flatMap(([month, lines], r) => [...(r ? [[month, 60, 80 + r * 60 + down]] : first), ...lines.map((t, i) => [t, 200, 80 + r * 60 + i * LEADING + (r ? down : 0)])]));
  const more = ["or June,", "if it's dry", "by then"]; // one line more than beside it
  const after = await withLine(await list(0, [["May", 60, 80]]), "May", more.join("\n"));
  const [, second] = paragraphsOn(after, 0).filter((p) => p.starts[0][0] === 60).map((p) => p.starts[0][1]);
  const step = second - 80;
  assertSame(after, await list(Math.max(0, 3 * step - 2 * LEADING), [["May", 60, 80], ...more.map((t, i) => [t, 60, 80 + (i + 1) * step])]));
  assertSame(await withLine(await list(0, [["May", 60, 80]]), "May", "or June"), await list(0, [["May", 60, 80], ["or June", 60, 80 + step]]));
});

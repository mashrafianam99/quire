// Moving what a page draws by rewriting its drawing instructions. Pages here are 300 x 400 pt; places are given in
// PDF user space (y up), areas in page space (y down), as the editor uses them.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as mupdf from "mupdf";
import { cutPage, shiftPage } from "../src/textedit-shift.js";
import { findParagraph, replaceParagraph } from "../src/textedit-pdf.js";
import { redactPdf } from "../src/redact-pdf.js";

const [W, H] = [300, 400];
/** Everything from user y 325 down to user y 40 moves down by 20, over the page's whole width. */
const DOWN = { areas: [{ rect: [0, 75, W, 360], by: 20 }] };

/** A page drawn by `contents`; `add(pdf, resources)` can put more in its resources. */
function pdfOf(contents, { rotate = 0, add } = {}) {
  const pdf = new mupdf.PDFDocument();
  const resources = pdf.addObject({ Font: { F: pdf.addSimpleFont(new mupdf.Font("Helvetica"), "Latin") }, XObject: {}, ExtGState: {}, Pattern: {} });
  add?.(pdf, resources);
  pdf.insertPage(-1, pdf.addPage([0, 0, W, H], rotate, resources, contents));
  return pdf.saveToBuffer("").asUint8Array().slice();
}

const round = (v) => Math.round(v * 10) / 10 || 0;

/**
 * What the page draws, in order: {texts: {word: [x, y]}, paths: [[point, ...], ...] (one per subpath, null for a curve),
 * images: [[x0, x1, y0, y1]]}, in user space (page space with `inPage`).
 */
function drawn(bytes, { inPage = false } = {}) {
  const page = mupdf.Document.openDocument(bytes, "application/pdf").loadPage(0);
  const at = ([a, b, c, d, e, f], x, y) => [round(a * x + c * y + e), inPage ? round(b * x + d * y + f) : round(H - (b * x + d * y + f))];
  const out = { texts: {}, paths: [], images: [] };
  const addPath = (path, ctm) => {
    path.walk({
      moveTo(x, y) { out.paths.push([at(ctm, x, y)]); },
      lineTo(x, y) { out.paths.at(-1).push(at(ctm, x, y)); },
      curveTo(x1, y1, x2, y2, x, y) { out.paths.at(-1).push(null, at(ctm, x1, y1), at(ctm, x2, y2), at(ctm, x, y)); },
      closePath() {},
    });
  };
  const device = new mupdf.Device({
    fillPath: (path, evenOdd, ctm) => addPath(path, ctm),
    strokePath: (path, stroke, ctm) => addPath(path, ctm),
    clipPath: (path, evenOdd, ctm) => addPath(path, ctm),
    fillImage(image, ctm) {
      const corners = [at(ctm, 0, 0), at(ctm, 1, 1)];
      out.images.push([0, 1].flatMap((i) => [Math.min, Math.max].map((f) => f(corners[0][i], corners[1][i]))));
    },
  });
  page.run(device, mupdf.Matrix.identity);
  device.close();
  let word;
  page.toStructuredText("preserve-whitespace").walk({
    beginLine() { word = null; },
    onChar(c, [x, y]) {
      if (c === " ") { word = null; return; }
      if (word) { out.texts[word.name + c] = out.texts[word.name]; delete out.texts[word.name]; word.name += c; }
      else { word = { name: c }; out.texts[c] = [round(x), round(inPage ? y : H - y)]; }
    },
  });
  return out;
}

/** [x0, x1, y0, y1] of a subpath. */
const box = (path) => {
  const points = path.filter(Boolean);
  return [0, 1].flatMap((i) => [Math.min, Math.max].map((f) => f(...points.map((p) => p[i]))));
};


test("text and drawings below the cut move, what's above it or under the floor stays", () => {
  const bytes = pdfOf(`BT /F 12 Tf 1 0 0 1 20 350 Tm (above) Tj 0 -50 Td (below) Tj /F 10 Tf ( more) Tj 14 TL (quoted) ' T* [(spa) -20 (ced)] TJ ET
BT /F 8 Tf 20 20 Td (footer) Tj ET 20 280 100 10 re f 20 200 m 120 200 l S 20 30 m 120 30 l S`);
  const now = drawn(shiftPage(bytes, 0, DOWN));
  const yOf = Object.fromEntries(Object.entries(now.texts).map(([word, [, y]]) => [word, y]));
  assert.deepEqual(yOf, { above: 350, below: 280, more: 280, quoted: 266, spaced: 252, footer: 20 });
  assert.deepEqual(now.paths.map(box), [[20, 120, 260, 270], [20, 120, 180, 180], [20, 120, 30, 30]]);
});

test("instructions written without spaces between them are read and changed as well", () => {
  const bytes = pdfOf("BT/F 12 Tf 20 350 Td(above)Tj 0 -50 Td(below)Tj 0 -20 Td[(la)-20(st)]TJ ET q 50 0 0 40 20 200 cm/Im Do/Im Do Q", { add: addImage });
  const { texts, images } = drawn(shiftPage(bytes, 0, DOWN));
  assert.deepEqual([texts, images], [{ above: [20, 350], below: [20, 280], last: [20, 260] }, [[20, 70, 180, 220], [20, 70, 180, 220]]]);
});

test("what reaches across the cut is stretched, or shortened when things move up", () => {
  const bytes = pdfOf("20 100 200 250 re S 30 350 m 30 110 l S 40 350 m 40 110 l 60 110 l 60 350 l h f q 10 90 250 300 re W n 20 100 5 5 re f Q");
  const boxes = (by) => drawn(shiftPage(bytes, 0, { areas: [{ rect: [0, 75, W, 360], by }] })).paths.map(box);
  assert.deepEqual(boxes(20), [[20, 220, 80, 350], [30, 30, 90, 350], [40, 60, 90, 350], [10, 260, 70, 390], [20, 25, 80, 85]]);
  assert.deepEqual(boxes(-20), [[20, 220, 120, 350], [30, 30, 130, 350], [40, 60, 130, 350], [10, 260, 110, 390], [20, 25, 120, 125]]);
});

test("a rounded box keeps the shape of its corners, even when the cut goes through them", () => {
  // corners of radius 10; the bottom ones reach from user y 330 to 320, and the cut is at 325
  const bytes = pdfOf("30 390 m 100 390 l 105 390 110 385 110 380 c 110 330 l 110 325 105 320 100 320 c 30 320 l 25 320 20 325 20 330 c 20 380 l 20 385 25 390 30 390 c h f");
  const [path] = drawn(shiftPage(bytes, 0, DOWN)).paths;
  assert.deepEqual(path.filter(Boolean).map(([x, y]) => `${x},${y}`).slice(4, 12),
    ["110,380", "110,310", "110,305", "105,300", "100,300", "30,300", "25,300", "20,305"]);
});

test("a bar with a side that's a hair off upright gets longer, as browsers cut the side of a box off", () => {
  const now = drawn(shiftPage(pdfOf("30 120 m 35.6 121.4 l 33 380 l 30 380 l h f"), 0, DOWN));
  assert.deepEqual(now.paths[0].filter(Boolean), [[30, 100], [35.6, 101.4], [33, 380], [30, 380]]);
});

test("a circle across the cut stays round: it goes with the side most of it is on", () => {
  const circle = (y) => `50 ${y + 10} m 55.5 ${y + 10} 60 ${y + 5.5} 60 ${y} c 60 ${y - 5.5} 55.5 ${y - 10} 50 ${y - 10} c 44.5 ${y - 10} 40 ${y - 5.5} 40 ${y} c 40 ${y + 5.5} 44.5 ${y + 10} 50 ${y + 10} c h f `;
  const now = drawn(shiftPage(pdfOf(circle(330) + circle(320)), 0, DOWN));
  assert.deepEqual(now.paths.map(box), [[40, 60, 320, 340], [40, 60, 290, 310]]);
});

test("a circle across the cut that the page's side cuts off is artwork, and stays", () => {
  const circle = (x) => `${x} 350 m ${x + 33} 350 ${x + 60} 323 ${x + 60} 290 c ${x + 60} 257 ${x + 33} 230 ${x} 230 c ${x - 33} 230 ${x - 60} 257 ${x - 60} 290 c ${x - 60} 323 ${x - 33} 350 ${x} 350 c h f `;
  const now = drawn(shiftPage(pdfOf(circle(10) + circle(290) + circle(150)), 0, DOWN));
  assert.deepEqual(now.paths.map(box), [[-50, 70, 230, 350], [230, 350, 230, 350], [90, 210, 210, 330]]);
});

test("a box and its own clip, a hair larger, get longer together, also where that's just how low text may go", () => {
  const area = { rect: [0, 75, W, 380], by: 20, reach: 360 };
  const now = drawn(shiftPage(pdfOf("q 29.4 39.6 101.2 300.8 re W n 30 40.2 100 299.8 re f Q"), 0, { areas: [area] }));
  assert.deepEqual(now.paths.map(box), [[29.4, 130.6, 19.6, 340.4], [30, 130, 20.2, 340]]);
});

test("a line that connects something above the cut with something below stays connected", () => {
  const now = drawn(shiftPage(pdfOf("50 350 m 120 200 l S"), 0, DOWN));
  assert.deepEqual(now.paths, [[[50, 350], [120, 180]]]);
});

test("a line that's filled as well as drawn, as browsers write it, stays connected too", () => {
  const now = drawn(shiftPage(pdfOf("50 350 m 120 200 l f 50 350 m 120 200 l S"), 0, DOWN));
  assert.deepEqual(now.paths, [[[50, 350], [120, 180]], [[50, 350], [120, 180]]]);
});

test("what ends a hair past the cut is above it", () => {
  const bytes = pdfOf("50 324.97 100 40 re f 20 200 10 10 re f");
  assert.deepEqual(drawn(shiftPage(bytes, 0, DOWN)).paths.map(box), [[50, 150, 325, 365], [20, 30, 180, 190]]);
  assert.deepEqual(drawn(cutPage(bytes, 0, DOWN.areas[0].rect, true)).paths.map(box), [[20, 30, 200, 210]]);
});

/** A one-pixel picture as the XObject /Im. */
function addImage(pdf, resources) {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1, 1], false);
  pixmap.clear(100);
  resources.get("XObject").put("Im", pdf.addImage(new mupdf.Image(pixmap)));
}
const addForm = (pdf, resources, name, contents, bbox) => resources.get("XObject").put(name, pdf.addStream(contents,
  { Type: "XObject", Subtype: "Form", BBox: bbox, Resources: { Font: resources.get("Font"), XObject: resources.get("XObject") } }));

test("pictures move whole, and stay when they start above the cut, like a page's background", () => {
  const at = (x, y, w = 50, h = 40) => `q ${w} 0 0 ${h} ${x} ${y} cm /Im Do Q `;
  const bytes = pdfOf(at(0, 0, W, H) + at(20, 200) + at(100, 350) + at(200, 290) + at(100, 0), { add: addImage });
  assert.deepEqual(drawn(shiftPage(bytes, 0, DOWN)).images,
    [[0, 300, 0, 400], [20, 70, 180, 220], [100, 150, 350, 390], [200, 250, 290, 330], [100, 150, 0, 40]]);
});

test("the page's own background, frame and artwork at its bottom stay", () => {
  // no footer: the area reaches the page's bottom, and text goes down to user y 60 at most
  const area = { rect: [0, 75, W, H], by: 20, reach: 340 };
  const frame = "15 15 270 1 re f 15 385 270 1 re f 15 15 1 370 re f 284 15 1 370 re f"; // drawn as four bars
  const bytes = pdfOf(`BT /F 12 Tf 30 200 Td (some words that are as wide as the text) Tj ET 0 0 300 400 re f 0 0 300 30 re f 15 15 270 370 re S ${frame}
    30 70 100 300 re S 30 70 100 1 re f`);
  const before = drawn(bytes).paths.map(box);
  for (const by of [20, -20]) {
    const now = drawn(shiftPage(bytes, 0, { areas: [{ ...area, by }] })).paths.map(box);
    assert.deepEqual(now.slice(0, 7), before.slice(0, 7));
    assert.deepEqual(now.slice(7), [[30, 130, 70 - by, 370], [30, 130, 70 - by, 71 - by]], "a box around text goes on growing and shrinking");
  }
});

test("a box that goes on past the page's end: its top goes with what's in it, and it keeps its head", () => {
  // a table's clip, side and rounded frame, from user y 300 to below the page, with a dark head in it; under it all, a footer's band
  const area = { rect: [0, 75, W, 380], by: -20, reach: 360 };
  const bytes = pdfOf(`q 20 -30 200 330 re W n 0 0 1 rg 20 280 200 20 re f BT /F 12 Tf 1 g 30 285 Td (Head) Tj ET Q 20 -30 1 330 re f
    30 300 m 25 300 20 295 20 290 c 20 -30 l 220 -30 l 220 290 l 220 295 215 300 210 300 c h S 0 0 300 45 re f BT /F 8 Tf 40 10 Td (footer) Tj ET`);
  for (const by of [-20, 20]) {
    const { texts, paths } = drawn(shiftPage(bytes, 0, { areas: [{ ...area, by }] }));
    assert.deepEqual(texts, { Head: [30, 285 - by], footer: [40, 10] });
    assert.deepEqual(paths.map(box), [[20, 220, -30, 300 - by], [20, 220, 280 - by, 300 - by], [20, 21, -30, 300 - by], [20, 220, -30, 300 - by], [0, 300, 0, 45]]);
    assert.deepEqual(paths[3].slice(0, 3), [[30, 300 - by], null, [25, 300 - by]], "its corners stay round");
  }
});

test("a clip around the page's content makes room for what moves down, and what it hid stays hidden", () => {
  // the clip ends at user y 60; a grey band goes on below it, unseen
  const bytes = pdfOf(`q 20 60 260 320 re W n BT /F 12 Tf 30 70 Td (last) Tj 150 0 Td (right) Tj ET 0.5 g 20 20 260 39.9 re f Q`);
  const pixels = (b) => {
    const pix = mupdf.Document.openDocument(b, "application/pdf").loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
    return (y) => pix.getPixels()[(H - y) * pix.getStride() + 150 * 3];
  };
  for (const [right, texts] of [[W, { last: [30, 50], right: [180, 50] }], [140, { last: [30, 50], right: [180, 70] }]]) {
    const out = shiftPage(bytes, 0, { areas: [{ rect: [0, 75, right, 380], by: 20, reach: 370 }] });
    assert.ok(out, `an area ${right} wide`);
    assert.deepEqual(drawn(out).texts, texts);
    for (const y of [55, 45, 38, 25]) assert.equal(pixels(out)(y), 255, `nothing shows at ${y}`);
  }
  const up = shiftPage(bytes, 0, { areas: [{ rect: [0, 75, W, 380], by: -20, reach: 370 }] });
  assert.deepEqual([drawn(up).texts.last, pixels(up)(70)], [[30, 90], 255]);
});

test("a clip a bit larger than the one shape in it goes along with that, also when it ends just under the floor", () => {
  const now = drawn(shiftPage(pdfOf("q 19 39.2 82 161.6 re W n 20 41 80 159 re f Q"), 0, DOWN));
  assert.deepEqual(now.paths.map(box), [[19, 101, 19.2, 180.8], [20, 100, 21, 180]]);
});

test("gives up rather than leave a word or a picture behind the edge of a clip that stays", () => {
  // as in a table's cell, where what's drawn around the text isn't the area's to change (it reaches lower than `reach`)
  const area = { rect: [0, 75, W, 360], by: 30, reach: 0 };
  const inClip = (what) => pdfOf(`q 20 190 260 130 re W n ${what} Q 20 100 50 20 re f`, { add: addImage });
  assert.equal(shiftPage(inClip("BT /F 12 Tf 30 200 Td (low) Tj ET"), 0, { areas: [area] }), null);
  assert.equal(shiftPage(inClip("q 50 0 0 40 30 200 cm /Im Do Q"), 0, { areas: [area] }), null);
  assert.ok(shiftPage(inClip("BT /F 12 Tf 30 240 Td (low) Tj ET q 50 0 0 40 30 230 cm /Im Do Q"), 0, { areas: [area] }), "there's room for them");
  assert.ok(shiftPage(inClip("BT /F 12 Tf 30 150 Td (hidden) Tj ET"), 0, { areas: [area] }), "what didn't show needn't");
});

test("what's drawn just under the paragraph goes down with what follows, and what's behind its words doesn't grow", () => {
  // the paragraph is two lines, user y 327 to 360; the cut (325) is mid-gap below it
  const para = [20, 40, 200, 73];
  const bytes = pdfOf("20 325.5 180 1 re f 40 323 30 14 re f 17 340 100 16 re f 15 320 190 45 re f");
  const boxes = (by) => drawn(shiftPage(bytes, 0, { areas: [{ rect: [0, 75, W, 360], by, para }] })).paths.map(box);
  // a rule under it, a word's shade on the last line and on the first, a box around it all
  assert.deepEqual(boxes(15), [[20, 200, 310.5, 311.5], [40, 70, 323, 337], [17, 117, 340, 356], [15, 205, 305, 365]]);
  assert.deepEqual(boxes(-15), [[20, 200, 340.5, 341.5], [17, 117, 340, 356], [15, 205, 335, 365]], "the shade goes with its line");
});

test("something small beside the last line that's gone isn't squashed", () => {
  const now = (by) => drawn(shiftPage(pdfOf("5 324 10 10 re S 5 317 10 10 re S"), 0, { areas: [{ rect: [0, 75, W, 360], by }] })).paths.map(box);
  assert.deepEqual(now(-15), [[5, 15, 324, 334], [5, 15, 332, 342]]);
});

test("a form across the cut is changed inside, only where it's drawn there, however deep it's nested", () => {
  const bytes = pdfOf("q /Outer Do Q q 1 0 0 1 150 0 cm /Inner Do Q", { add(pdf, resources) {
    addForm(pdf, resources, "Inner", "BT /F 12 Tf 20 350 Td (up) Tj 0 -100 Td (down) Tj ET 20 200 50 150 re S", [0, 0, 120, 400]);
    addForm(pdf, resources, "Outer", "q 1 0 0 1 5 0 cm /Inner Do Q", [0, 0, 130, 400]);
  } });
  // only the left one is in the area
  const now = drawn(shiftPage(bytes, 0, { areas: [{ rect: [0, 75, 140, 360], by: 20 }] }));
  assert.deepEqual(now.texts, { up: [170, 350], down: [170, 250] }); // (the last of each drawn: the right one)
  assert.deepEqual(now.paths.map(box).filter(([a, b]) => b - a === 50), [[25, 75, 180, 350], [170, 220, 200, 350]]);
});

test("something much wider than the clip it's drawn in counts for what shows of it", () => {
  // (as the shade under the title of a block on slides; its middle is far outside the page)
  const add = (pdf, resources) => addForm(pdf, resources, "Wide", "0 0 5000 10 re f", [0, 0, 5000, 10]);
  for (const what of ["q 1 0 0 1 20 195 cm /Wide Do Q", "20 195 5000 10 re f"]) {
    const out = shiftPage(pdfOf(`q 20 190 100 20 re W n ${what} Q`, { add }), 0, { areas: [{ rect: [0, 75, 140, 360], by: 20 }] });
    assert.ok(out, what);
    assert.deepEqual(drawn(out).paths.map(box).at(-1), [20, 5020, 175, 185], what);
  }
});

test("a form that's wholly below moves as it is", () => {
  const bytes = pdfOf("/Low Do", { add: (pdf, resources) => addForm(pdf, resources, "Low", "BT /F 12 Tf 20 150 Td (low) Tj ET", [0, 100, 200, 200]) });
  assert.deepEqual(drawn(shiftPage(bytes, 0, DOWN)).texts, { low: [20, 130] });
});

test("a column beside the area stays, and so does a page-wide background", () => {
  const bytes = pdfOf("0 0 300 400 re f BT /F 12 Tf 20 200 Td (left) Tj 180 0 Td (right) Tj ET 160 100 100 50 re f 20 100 100 50 re f");
  const now = drawn(shiftPage(bytes, 0, { areas: [{ rect: [0, 75, 140, 360], by: 20 }] }));
  assert.deepEqual(now.texts, { left: [20, 180], right: [200, 200] });
  assert.deepEqual(now.paths.map(box), [[0, 300, 0, 400], [160, 260, 100, 150], [20, 120, 80, 130]]);
});

test("the bottom edge of the next card stays, also when it's cut off slanted and starts a bit inside the area", () => {
  const edge = "q 200 250 90 80 re 202 252 86 76 re W* n 290 250 m 288 252 l 202 252 l 200 250 l h W n 200 250 90 80 re f Q";
  const contents = `BT /F 12 Tf 20 300 Td (below) Tj ET ${edge} BT /F 12 Tf 210 300 Td (beside) Tj ET`;
  const [before, after] = [pdfOf(contents), shiftPage(pdfOf(contents), 0, { areas: [{ rect: [0, 75, 205, 360], by: 20 }] })];
  assert.ok(after, "it can be done in place");
  assert.deepEqual(drawn(after).paths, drawn(before).paths);
  assert.deepEqual(drawn(after).texts, { below: [20, 280], beside: [210, 300] });
});

test("raised letters go with their line, and text running up the page moves only when most of it is below", () => {
  // the raised "2" sits above the cut (user y 325), its line below it; most of "watermark" is above the cut, all of "side" below
  const bytes = pdfOf(`BT /F 12 Tf 20 320 Td (x) Tj /F 7 Tf 6 4.5 Td (2) Tj ET
BT /F 12 Tf 0 1 -1 0 200 310 Tm (watermark) Tj ET BT /F 12 Tf 0 1 -1 0 250 200 Tm (side) Tj ET`);
  const letters = [];
  mupdf.Document.openDocument(shiftPage(bytes, 0, DOWN), "application/pdf").loadPage(0).toStructuredText()
    .walk({ onChar(c, [x, y]) { letters.push(`${c} ${round(x)},${round(H - y)}`); } });
  for (const place of ["x 20,300", "2 26,304.5", "w 200,310", "s 250,180"]) assert.ok(letters.includes(place), `${place} in ${letters.join("; ")}`);
});

test("on a turned page things move down as the page is seen", () => {
  // shown turned a quarter: page space is 400 wide and 300 high, and its y runs along user x
  const bytes = pdfOf("BT /F 12 Tf 0 1 -1 0 50 20 Tm (first) Tj 0 -100 Td (second) Tj ET 40 20 200 100 re S", { rotate: 90 });
  const before = drawn(bytes, { inPage: true });
  const now = drawn(shiftPage(bytes, 0, { areas: [{ rect: [0, 100, 400, 300], by: 20 }] }), { inPage: true });
  assert.deepEqual(now.texts, { first: before.texts.first, second: [before.texts.second[0], before.texts.second[1] + 20] });
  assert.deepEqual(box(now.paths[0]), box(before.paths[0]).map((v, i) => (i === 3 ? v + 20 : v)));
});

test("an inline picture and a shading move with what's around them", () => {
  const add = (pdf, resources) => resources.put("Shading", pdf.addObject({ Sh: { ShadingType: 2, ColorSpace: "DeviceRGB",
    Coords: [0, 100, 0, 200], Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 } } }));
  const bytes = pdfOf("q 20 0 0 20 20 200 cm BI /W 1 /H 1 /BPC 8 /CS /G ID x EI Q q 100 100 50 100 re W n /Sh sh Q", { add });
  const out = shiftPage(bytes, 0, DOWN);
  assert.deepEqual(drawn(out).images, [[20, 40, 180, 200]]);
  const pixels = (b, y) => {
    const pix = mupdf.Document.openDocument(b, "application/pdf").loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
    return [...pix.getPixels().subarray((H - y) * pix.getStride() + 120 * 3).slice(0, 3)];
  };
  assert.deepEqual(pixels(out, 130), pixels(bytes, 150)); // the same colour, 20 pt lower
  assert.deepEqual(pixels(out, 195), [255, 255, 255]);
});

/** The colour page `page` shows at a place in user space: shownAt(bytes)(x, y) is "r,g,b". */
function shownAt(bytes, page = 0) {
  const pix = mupdf.Document.openDocument(bytes, "application/pdf").loadPage(page).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
  return (x, y) => pix.getPixels().slice(Math.floor(H - y) * pix.getStride() + x * 3).slice(0, 3).join();
}
/** The kinds of the XObjects a page uses. */
const drawnForms = (bytes) => { const kinds = []; mupdf.Document.openDocument(bytes, "application/pdf").asPDF().findPage(0).getInheritable("Resources").get("XObject").forEach((o) => kinds.push(o.get("Subtype").asName())); return kinds.join(); };
const [RED, WHITE] = ["255,0,0", "255,255,255"];
/** The soft mask /Mask, through which only the middle of a box of 100 x 40 at the origin shows (30 to 70, 10 to 30), and /None. */
function addMask(pdf, resources) {
  const group = pdf.addStream("1 g 30 10 40 20 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 40], Group: { S: "Transparency", CS: "DeviceGray" } });
  resources.get("ExtGState").put("Mask", { SMask: { S: "Luminosity", G: group } });
  resources.get("ExtGState").put("None", { SMask: "None" });
}

test("a soft mask goes along with what's drawn through it", () => {
  const square = "1 0 0 rg 0 0 100 40 re f";
  const picture = "q 100 0 0 40 0 0 cm /Im Do Q";
  const add = (pdf, resources) => { addImage(pdf, resources); addMask(pdf, resources); addForm(pdf, resources, "Fm", square, [0, 0, 100, 40]); };
  for (const [what, seen] of [[square, RED], [picture, "100,100,100"], ["/Fm Do", RED]]) {
    const bytes = pdfOf(`q 1 0 0 1 50 200 cm /Mask gs ${what} Q 20 100 30 30 re f`, { add });
    const out = shiftPage(bytes, 0, DOWN);
    assert.ok(out, `${what}: it's moved in place`);
    const [was, is] = [shownAt(bytes), shownAt(out)];
    assert.deepEqual([was(100, 228), was(100, 212), was(100, 192)], [seen, seen, WHITE], what);
    assert.deepEqual([is(100, 208), is(100, 192), is(100, 212), is(70, 200)], [seen, seen, WHITE, WHITE], what);
    assert.deepEqual(drawn(out).paths.map(box).at(-1), [20, 50, 80, 110], "what's drawn after it is where it should be");
  }
});

test("the soft mask of a box that gets longer is stretched with it", () => {
  // the box is from user y 340 to 300, and 20 longer afterwards; of its height, the middle half shows
  const bytes = pdfOf("q 1 0 0 1 50 300 cm /Mask gs 1 0 0 rg 0 0 100 40 re f Q 20 100 30 30 re f", { add: addMask });
  const out = shiftPage(bytes, 0, DOWN);
  assert.ok(out);
  const is = shownAt(out);
  assert.deepEqual([is(100, 330), is(100, 323), is(100, 297), is(100, 290)], [WHITE, RED, RED, WHITE]);
  assert.deepEqual(drawn(out).paths.map(box).at(-1), [20, 50, 80, 110]);
});

test("gives up when one soft mask is over things that go different ways", () => {
  const masked = (...ys) => pdfOf(`q /Mask gs ${ys.map((y) => `20 ${y} 100 20 re f`).join(" ")} Q`, { add: addMask });
  assert.equal(shiftPage(masked(350, 200), 0, DOWN), null);
  assert.equal(shiftPage(masked(200, 350), 0, DOWN), null);
  assert.ok(shiftPage(masked(200, 150), 0, DOWN));
  assert.ok(shiftPage(masked(350, 370), 0, DOWN));
  assert.ok(shiftPage(pdfOf("q /Mask gs 20 350 100 20 re f /None gs 20 200 100 20 re f Q", { add: addMask }), 0, DOWN), "one that's switched off doesn't count");
});

test("a pattern goes along with what's painted with it", () => {
  const add = (pdf, resources) => {
    resources.get("Pattern").put("Dots", pdf.addStream("1 0 0 rg 0 0 6 6 re f", { Type: "Pattern", PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 13, 13], XStep: 13, YStep: 13, Resources: {} }));
    resources.get("Pattern").put("Fade", pdf.addObject({ Type: "Pattern", PatternType: 2, Matrix: [1, 0, 0, 1, 0, 100], Shading: { ShadingType: 2, ColorSpace: "DeviceRGB",
      Coords: [0, 100, 0, 140], Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 } } }));
    addForm(pdf, resources, "Fm", "/Pattern cs /Fade scn 20 200 100 40 re f", [0, 0, 300, 400]);
    resources.get("XObject").get("Fm").get("Resources").put("Pattern", resources.get("Pattern"));
  };
  const places = [[25, 203], [31, 214], [60, 222], [83, 236], [110, 229]];
  for (const what of ["/Pattern cs /Dots scn 20 200 100 40 re f", "/Pattern cs /Fade scn 20 200 100 40 re f", "/Pattern CS /Fade SCN 30 w 20 220 m 120 220 l S", "q 1 0 0 1 0 0 cm /Fm Do Q"]) {
    const bytes = pdfOf(`${what} 0 g 0 G 1 w 20 100 100 20 re f 20 300 100 20 re f /Pattern cs /Fade scn 20 335 100 20 re f`, { add });
    const out = shiftPage(bytes, 0, DOWN);
    assert.ok(out, `${what}: it's moved in place`);
    const [was, is] = [shownAt(bytes), shownAt(out)];
    assert.deepEqual(places.map(([x, y]) => is(x, y - 20)), places.map(([x, y]) => was(x, y)), what);
    assert.equal(is(60, 345), was(60, 345), "what else is painted with it stays as it was");
  }
  const both = pdfOf("/Pattern cs /Fade scn 20 350 100 20 re f 20 200 100 20 re f", { add });
  assert.equal(shiftPage(both, 0, DOWN), null, "painted with it once, two things can't go different ways");
});

test("other pages that share the page's resources or instructions stay as they were", () => {
  const pdf = new mupdf.PDFDocument();
  const resources = pdf.addObject({ Font: { F: pdf.addSimpleFont(new mupdf.Font("Helvetica"), "Latin") }, XObject: {} });
  addForm(pdf, resources, "Fm", "BT /F 12 Tf 20 350 Td (up) Tj 0 -100 Td (down) Tj ET", [0, 0, 300, 400]);
  const first = pdf.addPage([0, 0, W, H], 0, resources, "/Fm Do");
  const second = pdf.addPage([0, 0, W, H], 0, resources, "");
  second.put("Contents", first.get("Contents"));
  for (const page of [first, second]) pdf.insertPage(-1, page);
  const out = shiftPage(pdf.saveToBuffer("").asUint8Array().slice(), 0, DOWN);
  const yOfDown = (i) => {
    const found = [];
    mupdf.Document.openDocument(out, "application/pdf").loadPage(i).toStructuredText().walk({ onChar(c, [, y]) { if (c === "d") found.push(round(H - y)); } });
    return found;
  };
  assert.deepEqual([yOfDown(0), yOfDown(1)], [[230], [250]]);
});

// ---------- the editor uses it ----------

test("editing the same place again and again doesn't blow up the file", async () => {
  const lines = ["The paragraph that is edited", "over and over again.", "", "What comes after it", "has two more lines."];
  let bytes = pdfOf(`20 200 200 180 re S BT /F 12 Tf 14 TL 20 350 Td ${lines.map((l) => `(${l}) Tj T*`).join(" ")} ET 20 270 150 5 re f`);
  const sizes = [];
  for (let i = 0; i < 8; i++) {
    const para = findParagraph(bytes, 0, [40, 353]);
    const text = i % 2 ? "The paragraph that is edited over and over again." : `${para.text} And now it is so long that it needs more lines than it had.`;
    const out = await replaceParagraph(bytes, para, text);
    assert.ok(out.pushed > 0 || out.pulled > 0, `edit ${i} moves what's below`);
    bytes = out.bytes;
    sizes.push(bytes.length);
  }
  assert.ok(sizes[7] - sizes[0] < 7 * 200, `it grows by next to nothing: ${sizes.join(", ")} bytes`);
  const { texts, paths } = drawn(bytes);
  assert.deepEqual(Object.keys(texts).filter((w) => w === "after"), ["after"]);
  assert.equal(paths.length, 2, "nothing is drawn twice");
});

test("a form whose box is given from another corner moves too", () => {
  const bytes = pdfOf("q 1 0 0 1 20 200 cm /Fm Do Q", { add: (pdf, resources) => addForm(pdf, resources, "Fm", "0 0 40 -40 re f", [0, 0, 40, -40]) });
  assert.deepEqual(drawn(shiftPage(bytes, 0, DOWN)).paths.at(-1)[0], [20, 180]);
});

test("a form without resources of its own goes on using the page's when text on the page is edited", async () => {
  const add = (pdf, resources) => {
    resources.get("ExtGState").put("Light", { ca: 0.25 });
    resources.get("XObject").put("Code", pdf.addStream("/Light gs 0 0 40 40 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 40, 40] }));
  };
  const bytes = pdfOf("BT /F 12 Tf 20 350 Td (Some words here) Tj ET q 1 0 0 1 200 300 cm /Code Do Q", { add });
  const shade = (b) => { const pix = mupdf.Document.openDocument(b, "application/pdf").loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false); return pix.getPixels()[80 * pix.getStride() + 220]; };
  const was = shade(bytes);
  assert.ok(was > 180 && was < 200, `a light grey: ${was}`);
  const { bytes: out } = await replaceParagraph(bytes, findParagraph(bytes, 0, [40, 353]), "Other words there");
  assert.equal(shade(out), was);
});

test("a soft mask that two pages share is still there after an edit or a redaction on one of them", async () => {
  const pdf = new mupdf.PDFDocument();
  pdf.addObject({ Note: "nothing uses this, so it's dropped, and what follows could get other numbers" });
  const resources = pdf.addObject({ Font: { F: pdf.addSimpleFont(new mupdf.Font("Helvetica"), "Latin") }, XObject: {}, ExtGState: {} });
  addMask(pdf, resources);
  for (const word of ["first", "second"]) {
    pdf.insertPage(-1, pdf.addPage([0, 0, W, H], 0, resources, `BT /F 12 Tf 20 350 Td (${word}) Tj ET q 1 0 0 1 50 200 cm /Mask gs 1 0 0 rg 0 0 100 40 re f Q`));
  }
  const bytes = pdf.saveToBuffer("").asUint8Array().slice();
  const seen = (b) => [0, 1].map((page) => [215, 192].map((y) => shownAt(b, page)(100, y)));
  assert.deepEqual(seen(bytes), [[RED, WHITE], [RED, WHITE]]);
  const { bytes: edited } = await replaceParagraph(bytes, findParagraph(bytes, 0, [25, 353]), "other");
  assert.deepEqual(seen(edited), [[RED, WHITE], [RED, WHITE]], "after an edit");
  assert.deepEqual(seen(redactPdf(bytes, [{ page: 0, rect: [20, 345, 60, 365] }])), [[RED, WHITE], [RED, WHITE]], "after a redaction");
});

// ---------- cutting a piece out ----------

/** What's left of a page without what's in the area of DOWN, and what's in that by itself. */
const cut = (bytes) => [false, true].map((isTaken) => { const out = cutPage(bytes, 0, DOWN.areas[0].rect, isTaken); assert.ok(out, "it's cut in place"); return drawn(out); });

test("a cut takes lines of text out, whichever instruction shows them", () => {
  const bytes = pdfOf(`BT /F 12 Tf 15 TL 20 350 Td (one) Tj 0 -50 Td (two) Tj (three) ' 1 0 (four) " T* [(fi) -10 (ve)] TJ 0 -225 Td (six) Tj ET`);
  const all = drawn(bytes).texts;
  const only = (...words) => Object.fromEntries(words.map((w) => [w, all[w]]));
  const [kept, taken] = cut(bytes);
  assert.deepEqual([kept.texts, taken.texts], [only("one", "six"), only("two", "three", "four", "five")]);
});

test("a cut leaves pictures and shapes whole, and one reaching into the area is in both parts", () => {
  const picture = (y) => `q 30 0 0 30 150 ${y} cm /Im Do Q`;
  const bytes = pdfOf(`BT /F 12 Tf 20 350 Td (up) Tj 0 -100 Td (down) Tj ET 20 340 50 20 re f 20 200 50 20 re f 80 200 5 160 re f ${picture(350)} ${picture(200)}`, { add: addImage });
  const { paths: [above, below, bar], images: [high, low] } = drawn(bytes);
  const [kept, taken] = cut(bytes);
  assert.deepEqual([kept.paths, kept.images], [[above, bar], [high]]);
  assert.deepEqual([taken.paths, taken.images], [[below, bar], [low]]);
});

test("a cut takes a form out whole, or only what's in the area of it", () => {
  const add = (pdf, resources) => {
    addForm(pdf, resources, "Low", "q 0 0 300 200 re W n BT /F 12 Tf 20 150 Td (low) Tj ET Q", [0, 100, 200, 200]);
    addForm(pdf, resources, "Both", "BT /F 12 Tf 100 350 Td (up) Tj 0 -100 Td (down) Tj ET", [0, 0, 300, 400]);
  };
  const bytes = pdfOf("/Low Do /Both Do", { add });
  const all = drawn(bytes).texts;
  const [kept, taken] = cut(bytes);
  assert.deepEqual([kept.texts, taken.texts], [{ up: all.up }, { low: all.low, down: all.down }]);
});

test("a cut works under a soft mask, and with a pattern", () => {
  const add = (pdf, resources) => {
    const group = pdf.addStream("0 0 300 400 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 300, 400], Group: { S: "Transparency", CS: "DeviceGray" } });
    resources.get("ExtGState").put("Soft", { SMask: { Type: "Mask", S: "Luminosity", G: group } });
  };
  const bytes = pdfOf("/Soft gs BT /F 12 Tf 20 350 Td (up) Tj 0 -100 Td (down) Tj ET 20 200 50 20 re f", { add });
  const [kept, taken] = cut(bytes);
  assert.deepEqual([Object.keys(kept.texts), Object.keys(taken.texts)], [["up"], ["down"]]);
});

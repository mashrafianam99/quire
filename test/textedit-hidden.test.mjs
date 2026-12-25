// Words that are there but can't be seen, as text recognition lays them over a scan: they're for searching and copying, and what
// shows is a picture. So they aren't edited, replaced or pushed around, but count as words where it's about room.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, PDFOperator, StandardFonts, TextRenderingMode, popGraphicsState, pushGraphicsState, rgb, setGraphicsState, setTextRenderingMode } from "pdf-lib";
import * as mupdf from "mupdf";
import { findParagraph, newParagraph, paragraphsOn, replaceParagraph } from "../src/textedit-pdf.js";
import { countHidden, findAll, replaceAll } from "../src/findreplace.js";
import { DOT, HEIGHT, near } from "./tables.mjs";

const [LEFT, SIZE, STEP] = [72, 11, 14];
/** Draws words that can't be seen, as other programs write them and as Quire's own text recognition does. */
const HIDING = {
  invisible(page, draw) {
    page.pushOperators(setTextRenderingMode(TextRenderingMode.Invisible));
    draw({});
    page.pushOperators(setTextRenderingMode(TextRenderingMode.Fill));
  },
  "see-through": (page, draw) => draw({ opacity: 0 }),
};
const WORDS = ["The old mill stands by the river, and nobody has lived in it for", "many years now.", "An old boat lies on the bank."];

/** Has `draw` draw something on a page that only shows where `letters` (instructions) draw something light on the page's whole black area. */
function cutOut(page, letters, resources, draw) {
  const { context } = page.doc;
  const mask = context.register(context.stream(`0 g 0 0 600 ${HEIGHT} re f ${letters}`,
    { Type: "XObject", Subtype: "Form", BBox: [0, 0, 600, HEIGHT], Group: { Type: "Group", S: "Transparency", CS: "DeviceGray" }, Resources: resources }));
  page.node.setExtGState(PDFName.of("Cut"), context.obj({ Type: "ExtGState", SMask: { Type: "Mask", S: "Luminosity", G: mask } }));
  page.pushOperators(pushGraphicsState(), setGraphicsState("Cut"));
  draw();
  page.pushOperators(popGraphicsState());
}

/**
 * Pages of 600 x 800 with `words` hidden from (`left`, `top`) on; `draw(text, page, picture)` adds what shows, at places from the top. They're a picture, on
 * which that comes last (it was typed there), and a stamp; when it isn't `isWhole` there's only what `draw` adds, with the words over it.
 */
async function scan(hide, { words = WORDS, left = LEFT, top = 100, pages = 1, draw = () => {}, isWhole = true } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const image = await doc.embedPng(DOT);
  for (let n = 0; n < pages; n++) {
    const page = doc.addPage([600, HEIGHT]);
    const text = (t, x, y, more) => page.drawText(t, { x, y: HEIGHT - y, size: SIZE, font, ...more });
    const picture = (x0, y0, x1, y1) => page.drawImage(image, { x: x0, y: HEIGHT - y1, width: x1 - x0, height: y1 - y0 });
    const hideWords = () => hide?.(page, (more) => words.forEach((t, i) => text(t, left, top + i * STEP, more)));
    if (isWhole) {
      picture(0, 0, 600, HEIGHT);
      hideWords();
      cutOut(page, "1 g 500 20 60 30 re f", {}, () => page.drawRectangle({ x: 480, y: 10, width: 100, height: 50, color: rgb(0.8, 0, 0) }));
    }
    draw(text, page, picture);
    if (!isWhole) hideWords();
  }
  return doc.save();
}
/** A place on a page, from its top, as PDFs count it. */
const at = (x, y) => [x, HEIGHT - y + 3];

/** Where each of `words` is on a page, hidden or not: [x, y] of its box, or null. */
function placesOf(bytes, words, pageIndex = 0) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const page = doc.loadPage(pageIndex).toStructuredText();
    return words.map((word) => page.search(word)[0]?.[0].slice(0, 2).map(Math.round) ?? null);
  } finally { doc.destroy(); }
}
function pagesOf(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    return Array.from({ length: doc.countPages() }, (_, i) => {
      let pictures = 0;
      doc.loadPage(i).toStructuredText("preserve-images").walk({ onImageBlock() { pictures++; } });
      return pictures;
    });
  } finally { doc.destroy(); }
}

for (const [kind, hide] of Object.entries(HIDING)) {
  test(`${kind} words over a scan can't be edited: a click on them is a place for new text`, async () => {
    const bytes = await scan(hide);

    assert.equal(findParagraph(bytes, 0, at(100, 100)), null);
    assert.deepEqual(paragraphsOn(bytes, 0), []);
    const [onWords, beside] = [at(100, 100), at(100, 400)].map((point) => newParagraph(bytes, 0, point));
    assert.deepEqual([onWords.isOverWords, beside.isOverWords], [true, false], "so the app can say why");
    assert.deepEqual([onWords.size, beside.size], [SIZE, SIZE], "new text is as big as they are");
  });

  test(`a drag that starts on ${kind} words chooses no text, not the nearest that shows`, async () => {
    const bytes = await scan(hide, { draw(text) { text("My answer", 200, 600); text("Typed over them", 200, 100); } });

    const [onWords, beside, onTyped] = [at(100, 100), at(100, 400), at(210, 100)].map((from) => paragraphsOn(bytes, 0, from).map((p) => p.text));
    assert.deepEqual([onWords, beside, onTyped], [[], ["Typed over them", "My answer"], ["Typed over them", "My answer"]]);
  });

  test(`new text by ${kind} words shows, whatever they'd look like`, async () => {
    const white = (page, draw) => hide(page, (more) => draw({ ...more, color: rgb(1, 1, 1), size: 18 }));

    const bytes = await scan(white);

    const para = newParagraph(bytes, 0, at(100, 100));
    assert.deepEqual([para.size, para.color, para.font.name], [18, [0], "Helvetica"]);
    const { usedOwnFont, fallbackChars } = await replaceParagraph(bytes, para, "My answer");
    assert.deepEqual([usedOwnFont, fallbackChars], [true, []], "there's no font of the document's to miss");
  });

  test(`${kind} words are left out when finding and replacing, and counted`, async () => {
    const bytes = await scan(hide, { draw: (text) => text("My old address", 300, 300) });

    const found = await findAll(bytes, "old");
    assert.deepEqual(found.map((m) => m.before + m.match + m.after), ["My old address"]);
    assert.equal(await countHidden(bytes, "old"), 2);
    assert.equal(await countHidden(bytes, "for many"), 1, "over a line's end");
    assert.equal(await countHidden(bytes, "OLD", { matchCase: true }), 0);

    const { bytes: out, replaced } = await replaceAll(bytes, found, "new");
    assert.equal(replaced, 1);
    assert.deepEqual(placesOf(out, WORDS), placesOf(bytes, WORDS));
    assert.ok(placesOf(out, ["My new address"])[0]);
  });

  test(`text typed on a scan gets longer without moving its ${kind} words`, async () => {
    const labels = Array.from({ length: 30 }, (_, i) => `Label number ${i + 1}`);
    const bytes = await scan(hide, { words: labels, draw(text) { text("My answer", 200, 200); text("Another answer", 200, 225); } });

    const para = findParagraph(bytes, 0, at(210, 200));
    assert.equal(para.text, "My answer");
    const { bytes: out } = await replaceParagraph(bytes, para, "My answer\nand more of it\nand the rest");

    assert.deepEqual(placesOf(out, labels), placesOf(bytes, labels));
    const [was, is] = [bytes, out].map((b) => placesOf(b, ["Another answer"])[0][1]);
    assert.ok(is > was + STEP, "the answer under it makes room");
  });

  test(`text typed on a scan that's too long for the page leaves the next one's ${kind} words alone, and doesn't show the scan again`, async () => {
    const bytes = await scan(hide, { pages: 2, draw: (text, page) => (page.doc.getPageCount() === 1 ? text("My answer", 200, 760) : text("Another answer", 200, 300)) });

    const { bytes: out, newPage } = await replaceParagraph(bytes, findParagraph(bytes, 0, at(210, 760)), `My answer${"\nmore of it".repeat(5)}`);

    assert.equal(newPage, 1);
    assert.deepEqual(pagesOf(out), [1, 0, 1], "pictures on each page");
    const all = [...WORDS, "Another answer"];
    assert.deepEqual(placesOf(out, all, 2), placesOf(bytes, all, 1));
  });

  test(`what's typed right after ${kind} words is a text of its own`, async () => {
    const bytes = await scan(hide, { words: ["Name:"], draw: (text) => text("Ada", 106, 100) });

    const para = findParagraph(bytes, 0, at(115, 100));
    assert.equal(para.text, "Ada");
    const { bytes: out } = await replaceParagraph(bytes, para, "Grace");
    assert.deepEqual(placesOf(out, ["Name:"]), placesOf(bytes, ["Name:"]));
    assert.ok(placesOf(out, ["Grace"])[0]);
  });

  test(`text that shows can be edited, also where the same words lie over it, ${kind}`, async () => {
    const bytes = await scan(hide, { isWhole: false, draw: (text) => WORDS.forEach((t, i) => text(t, LEFT, 100 + i * STEP)) });

    const para = findParagraph(bytes, 0, at(100, 100));
    assert.ok(para.text.startsWith("The old mill"));
    const { bytes: out } = await replaceParagraph(bytes, para, "Changed.");
    assert.deepEqual(placesOf(out, ["The old mill"]), [null]);
  });

  test(`a line of typed text can get as wide as the ${kind} words are, not over those beside it`, async () => {
    const right = async (x, options) => findParagraph(await scan(hide, { ...options, draw: (text) => text("My answer", x, 300) }), 0, at(x + 5, 300)).layout.right;

    const wide = await right(320, { words: ["A line of the scan that goes from one of its margins to the other one, more or less.", ...WORDS] });
    assert.ok(wide > 460, `it may go to ${wide}`);
    const narrow = await right(120, { words: ["Date:"], left: 400, top: 300 });
    assert.ok(narrow < 400, `it may go to ${narrow}, where there's a word beside it`);
  });

  test(`a word of one letter that's ${kind} in a small picture can't be edited either`, async () => {
    const bytes = await scan(hide, { isWhole: false, words: ["I"], draw: (text, page, picture) => picture(LEFT - 10, 80, 200, 120) });

    assert.equal(findParagraph(bytes, 0, at(73, 100)), null);
    assert.ok(newParagraph(bytes, 0, at(73, 100)).isOverWords);
  });

  test(`${kind} words in a picture on a photo move with it when the text above gets longer`, async () => {
    const bytes = await scan(hide, { isWhole: false, top: 240, draw(text, page, picture) {
      picture(0, 0, 600, HEIGHT);
      text("A text above the picture", LEFT, 100);
      picture(LEFT, 110, 500, 400);
      text("and one under it", LEFT, 420);
    } });

    const { bytes: out } = await replaceParagraph(bytes, findParagraph(bytes, 0, at(80, 100)), "A text above the picture\nthat has\nmore lines now");

    const all = [...WORDS, "and one under it"];
    const [was, is] = [placesOf(bytes, all), placesOf(out, all)];
    const down = is.map((place, i) => place[1] - was[i][1]);
    assert.ok(down[0] > STEP && down.every((d) => near(d, down[0], 1.5)), `they moved by ${down}`);
  });
}

test("on a scan without any words, new text says that it's a picture", async () => {
  const para = newParagraph(await scan(null), 0, at(100, 100));
  assert.deepEqual([para.isPicture, para.isOverWords], [true, false]);
});

/** A page with "abc cab" in a font that draws its letters itself (Type 3), each as `letter` does; `isHidden`: invisible, over a scan. */
async function drawnLetters(letter, isHidden) {
  const doc = await PDFDocument.create();
  const { context } = doc;
  const page = doc.addPage([600, HEIGHT]);
  const stream = (code, dict) => context.register(context.stream(code, dict));
  const shape = stream(letter);
  page.node.setFontDictionary(PDFName.of("Drawn"), context.register(context.obj({
    Type: "Font", Subtype: "Type3", FontBBox: [0, 0, 700, 700], FontMatrix: [0.001, 0, 0, 0.001, 0, 0], Resources: {}, CharProcs: { a: shape, b: shape, c: shape },
    Encoding: { Type: "Encoding", Differences: [97, "a", "b", "c"] }, FirstChar: 97, LastChar: 99, Widths: [700, 700, 700],
    ToUnicode: stream("begincmap 1 begincodespacerange <00> <ff> endcodespacerange 1 beginbfrange <61> <63> <0061> endbfrange endcmap"),
  })));
  page.node.setXObject(PDFName.of("Scan"), stream(new Uint8Array([0]), { Type: "XObject", Subtype: "Image", Width: 1, Height: 1, ImageMask: true, BitsPerComponent: 1 }));
  page.node.addContentStream(stream(`${isHidden ? `q 0.8 g 600 0 0 ${HEIGHT} 0 0 cm /Scan Do Q 3 Tr` : ""} BT /Drawn 20 Tf ${LEFT} 400 Td (abc cab) Tj ET`));
  return doc.save();
}
// MuPDF draws these letters shape by shape, and then tells about each of them as if it were invisible
for (const [how, letter] of [["filled in the text's colour", "700 0 d0 0 0 700 700 re f"], ["drawn as outlines", "700 0 0 0 700 700 d1 50 50 600 600 re S"]]) {
  test(`letters that their font draws itself, ${how}, can be edited, unless they're invisible`, async () => {
    const [shown, hidden] = [await drawnLetters(letter, false), await drawnLetters(letter, true)];

    assert.deepEqual([shown, hidden].map((bytes) => findParagraph(bytes, 0, [LEFT + 5, 405])?.text), ["abc cab", undefined]);
    assert.deepEqual([await countHidden(shown, "abc", {}), await countHidden(hidden, "abc", {})], [0, 1]);
  });
}

const BLUE = { ShadingType: 2, ColorSpace: "DeviceRGB", Coords: [0, 0, 600, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [0, 0, 1], C1: [0.5, 0, 0.5], N: 1 } };
/**
 * A page with a heading that shows as a gradient, the way browsers write one: its letters cut it out of the gradient, and are laid over it once
 * more without being seen (not with `isCutOnly`). There's text above and below it, and a photo behind it all with `onPhoto`.
 */
async function gradientPage({ isCutOnly = false, onPhoto = false }) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, HEIGHT]);
  if (onPhoto) page.drawImage(await doc.embedPng(DOT), { x: 0, y: 0, width: 600, height: HEIGHT });
  const text = (t, y, more) => page.drawText(t, { x: LEFT, y: HEIGHT - y, size: SIZE, font, ...more });
  text("A text above the heading", 100);
  page.node.normalizedEntries().Resources.set(PDFName.of("Shading"), doc.context.obj({ Blue: BLUE }));
  cutOut(page, `BT /F1 30 Tf 1 g ${LEFT} ${HEIGHT - 150} Td (Gradient heading) Tj ET`, { Font: { F1: font.ref } }, () => page.pushOperators(
    PDFOperator.of("re", [LEFT, HEIGHT - 160, 300, 40].map((v) => doc.context.obj(v))), PDFOperator.of("W"), PDFOperator.of("n"), PDFOperator.of("sh", [PDFName.of("Blue")])));
  if (!isCutOnly) text("Gradient heading", 150, { size: 30, opacity: 0 });
  text("And the text below it, which goes on for a bit.", 200);
  return doc.save();
}
/** Where the gradient starts to show, from the page's top. Unlike the letters on a blue photo it has no green in it. */
function topOfGradient(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const pixmap = doc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
    const [pixels, stride] = [pixmap.getPixels(), pixmap.getStride()];
    for (let y = 0; y < HEIGHT; y++) for (let x = LEFT; x < 300; x++) if (pixels[y * stride + x * 3 + 1] < 40 && pixels[y * stride + x * 3 + 2] > 150) return y;
    return null;
  } finally { doc.destroy(); }
}

for (const [name, options] of [["a heading that shows as a gradient", {}], ["one that's only cut out of a gradient", { isCutOnly: true }], ["one on a photo", { onPhoto: true }]]) {
  test(`${name} can't be edited, and is left out when replacing`, async () => {
    const bytes = await gradientPage(options);

    assert.equal(findParagraph(bytes, 0, at(100, 145)), null);
    assert.equal(newParagraph(bytes, 0, at(100, 145)).isOverWords, true);
    assert.deepEqual(paragraphsOn(bytes, 0).map((p) => p.text), ["A text above the heading", "And the text below it, which goes on for a bit."]);
    assert.deepEqual((await findAll(bytes, "heading")).map((m) => m.before + m.match), ["A text above the heading"]);
    assert.ok(await countHidden(bytes, "gradient") > 0);
  });

  test(`${name} makes way for the text above it, whole and with its words`, async () => {
    const bytes = await gradientPage(options);

    const { bytes: out } = await replaceParagraph(bytes, findParagraph(bytes, 0, at(80, 100)), "A text above the heading\nthat has got\na few lines more\nand one more");

    const words = ["Gradient heading", "And the text below it"];
    const [was, is] = [bytes, out].map((b) => [topOfGradient(b), ...placesOf(b, words).map((place) => place?.[1])]);
    const down = is.map((y, i) => y - was[i]);
    assert.ok(down[0] > 2 * STEP && down.every((d) => near(d, down[0], 1.5)), `the gradient, its words and the text below moved by ${down}`);
  });
}

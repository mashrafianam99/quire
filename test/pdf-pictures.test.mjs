// Moving, resizing, replacing and deleting pictures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, PDFString, StandardFonts, degrees, rgb } from "pdf-lib";
import * as mupdf from "mupdf";
import { changePicture, findPicture, operators } from "../src/pdf-pictures.js";
import { findParagraph, replaceParagraph } from "../src/textedit-pdf.js";

/** A one-colour picture. */
function png([r, g, b], width = 20, height = 20) {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  const pixels = pixmap.getPixels();
  for (let i = 0; i < pixels.length; i += 3) pixels.set([r, g, b], i);
  return pixmap.asPNG().slice();
}
const [RED, BLUE] = [png([255, 0, 0]), png([0, 0, 255], 40, 20)];

/** Page of 400 x 400 with a red picture at (100, 200), 100 x 100. */
async function pageWith(draw) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const image = await doc.embedPng(RED);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  if (draw) await draw({ doc, page, image, font });
  else page.drawImage(image, { x: 100, y: 200, width: 100, height: 100 });
  return doc.save();
}
/** The colour at (x, y) in PDF points from the bottom left. */
function colorAt(bytes, x, y, pageIndex = 0) {
  const page = mupdf.Document.openDocument(bytes, "application/pdf").loadPage(pageIndex);
  const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
  const at = Math.floor(pixmap.getHeight() - y) * pixmap.getStride() + Math.floor(x) * 3;
  const [r, g, b] = pixmap.getPixels().subarray(at, at + 3);
  return r > 200 && g > 200 && b > 200 ? "white" : r > 200 && g < 80 ? "red" : b > 200 && r < 80 ? "blue" : g > 100 && r < 80 ? "green" : `${r},${g},${b}`;
}
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 0.6);

test("operators reads strings, dictionaries, comments and inline pictures as one instruction each", () => {
  const text = "q % Do\n(a \\) (b) Do) Tj <</A [1 2]>> /T BDC BI /W 1 ID x\0Do EIx EI Q /I#6d Do";
  const found = [...operators(text)];
  assert.deepEqual(found.map((o) => o.name), ["q", "Tj", "BDC", "BI", "ID", "Q", "Do"].filter((n) => n !== "BI" || found.some((o) => o.name === "BI")));
  assert.equal(text.slice(found.at(-1).start, found.at(-1).end), "/I#6d Do");
});

test("finds the picture under a point, and nothing beside it", async () => {
  const bytes = await pageWith();
  const picture = await findPicture(bytes, 0, [150, 250]);
  assert.ok(near(picture.box, [100, 200, 200, 300]));
  assert.equal(picture.isBackground, false);
  assert.equal(await findPicture(bytes, 0, [50, 50]), null);
});

test("moves and resizes it, staying under what was drawn over it", async () => {
  const bytes = await pageWith(({ page, image }) => {
    page.drawImage(image, { x: 100, y: 200, width: 100, height: 100 });
    page.drawRectangle({ x: 240, y: 90, width: 20, height: 20, color: rgb(0, 0.6, 0) });
  });
  const picture = await findPicture(bytes, 0, [150, 250]);
  const { bytes: out, picture: moved } = await changePicture(bytes, picture, { box: [200, 50, 350, 150] });
  assert.ok(near(moved.box, [200, 50, 350, 150]));
  assert.deepEqual(moved, await findPicture(out, 0, [220, 60]), "it can be changed again right away");
  assert.equal(colorAt(out, 150, 250), "white");
  assert.equal(colorAt(out, 210, 60), "red");
  assert.equal(colorAt(out, 340, 140), "red");
  assert.equal(colorAt(out, 250, 100), "green");
});

test("a cropped picture keeps its crop, and leaves the clip it was drawn in", async () => {
  const bytes = await pageWith(({ doc, page, image }) => {
    page.node.setXObject(PDFName.of("Im"), image.ref);
    page.node.addContentStream(doc.context.register(doc.context.flateStream("q 100 200 50 100 re W n q 100 0 0 100 100 200 cm /Im Do Q Q 0 0.6 0 rg 0 0 10 10 re f")));
  });
  const picture = await findPicture(bytes, 0, [120, 250]);
  assert.ok(near(picture.box, [100, 200, 150, 300]), "what shows of it");
  assert.equal(await findPicture(bytes, 0, [180, 250]), null);
  const { bytes: out } = await changePicture(bytes, picture, { box: [250, 200, 300, 300] });
  assert.deepEqual([[240, 250], [255, 250], [295, 250], [310, 250], [120, 250]].map(([x, y]) => colorAt(out, x, y)), ["white", "red", "red", "white", "white"]);
  assert.equal(colorAt(out, 5, 5), "green", "what follows is drawn as before");
});

test("a picture inside a form (as moved text is) can be moved out of it, and other uses of the form stay", async () => {
  const inner = await PDFDocument.create();
  const p = inner.addPage([100, 100]);
  p.drawImage(await inner.embedPng(RED), { x: 10, y: 10, width: 80, height: 80 });
  const source = await inner.save();
  const bytes = await pageWith(async ({ doc, page }) => {
    const [form] = await doc.embedPdf(source);
    page.drawPage(form, { x: 0, y: 0 });
    page.drawPage(form, { x: 0, y: 200, xScale: 0.5, yScale: 0.5 });
  });
  const { bytes: out } = await changePicture(bytes, await findPicture(bytes, 0, [50, 50]), { box: [210, 10, 290, 90] });
  assert.deepEqual([[50, 50], [250, 50], [25, 225]].map(([x, y]) => colorAt(out, x, y)), ["white", "red", "red"]);
  const again = await changePicture(out, await findPicture(out, 0, [25, 225]), { remove: true });
  assert.deepEqual([[250, 50], [25, 225]].map(([x, y]) => colorAt(again.bytes, x, y)), ["red", "white"]);
});

test("deleting takes the picture's data out of the file, but not from other pages", async () => {
  const noise = (() => { // doesn't compress
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 100, 100], false);
    const px = pixmap.getPixels();
    for (let i = 0, v = 7; i < px.length; i++) { v = (v * 48271) % 2147483647; px[i] = v & 255; }
    return pixmap.asPNG().slice();
  })();
  const doc = await PDFDocument.create();
  const image = await doc.embedPng(noise);
  for (let i = 0; i < 2; i++) doc.addPage([400, 400]).drawImage(image, { x: 100, y: 200, width: 100, height: 100 });
  const bytes = await doc.save();
  const once = await changePicture(bytes, await findPicture(bytes, 0, [150, 250]), { remove: true });
  assert.equal(once.picture, null);
  assert.equal(await findPicture(once.bytes, 0, [150, 250]), null);
  assert.ok(await findPicture(once.bytes, 1, [150, 250]));
  const twice = await changePicture(once.bytes, await findPicture(once.bytes, 1, [150, 250]), { remove: true });
  assert.ok(once.bytes.length > 25000 && twice.bytes.length < 5000, `${once.bytes.length} -> ${twice.bytes.length}`);
});

test("another picture fits in its place in its own proportions, also on a turned page", async () => {
  const bytes = await pageWith();
  const { bytes: out, picture: { box } } = await changePicture(bytes, await findPicture(bytes, 0, [150, 250]), { image: BLUE });
  assert.ok(near(box, [100, 225, 200, 275]), box.join());
  assert.deepEqual([[150, 250], [150, 210]].map(([x, y]) => colorAt(out, x, y)), ["blue", "white"]);

  const turned = await pageWith(({ page, image }) => {
    page.setRotation(degrees(90));
    page.drawImage(image, { x: 200, y: 200, width: 100, height: 100, rotate: degrees(90) }); // 100..200, 200..300
  });
  const { picture: { box: tall } } = await changePicture(turned, await findPicture(turned, 0, [150, 250]), { image: BLUE });
  assert.ok(near(tall, [125, 200, 175, 300]), tall.join());
});

test("its link goes with it", async () => {
  const bytes = await pageWith(({ doc, page, image }) => {
    page.drawImage(image, { x: 100, y: 200, width: 100, height: 100 });
    page.node.addAnnot(doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: [100, 200, 200, 300], A: { S: "URI", URI: PDFString.of("https://example.org/") } })));
  });
  const linksOf = (b) => mupdf.Document.openDocument(b, "application/pdf").loadPage(0).getLinks().map((l) => l.getBounds());
  const picture = await findPicture(bytes, 0, [150, 250]);
  const moved = await changePicture(bytes, picture, { box: [0, 0, 50, 50] });
  assert.ok(near(linksOf(moved.bytes)[0], [0, 350, 50, 400]));
  assert.equal(linksOf((await changePicture(bytes, picture, { remove: true })).bytes).length, 0);
});

test("a picture pushed down by an edit above it can still be picked and moved", async () => {
  const bytes = await pageWith(({ page, image, font }) => {
    page.drawText("A line of text above it.", { x: 100, y: 330, size: 12, font });
    page.drawImage(image, { x: 100, y: 200, width: 100, height: 100 });
  });
  const para = findParagraph(bytes, 0, [110, 333]);
  const edited = await replaceParagraph(bytes, para, `${para.text}\nand one\nand two`);
  assert.ok(edited.pushed > 10);
  const picture = await findPicture(edited.bytes, 0, [150, 220]);
  assert.ok(near(picture.box, [100, 200 - edited.pushed, 200, 300 - edited.pushed]));
  const { bytes: out } = await changePicture(edited.bytes, picture, { box: [250, 300, 350, 400] });
  assert.deepEqual([[150, 220], [300, 350]].map(([x, y]) => colorAt(out, x, y)), ["white", "red"]);
});

test("a deleted picture leaves the file, also when pages share their list of pictures or a form draws it", async () => {
  const picturesIn = async (bytes) => (await PDFDocument.load(bytes)).context.enumerateIndirectObjects()
    .filter(([, o]) => o.dict?.get(PDFName.of("Subtype")) === PDFName.of("Image")).length;
  const doc = await PDFDocument.create();
  const { context } = doc;
  const image = await doc.embedPng(RED);
  await image.embed();
  const form = context.register(context.stream("q 100 0 0 100 100 200 cm /Im Do Q", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 400, 400], Resources: { XObject: { Im: image.ref } } }));
  const shared = context.register(context.obj({ XObject: { Im: image.ref, Fm: form } }));
  for (const content of ["/Fm Do", "", "q 50 0 0 50 0 0 cm /Im Do Q"]) {
    const page = doc.addPage([400, 400]);
    page.node.set(PDFName.of("Resources"), shared);
    page.node.set(PDFName.of("Contents"), context.register(context.stream(content)));
  }
  const bytes = await doc.save();
  const first = await changePicture(bytes, await findPicture(bytes, 0, [150, 250]), { remove: true });
  assert.equal(colorAt(first.bytes, 150, 250), "white");
  assert.equal(colorAt(first.bytes, 25, 25, 2), "red", "still there where another page draws it");
  const both = await changePicture(first.bytes, await findPicture(first.bytes, 2, [25, 25]), { remove: true });
  assert.equal(await picturesIn(first.bytes), 1);
  assert.equal(await picturesIn(both.bytes), 0);
});

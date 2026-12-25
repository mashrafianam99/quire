import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as mupdf from "mupdf";
import { redactPdf } from "../src/redact-pdf.js";

async function samplePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 400]);
  page.drawText("PUBLIC heading", { x: 50, y: 300, size: 20, font });
  page.drawText("SECRET 4111-2222", { x: 50, y: 100, size: 20, font });
  return doc.save({ useObjectStreams: false });
}

function textOf(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try { return doc.loadPage(0).toStructuredText("preserve-whitespace").asText(); }
  finally { doc.destroy(); }
}

/** Every stream decompressed, so text can't hide in compressed or hex-encoded form. */
function rawText(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try { return Buffer.from(doc.asPDF().saveToBuffer("decompress").asUint8Array()).toString("latin1"); }
  finally { doc.destroy(); }
}
const SECRET_IN_FILE = /SECRET|4111-2222|534543524554|343131312D32323232/i; // the last two are the same as PDF hex strings (the file's date may have a 4111 in it)

test("removes the text under a mark and keeps the rest", async () => {
  const original = await samplePdf();
  assert.match(textOf(original), /SECRET 4111/);
  assert.match(rawText(original), SECRET_IN_FILE); // the raw check below can see the secret

  const out = redactPdf(original, [{ page: 0, rect: [40, 90, 400, 125] }]);

  const text = textOf(out);
  assert.match(text, /PUBLIC heading/);
  assert.doesNotMatch(text, /SECRET|4111/);
  assert.doesNotMatch(rawText(out), SECRET_IN_FILE); // not left behind in an old stream either
});

/** A picture like a photo: soft colours with some noise. */
function photo(w, h) {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
  const px = pixmap.getPixels();
  let seed = 1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
    seed = (seed * 48271) % 2147483647;
    px[y * pixmap.getStride() + x * 3 + c] = 90 + (c * 40 + (x * 100) / w + (y * 50) / h) % 150 + (seed % 9);
  }
  return pixmap;
}

test("a page with a photo or a scan stays about as small when part of that is redacted", async () => {
  for (const isPhoto of [true, false]) {
    const doc = await PDFDocument.create();
    const pixmap = photo(900, 600);
    const image = isPhoto ? await doc.embedJpg(pixmap.asJPEG(80)) : await doc.embedPng(pixmap.asPNG());
    doc.addPage([600, 400]).drawImage(image, { x: 0, y: 0, width: 600, height: 400 });
    const original = await doc.save();

    const out = redactPdf(original, [{ page: 0, rect: [200, 100, 400, 200] }]);

    assert.ok(out.length < original.length * 1.6, `${original.length} bytes became ${out.length}`);
    const [before, after] = [original, out].map((bytes) => {
      const shown = mupdf.Document.openDocument(bytes, "application/pdf").loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
      return (x, y) => [...shown.getPixels().subarray(y * shown.getStride() + x * 3, y * shown.getStride() + x * 3 + 3)];
    });
    for (const at of [[20, 20], [580, 380], [190, 250], [300, 90]]) assert.ok(before(...at).every((v, i) => Math.abs(v - after(...at)[i]) < 12), `the rest looks the same at ${at}`);
    for (const at of [[210, 210], [300, 250], [390, 290]]) assert.ok(before(...at).some((v, i) => Math.abs(v - after(...at)[i]) > 40), `the picture is gone at ${at}`);
  }
});

test("rejects empty marks and pages that don't exist", async () => {
  const original = await samplePdf();
  assert.throws(() => redactPdf(original, []), /Mark at least one area/);
  assert.throws(() => redactPdf(original, [{ page: 3, rect: [0, 0, 10, 10] }]), /doesn't exist/);
});

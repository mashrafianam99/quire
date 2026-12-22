// Links, form fields and highlights follow the text around them when it's edited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFArray, PDFDocument, PDFName, PDFString, StandardFonts } from "pdf-lib";
import * as mupdf from "mupdf";
import { findParagraph, replaceParagraph } from "../src/textedit-pdf.js";
import { rangeAfter } from "../src/textedit-annots.js";
import { findAll, replaceAll } from "../src/findreplace.js";

const near = (a, b, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${a} is within ${tol} of ${b}`);
const SIZE = 12;
const LINES = ["Read the guide here before you start with", "anything else on this page."];

/** 400 x 400: a two-line paragraph with a link on "guide here", then "Below: more info" (linked) and a text field. */
async function page({ height = 400, extra } = {}) {
  const doc = await PDFDocument.create();
  const p = doc.addPage([400, height]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const w = (s) => font.widthOfTextAtSize(s, SIZE);
  const top = height - 50;
  LINES.forEach((t, i) => p.drawText(t, { x: 50, y: top - i * 14, size: SIZE, font }));
  p.drawText("Below: more info", { x: 50, y: top - 60, size: SIZE, font });
  const annot = (Subtype, [x0, y0, x1, y1], more) => p.node.addAnnot(doc.context.register(doc.context.obj({ Type: "Annot", Subtype, Rect: [x0, y0, x1, y1], ...more })));
  const link = (rect, uri) => annot("Link", rect, { Border: [0, 0, 0], A: { S: "URI", URI: PDFString.of(uri) } });
  link([50 + w("Read the "), top - 3, 50 + w("Read the guide here"), top + 10], "http://guide");
  link([50 + w("Below: "), top - 63, 50 + w("Below: more info"), top - 50], "http://below");
  const field = doc.getForm().createTextField("name");
  field.addToPage(p, { x: 50, y: top - 110, width: 120, height: 20, borderWidth: 0 });
  extra?.({ p, doc, annot, w, top });
  return doc.save();
}

/** For every page: links as {uri, text under them}, and the tops of the fields. */
function read(bytes) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  return Array.from({ length: doc.countPages() }, (_, i) => {
    const p = doc.loadPage(i);
    const chars = [];
    p.toDisplayList(false).toStructuredText().walk({ onChar(c, o, f, s, q) { chars.push({ c, x: (q[0] + q[2]) / 2, y: (q[1] + q[5]) / 2 }); } });
    const under = ([x0, y0, x1, y1]) => chars.filter((c) => c.x > x0 && c.x < x1 && c.y > y0 && c.y < y1).map((c) => c.c).join("");
    return { links: p.getLinks().map((l) => ({ uri: l.getURI(), text: under(l.getBounds()), top: l.getBounds()[1] })), fields: p.getWidgets().map((f) => f.getBounds()[1]) };
  });
}
const byUri = (links, uri) => links.filter((l) => l.uri === uri).map((l) => l.text);
const edit = async (bytes, change, options) => {
  const para = findParagraph(bytes, 0, [60, mupdf.Document.openDocument(bytes, "application/pdf").loadPage(0).getBounds()[3] - 47]);
  return replaceParagraph(bytes, para, change(para.text), options);
};

test("a link stays on its words when text before it changes", async () => {
  const bytes = await page();
  const { bytes: out } = await edit(bytes, (t) => t.replace("Read", "Please do read"));
  const [{ links }] = read(out);
  assert.deepEqual(byUri(links, "http://guide"), ["guide here"]);
  assert.deepEqual(byUri(links, "http://below"), ["more info"]);
});

test("links and form fields below a growing paragraph move down with their text", async () => {
  const bytes = await page();
  const before = read(bytes)[0];
  const { bytes: out, pushed } = await edit(bytes, (t) => `${t} And some more words that make it at least one line longer than it was.`);
  assert.ok(pushed > 0);
  const [after] = read(out);
  assert.deepEqual(byUri(after.links, "http://below"), ["more info"]);
  assert.deepEqual(byUri(after.links, "http://guide"), ["guide here"]);
  near(after.fields[0] - before.fields[0], pushed);
});

test("a link whose words wrap covers both lines, and goes when its words are deleted", async () => {
  const bytes = await page();
  const wrapped = await edit(bytes, (t) => t.replace("Read", "Before anything else, please read all of"));
  assert.deepEqual(byUri(read(wrapped.bytes)[0].links, "http://guide").join(" ").split(" ").sort(), ["guide", "here"]);

  const gone = await edit(bytes, (t) => t.replace("the guide here ", ""));
  assert.deepEqual(byUri(read(gone.bytes)[0].links, "http://guide"), []);

  const deleted = await edit(bytes, () => "");
  assert.deepEqual(read(deleted.bytes)[0].links.map((l) => l.uri), ["http://below"]);
});

test("what continues on a new page takes its links and fields along", async () => {
  const bytes = await page({ height: 170 });
  const { bytes: out, newPage } = await edit(bytes, (t) => `${t}\n${"More\n".repeat(5)}End`);
  assert.equal(newPage, 1);
  const [first, second] = read(out);
  assert.deepEqual(byUri(first.links, "http://guide"), ["guide here"]);
  assert.deepEqual(byUri(second.links, "http://below"), ["more info"]);
  assert.equal(first.fields.length + second.fields.length, 1);
});

test("moving a paragraph moves the link on it", async () => {
  const bytes = await page();
  const { bytes: out } = await edit(bytes, (t) => t, { move: [30, -150] });
  assert.deepEqual(byUri(read(out)[0].links, "http://guide"), ["guide here"]);
});

test("a highlight stays on its words", async () => {
  const bytes = await page({ extra: ({ annot, w, top }) => {
    const [x0, x1, y0, y1] = [50 + w("Read the guide here "), 50 + w("Read the guide here before"), top - 3, top + 10];
    annot("Highlight", [x0, y0, x1, y1], { QuadPoints: [x0, y1, x1, y1, x0, y0, x1, y0], C: [1, 1, 0] });
  } });
  const { bytes: out } = await edit(bytes, (t) => t.replace("Read the ", "Read this "));
  const doc = await PDFDocument.load(out);
  const annots = doc.getPage(0).node.Annots();
  const mark = annots.asArray().map((_, i) => annots.lookup(i)).find((a) => a.get(PDFName.of("Subtype")).decodeText() === "Highlight");
  const quads = mark.lookup(PDFName.of("QuadPoints"), PDFArray).asArray().map((n) => n.asNumber());
  const font = await doc.embedFont(StandardFonts.Helvetica);
  near(quads[0], 50 + font.widthOfTextAtSize("Read this guide here ", SIZE));
});

test("find and replace keeps links on their words too", async () => {
  const bytes = await page();
  const { bytes: out } = await replaceAll(bytes, await findAll(bytes, "Read"), "Please go and read");
  const [{ links, fields }] = read(out);
  assert.deepEqual(byUri(links, "http://guide"), ["guide here"]);
  assert.deepEqual(byUri(links, "http://below"), ["more info"]);
  assert.equal(fields.length, 1);
});

test("rangeAfter follows words through an edit", () => {
  assert.deepEqual(rangeAfter("a link", "a new link", [2, 6]), [6, 10], "typed just before it: not part of it");
  assert.deepEqual(rangeAfter("a link", "a link now", [2, 6]), [2, 6], "typed just after it: not part of it");
  assert.deepEqual(rangeAfter("see here now", "see there now", [4, 8]), [4, 9], "changed inside");
  assert.deepEqual(rangeAfter("one two three", "ONE two THREE", [4, 7]), [4, 7], "changed on both sides");
  assert.equal(rangeAfter("one two three", "one three", [4, 7]), null);
});

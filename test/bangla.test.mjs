// Typing Bangla: joined letters, vowel signs in their place, and text that reads back as typed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, StandardFonts } from "pdf-lib";
import * as mupdf from "mupdf";
import { findParagraph, newParagraph, replaceParagraph } from "../src/textedit-pdf.js";
import { findAll, replaceAll } from "../src/findreplace.js";

const POEM = "আমার সোনার বাংলা, আমি তোমায় ভালোবাসি। বিশ্ববিদ্যালয়ের শিক্ষার্থী স্ত্রী ও কর্তৃপক্ষ; শ্রী লক্ষ্মী, সংস্কৃতি, উচ্ছ্বাস ১২৩৪।";

async function pageWith(text = "Hello there, this is a line of plain text.") {
  const doc = await PDFDocument.create();
  const page = doc.addPage([500, 400]);
  page.drawText(text, { x: 50, y: 300, size: 14, font: await doc.embedFont(StandardFonts.Helvetica) });
  return doc.save();
}
const open = (bytes) => mupdf.Document.openDocument(bytes, "application/pdf");
const textOf = (bytes, page = 0) => {
  let t = "";
  open(bytes).loadPage(page).toStructuredText("preserve-whitespace").walk({ onChar(c) { t += c; }, endLine() { t += " "; } });
  return t.replace(/\s+/g, " ").trim();
};
const edit = async (bytes, change, point = [60, 303]) => {
  const para = findParagraph(bytes, 0, point);
  return replaceParagraph(bytes, para, change(para));
};

test("Bangla reads back exactly as typed, wraps, and can be found", async () => {
  const { bytes, lines } = await edit(await pageWith(), () => POEM);
  assert.equal(textOf(bytes), POEM);
  assert.ok(lines > 1);
  assert.equal(open(bytes).loadPage(0).search("বিশ্ববিদ্যালয়ের").length > 0, true);
});

test("a vowel sign that goes before its letter is drawn before it", async () => {
  // কি: the sign is typed after the letter and drawn on its left, so the ink left of the letter's stem differs from ক alone
  const ink = async (word) => {
    const { bytes } = await edit(await pageWith(), () => word);
    const pixmap = open(bytes).loadPage(0).toPixmap(mupdf.Matrix.scale(4, 4), mupdf.ColorSpace.DeviceGray, false);
    let [left, right] = [Infinity, 0];
    pixmap.getPixels().forEach((v, i) => { if (v < 128) { const x = i % pixmap.getStride(); left = Math.min(left, x); right = Math.max(right, x); } });
    return right - left;
  };
  const [ka, ki, kka] = [await ink("ক"), await ink("কি"), await ink("ক্ক")];
  assert.ok(ki > ka * 1.15, "the sign has its own room");
  assert.ok(kka < ka * 1.9, "ক্ক is one joined letter, not two with a mark between");
});

test("a danda on its own, a final hasanta, and joiners at a word's end", async () => {
  for (const text of ["অক্\u200c", "বাক্\u200c স্বাধীনতা", "উৎস\u200d", "(বই)।", "\"বই\"। বই ।", "র\u200d্যাব"]) {
    const { bytes } = await edit(await pageWith(), () => text);
    assert.equal(textOf(bytes).replace(/[\u200c\u200d]/g, ""), text.replace(/[\u200c\u200d]/g, ""));
  }
  const { bytes } = await edit(await pageWith(), () => [{ text: "বই " }, { text: "।", bold: true }]);
  assert.equal(textOf(bytes), "বই ।");
});

test("mixed with English, bold and colour; each keeps its look", async () => {
  const { bytes } = await edit(await pageWith(), () => [{ text: "Quire মানে " }, { text: "একটি খাতা", bold: true, color: [1, 0, 0] }, { text: " (book)." }]);
  assert.equal(textOf(bytes), "Quire মানে একটি খাতা (book).");
  const para = findParagraph(bytes, 0, [60, 303]);
  const bold = para.runs.filter((r) => para.styles[r.style].font.bold).map((r) => r.text).join("");
  assert.equal(bold.trim(), "একটি খাতা");
  assert.equal(open(bytes).loadPage(0).search("খাতা").length, 1);
});

test("Bangla typed earlier can be edited again and again", async () => {
  let { bytes } = await edit(await pageWith(), () => POEM);
  for (const word of ["প্রথম", "দ্বিতীয়"]) ({ bytes } = await edit(bytes, (p) => `${word} ${p.text}`));
  assert.equal(textOf(bytes), `দ্বিতীয় প্রথম ${POEM}`);
  assert.ok(findParagraph(bytes, 0, [60, 303]).styles.some((s) => s.font.name === "NotoSansBengali-Regular"));
});

/** A page whose Bangla is listed as it's drawn: one glyph per shape, each saying the letter it looks like. */
async function drawnOrderPage(shapes) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([500, 400]);
  const { context } = doc;
  const box = (width) => context.register(context.stream(`${width} 0 0 0 ${width} 700 d1 0 0 ${width - 50} 700 re f`));
  const hex = (n, digits) => n.toString(16).padStart(digits, "0");
  const map = shapes.map(([c], i) => `<${hex(i + 1, 2)}> <${Array.from({ length: c.length }, (__, k) => hex(c.charCodeAt(k), 4)).join("")}>`).join("\n");
  page.node.newFontDictionary("F", context.register(context.obj({
    Type: "Font", Subtype: "Type3", FontBBox: [0, -200, 1000, 900], FontMatrix: [0.001, 0, 0, 0.001, 0, 0], Resources: {},
    FirstChar: 1, LastChar: shapes.length, Widths: shapes.map(([, width]) => width),
    CharProcs: Object.fromEntries(shapes.map(([, width], i) => [`g${i + 1}`, box(width)])),
    Encoding: { Type: "Encoding", Differences: [1, ...shapes.map((_, i) => PDFName.of(`g${i + 1}`))] },
    ToUnicode: context.register(context.stream(`begincmap 1 begincodespacerange <00> <FF> endcodespacerange ${shapes.length} beginbfchar\n${map}\nendbfchar endcmap`)),
  })));
  const key = page.node.Resources().lookup(PDFName.of("Font")).keys()[0].asString();
  page.node.set(PDFName.of("Contents"), context.register(context.stream(`BT ${key} 14 Tf 60 300 Td <${shapes.map((_, i) => hex(i + 1, 2)).join("")}> Tj ET`)));
  return doc.save();
}

test("Bangla a PDF lists as it's drawn is put in the order it's typed", async () => {
  const drawn = await drawnOrderPage([["ক", 700], ["ে", 290], ["র", 530], ["ে", 290], ["ছ", 600], [" ", 250], ["ি", 270], ["ক", 700]]);
  assert.equal(findParagraph(drawn, 0, [65, 303]).text, "করেছে কি");
  const typed = await drawnOrderPage([["ক", 290], ["ে", 700], ["র", 530]]); // typed order: the sign has the letter's width
  assert.equal(findParagraph(typed, 0, [65, 303]).text, "কের");
});

test("a joined letter's shape that's listed as nothing goes with its letter, and isn't a space", async () => {
  const bytes = await drawnOrderPage([["ম", 600], ["র্থ", 600], ["\u200b", 900], ["ক", 700], ["ন্ট", 300], ["\u200b", 500]]);
  const para = findParagraph(bytes, 0, [65, 303]);
  assert.equal(para.text, "মর্থকন্ট");
  const { bytes: emptied } = await replaceParagraph(bytes, para, "");
  const pixels = open(emptied).loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false).getPixels();
  assert.ok(pixels.every((v) => v === 255), "nothing of the old word is left");
});

test("lines without Bangla stay exactly where they were when Bangla is typed below them", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([500, 400]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  ["The first line of a paragraph that is", "broken early by whoever made it, so", "its lines say where they end."]
    .forEach((line, i) => page.drawText(line, { x: 50, y: 300 - i * 17, size: 14, font }));
  const { bytes } = await edit(await doc.save(), (p) => `${p.text} বাংলা`);
  const lines = [];
  open(bytes).loadPage(0).toStructuredText().walk({ beginLine() { lines.push(""); }, onChar(c) { lines[lines.length - 1] += c; } });
  assert.equal(lines[0].trim(), "The first line of a paragraph that is");
  assert.equal(lines[1].trim(), "broken early by whoever made it, so");
});

test("new text, and find & replace, in Bangla", async () => {
  const bytes = await pageWith();
  const added = await replaceParagraph(bytes, newParagraph(bytes, 0, [50, 200]), "নতুন লেখা");
  assert.match(textOf(added.bytes), /নতুন লেখা$/);
  const { bytes: out, replaced } = await replaceAll(added.bytes, await findAll(added.bytes, "লেখা"), "কবিতা");
  assert.equal(replaced, 1);
  assert.match(textOf(out), /নতুন কবিতা$/);
});

test("more syllables than one font holds, and a script that isn't there yet", async () => {
  const letters = "কখগঘচছজঝটঠডঢতথদধনপফবভমযরলশষসহ";
  const all = [...letters].flatMap((c) => ["", "া", "ি", "ী", "ু", "ূ", "ে", "ৈ", "ো", "ৌ"].map((v) => c + v));
  const text = all.join(" ");
  const { bytes } = await edit(await pageWith(), () => text);
  const read = Array.from({ length: open(bytes).countPages() }, (_, i) => textOf(bytes, i)).join(" ").trim();
  assert.equal(read, text);
  await assert.rejects(edit(await pageWith(), () => "नमस्ते"), /can't be typed here yet/);
});

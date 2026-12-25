// Stage 5 of text editing: several paragraphs at once, lists, line spacing, strikethrough and links.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from "pdf-lib";
import * as mupdf from "mupdf";
import { labelFor, markerOf, relabel } from "../src/lists.js";
import { linkTo } from "../src/links.js";
import { between, withSharedStyles } from "../src/textedit-group.js";
import { NEW_PARAGRAPH, findParagraph, paragraphsOn, replaceParagraph } from "../src/textedit-pdf.js";
import { replaceParagraphs } from "../src/textedit-several.js";

const near = (a, b, tol = 0.5) => assert.ok(Math.abs(a - b) <= tol, `${a} is within ${tol} of ${b}`);

/** A page's lines: {text, left (of the first letter), textLeft (of the third), y from the top, font}; its links and thin lines. */
function read(bytes, pageIndex = 0) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const page = doc.loadPage(pageIndex);
    const lines = [];
    let chars;
    page.toStructuredText("preserve-whitespace").walk({
      beginLine() { chars = []; },
      onChar(c, origin, font, size, quad) { chars.push({ c, x: origin[0], y: origin[1], right: quad[2], size, font: font.getName() }); },
      endLine() { if (chars.some((ch) => ch.c.trim())) lines.push({ text: chars.map((ch) => ch.c).join("").trim(), left: chars.find((ch) => ch.c.trim()).x, y: chars[0].y, chars }); },
    });
    const rules = [];
    const add = ([x0, y0, x1, y1], color) => { if (y1 - y0 < 2) rules.push({ x0, x1, y: (y0 + y1) / 2, height: y1 - y0, color: [...color] }); };
    const device = new mupdf.Device({ strokePath(path, stroke, ctm, cs, color) { add(path.getBounds(stroke, ctm), color); }, fillPath(path, evenOdd, ctm, cs, color) { add(path.getBounds(null, ctm), color); } });
    page.run(device, mupdf.Matrix.identity);
    device.close();
    const links = page.getLinks().map((l) => ({ url: l.getURI(), box: l.getBounds() }));
    return { lines: lines.sort((a, b) => a.y - b.y || a.left - b.left), rules, links };
  } finally {
    doc.destroy();
  }
}
const texts = (bytes, page) => read(bytes, page).lines.map((l) => l.text);

/** 600 x 800; each [text, x, y, options] is drawn in 12 pt Helvetica. */
async function page(items, draw) {
  const doc = await PDFDocument.create();
  const p = doc.addPage([600, 800]);
  const fonts = { plain: await doc.embedFont(StandardFonts.Helvetica), times: await doc.embedFont(StandardFonts.TimesRoman) };
  for (const [text, x, y, { font = "plain", ...rest } = {}] of items) p.drawText(text, { x, y, size: 12, font: fonts[font], ...rest });
  await draw?.(p, doc);
  return doc.save();
}
/** A numbered list with hanging text, drawn marker and text apart as Word does. */
const item = (n, text, y) => [[`${n}. `, 72, y], [text, 90, y]];
const LIST = [["Before the list there is a line of text that shows how wide this page is, up to its right margin", 72, 740], ...item(1, "First thing", 700), ...item(2, "Second thing", 684), ...item(3, "Third thing", 668), ["After the list", 72, 630]];

test("list markers are read and counted on", () => {
  assert.deepEqual([markerOf("3.  Third"), markerOf("b) x"), markerOf("• dot"), markerOf("iv. four"), markerOf("Hello there")].map((m) => m && [m.kind, m.value, m.length]),
    [["number", 3, 4], ["letter", 2, 3], ["bullet", null, 2], ["roman", 4, 4], null]);
  assert.equal(labelFor(markerOf("9. x"), 10), "10.");
  assert.equal(labelFor(markerOf("b) x"), 3), "c)");
  assert.equal(labelFor(markerOf("III. x"), 4), "IV.");
  assert.equal(labelFor(markerOf("• x"), 4), "•");
  assert.deepEqual([markerOf("(3) Third"), markerOf("(e)  x"), markerOf("(IV) four"), markerOf("(see) it"), markerOf("(2026) x")].map((m) => m && [m.kind, m.value, m.length]),
    [["number", 3, 4], ["letter", 5, 5], ["roman", 4, 5], null, null]);
  assert.deepEqual([labelFor(markerOf("(b) x"), 3), labelFor(markerOf("(9) x"), 10), labelFor(markerOf("(iii) x"), 4)], ["(c)", "(10)", "(iv)"]);
  assert.deepEqual(relabel([{ text: "1", style: 0 }, { text: "0. Ten", style: 1 }], "11."), [{ text: "11.", style: 0 }, { text: " Ten", style: 1 }]);
});

test("a new list item starts where the others do, and what's below moves down", async () => {
  const bytes = await page(LIST);
  const para = findParagraph(bytes, 0, [95, 686]);
  assert.equal(para.text.replace(/ +/, " "), "2. Second thing");
  near(para.layout.itemLeft, 90);

  const result = await replaceParagraphs(bytes, [para], [[{ runs: para.runs }, { runs: [{ text: "3. A new one that is long enough to run over the end of the line and so shows where the second line of an item starts on the page", style: 0 }] }]]);

  const { lines } = read(result.bytes);
  assert.deepEqual(lines.map((l) => l.text.replace(/ +/g, " ").slice(0, 12)), ["Before the l", "1. First thi", "2. Second th", "3. A new one", lines[4].text.slice(0, 12), "4. Third thi", "After the li"]);
  near(lines[3].y - lines[2].y, 16);
  near(lines[3].chars.find((c) => c.c === "A").x, 90);
  near(lines[4].left, 90); // it hangs
  near(lines[5].left, 72);
  near(lines[5].chars.find((c) => c.c === "T").x, 90);
  near(lines[6].y - lines[5].y, 38); // the gap after the list stays
});

test("an item marked in brackets has its text hanging, and text that goes on with a number in brackets stays one", async () => {
  const hung = (label, lines, y) => lines.map((text, i) => [i ? text : `${label} ${text}`, i ? 88.67 : 72, y - i * 14]);
  const bytes = await page([["Answer all of these questions in the space that is left on this page, in your own words:", 72, 740], ["Which of them is it, and why is that so?", 72, 726],
    ...hung("(a)", ["Say what this is, in as many words as it takes to fill the whole width of the page,", "and why."], 700), ...hung("(b)", ["Say what that is."], 660),
    ["When that is put into the first of them it comes out just as well as it did before, so with", 72, 600], ["(3) it follows that both are the same.", 72, 586]]);
  const paras = paragraphsOn(bytes, 0);
  const starting = (text) => paras.find((p) => p.text.startsWith(text));
  assert.deepEqual([starting("(a)").lineCount, starting("(b)").lineCount, starting("When").lineCount], [2, 1, 2]);
  assert.equal(findParagraph(bytes, 0, [120, 588]).lineCount, 2, "also when that line is clicked");
  const { bytes: longer } = await replaceParagraph(bytes, starting("(b)"), "(b) Say what that is, and then say it again in as many words as it takes to fill one line and more.", { allowOverflow: false });
  const now = read(longer).lines;
  const second = now[now.findIndex((l) => l.text.startsWith("(b)")) + 1];
  near(second.left, now.find((l) => l.text.startsWith("(b)")).chars[4].x);
});

test("deleting an item closes the gap and the later numbers count back, over the page's end too", async () => {
  const doc = await PDFDocument.load(await page(LIST));
  const second = await PDFDocument.load(await page([...item(4, "Fourth thing", 700), ...item(5, "Fifth thing", 684), ["1. ", 72, 600], ["Another list", 90, 600]]));
  doc.addPage((await doc.copyPages(second, [0]))[0]);
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [95, 686]);

  const result = await replaceParagraphs(bytes, [para], [[]]);

  const plain = (page) => texts(result.bytes, page).map((t) => t.replace(/ +/g, " "));
  assert.deepEqual(plain(0), [LIST[0][0], "1. First thing", "2. Third thing", "After the list"]);
  assert.deepEqual(plain(1), ["3. Fourth thing", "4. Fifth thing", "1. Another list"]);
  const { lines } = read(result.bytes);
  near(lines[2].y - lines[1].y, 16);
  near(lines[3].y - lines[2].y, 38);
});

test("another number of digits keeps the text in line", async () => {
  const bytes = await page([...item(9, "Ninth", 700), ...item(10, "Tenth", 684)]);
  const para = findParagraph(bytes, 0, [95, 702]);

  const result = await replaceParagraphs(bytes, [para], [[{ runs: para.runs }, { runs: [{ text: "10. Extra", style: 0 }] }]]);

  const { lines } = read(result.bytes);
  assert.deepEqual(lines.map((l) => l.text.replace(/ +/g, " ")), ["9. Ninth", "10. Extra", "11. Tenth"]);
  near(lines[1].chars.find((c) => c.c === "E").x, 90.5, 1.5);
  near(lines[2].chars.find((c) => c.c === "T").x, 90.5, 1.5);
});

test("several paragraphs are restyled, deleted and joined together", async () => {
  const bytes = await page([["One first paragraph", 72, 740], ["Two in another font", 72, 710, { font: "times" }], ["Three stays", 72, 680], ["Four goes", 72, 650], ["Five at the end", 72, 620], ["Other column", 400, 710]]);
  const all = paragraphsOn(bytes, 0);
  const index = (t) => all.findIndex((p) => p.text.startsWith(t));
  assert.deepEqual(between(all, index("Four"), index("One")).map((p) => p.text.split(" ")[0]), ["One", "Two", "Three", "Four"]);
  const paras = withSharedStyles(between(all, index("One"), index("Four")));

  // One takes Two's words in Two's font; Two and Four go; Three gets bold
  const result = await replaceParagraphs(bytes, paras, [
    [{ runs: [...paras[0].runs, { ...paras[1].runs[0], text: " and two" }] }], [], [{ runs: paras[2].runs.map((r) => ({ ...r, bold: true })) }], []]);

  const { lines } = read(result.bytes);
  assert.deepEqual(lines.map((l) => l.text).sort(), ["Five at the end", "One first paragraph and two", "Other column", "Three stays"]);
  const one = lines.find((l) => l.text.startsWith("One"));
  assert.match(one.chars.at(-1).font, /Times/);
  assert.match(one.chars[0].font, /Helvetica/);
  assert.match(lines.find((l) => l.text.startsWith("Three")).chars[0].font, /Helvetica-Bold/);
});

test("line spacing changes the lines and what follows", async () => {
  const bytes = await page([["A paragraph whose first line reaches all the way across the page to its right side,", 72, 740], ["then a second line of it.", 72, 726], ["Below", 72, 690]]);
  const para = findParagraph(bytes, 0, [80, 743]);
  assert.equal(para.lineCount, 2);

  const result = await replaceParagraph(bytes, para, para.runs, { leading: 2 });

  const [a, b, c] = read(result.bytes).lines;
  near(b.y - a.y, 24);
  near(c.y - b.y, 36 + 10); // the second line is taller too
});

test("a strikethrough is drawn, read back, and taken off again", async () => {
  const bytes = await page([["Some words here", 72, 740], ["Below", 72, 700]]);
  const para = findParagraph(bytes, 0, [80, 743]);
  const struck = (await replaceParagraph(bytes, para, [{ text: "Some ", style: 0 }, { text: "words", style: 0, strike: true, underline: true }, { text: " here", style: 0 }])).bytes;

  const { rules, lines } = read(struck);
  assert.equal(rules.length, 2);
  const word = lines[0].chars.slice(5, 10);
  for (const r of rules) { near(r.x0, word[0].x); near(r.x1, word.at(-1).right); }
  near(Math.min(...rules.map((r) => r.y)), 60 - 12 * 0.28, 0.2);

  const again = findParagraph(struck, 0, [80, 743]);
  assert.deepEqual(again.runs.map((r) => [r.text, Boolean(again.styles[r.style].underline), Boolean(again.styles[r.style].strike)]), [["Some ", false, false], ["words", true, true], [" here", false, false]]);

  const kept = read((await replaceParagraph(struck, again, [{ text: "So: ", style: again.runs[0].style }, ...again.runs])).bytes);
  assert.equal(kept.rules.length, 2); // they moved along
  near(kept.rules[0].x0, kept.lines[0].chars.find((c, i, all) => all.slice(i, i + 5).map((x) => x.c).join("") === "words").x);

  const off = await replaceParagraph(struck, again, again.runs.map((r) => ({ ...r, strike: false, underline: false })));
  assert.equal(read(off.bytes).rules.length, 0);
});

test("a table's rule or a heading's separator isn't an underline", async () => {
  const bytes = await page([["Heading", 72, 740], ["Below", 72, 700]], (p) => p.drawLine({ start: { x: 72, y: 736 }, end: { x: 500, y: 736 }, thickness: 1, color: rgb(1, 0, 0) }));
  const para = findParagraph(bytes, 0, [80, 743]);
  assert.equal(para.removeMarks.length, 0);
  assert.equal(read((await replaceParagraph(bytes, para, "Title")).bytes).rules.length, 1);
});

test("links are added, changed and removed", async () => {
  const bytes = await page([["See the manual or the site for more", 72, 740], ["Below", 72, 700]], (p, doc) => {
    const link = (rect, uri) => doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: rect, Border: [0, 0, 0], A: { S: "URI", URI: PDFString.of(uri) } }));
    p.node.set(PDFName.of("Annots"), doc.context.obj([link([72 + 47, 736, 72 + 88, 750], "https://old.example/manual")]));
  });
  const para = findParagraph(bytes, 0, [80, 743]);
  assert.deepEqual(para.links.map((l) => [para.text.slice(...l.range), l.url]), [["manual", "https://old.example/manual"]]);
  const parts = (link) => [{ text: "See the ", style: 0 }, { text: "manual", style: 0, link }, { text: " or the ", style: 0 }, { text: "site", style: 0, link: { url: "example.com/a b?q=%23é" } }, { text: " for more", style: 0 }];

  const added = read((await replaceParagraph(bytes, para, parts({ keep: 0 }), { links: true })).bytes);
  assert.deepEqual(added.links.map((l) => l.url).sort(), ["https://old.example/manual"]); // an address with a space isn't one
  const withSite = (await replaceParagraph(bytes, para, parts({ keep: 0 }).map((r) => (r.link?.url ? { ...r, link: { url: "example.com/a?q=%23é" } } : r)), { links: true })).bytes;
  const both = read(withSite);
  assert.deepEqual(both.links.map((l) => l.url).sort(), ["https://example.com/a?q=%23%C3%A9", "https://old.example/manual"]);
  const site = both.links.find((l) => l.url.includes("example.com/a"));
  const word = both.lines[0].chars.slice(22, 26);
  assert.equal(word.map((c) => c.c).join(""), "site");
  near(site.box[0], word[0].x);
  near(site.box[2], word.at(-1).right);

  const removed = read((await replaceParagraph(bytes, para, para.runs, { links: true })).bytes);
  assert.equal(removed.links.length, 0);
  const followed = read((await replaceParagraph(bytes, para, para.runs)).bytes);
  assert.equal(followed.links.length, 1);
});

test("only addresses that are safe to open become links", () => {
  assert.equal(linkTo(" example.com "), "https://example.com");
  assert.equal(linkTo("me@example.com"), "mailto:me@example.com");
  assert.equal(linkTo("https://a.b/c"), "https://a.b/c");
  for (const bad of ["javascript:alert(1)", "file:///c:/x", "data:text/html,x", "hello", "a b.com", ""]) assert.equal(linkTo(bad), null, bad);
});

test("text split into two paragraphs keeps the unchanged lines and the indent", async () => {
  const bytes = await page([["First line of a paragraph with an indent that reaches the page's far right side,", 78, 740], ["second line of it. Then more words that fill this line up to its right end as well,", 72, 726], ["and an end.", 72, 712]]);
  const para = findParagraph(bytes, 0, [100, 743]);
  assert.equal(para.lineCount, 3);
  const at = para.text.indexOf("Then");
  const result = await replaceParagraph(bytes, para, `${para.text.slice(0, at).trim()}${NEW_PARAGRAPH}${para.text.slice(at)}`);
  const { lines } = read(result.bytes);
  assert.deepEqual(lines.map((l) => Math.round(l.left)), [78, 72, 78]);
  assert.match(lines[2].text, /^Then/);
});

test("bold where the document has no bold of that font falls back to a standard one", async () => {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const own = await doc.embedFont(readFileSync("node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf"), { subset: true });
  doc.addPage([600, 800]).drawText("Only plain letters here", { x: 72, y: 740, size: 12, font: own });
  const bytes = await doc.save();
  const para = findParagraph(bytes, 0, [80, 743]);

  for (const change of [{ bold: true }, { bold: true, family: "Courier" }]) {
    const result = await replaceParagraph(bytes, para, para.runs.map((r) => ({ ...r, ...change })));
    assert.match(read(result.bytes).lines[0].chars[0].font, change.family ? /Courier-Bold/ : /Helvetica-Bold/);
  }
});

test("words joined to another paragraph keep their font, and a symbol no bold font has stays as it was", async () => {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const own = await doc.embedFont(readFileSync("node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf"), { subset: true });
  const p = doc.addPage([600, 800]);
  p.drawText("First of two", { x: 72, y: 740, size: 12, font: await doc.embedFont(StandardFonts.TimesRoman) });
  p.drawText("Ω Second of two", { x: 72, y: 700, size: 12, font: own });
  const bytes = await doc.save();
  const paras = withSharedStyles(paragraphsOn(bytes, 0));
  assert.deepEqual(paras.map((q) => q.text), ["First of two", "Ω Second of two"]);

  const joined = await replaceParagraphs(bytes, paras, [[{ runs: [...paras[0].runs, { ...paras[0].runs[0], text: " " }, ...paras[1].runs] }], []]);
  assert.equal(joined.usedOwnFont, true);
  assert.deepEqual(joined.fallbackChars, []);
  const { lines } = read(joined.bytes);
  assert.equal(lines.map((l) => l.text).join(" "), "First of two Ω Second of two");

  const bold = await replaceParagraphs(bytes, [paras[1]], [[{ runs: paras[1].runs.map((r) => ({ ...r, bold: true })) }]]);
  const chars = read(bold.bytes).lines.find((l) => l.text.includes("Second")).chars;
  assert.match(chars.find((c) => c.c === "S").font, /Helvetica-Bold/);
  assert.match(chars.find((c) => c.c === "Ω").font, /Liberation/);
});

test("adding an item renumbers its own list only, not another one that's open too", async () => {
  const bytes = await page([["1. Alpha", 72, 740], ["a) sub one", 100, 724], ["b) sub two", 100, 708], ["2. Beta", 72, 692], ["3. Gamma", 72, 676]]);
  const paras = withSharedStyles(paragraphsOn(bytes, 0).slice(0, 2));
  assert.deepEqual(paras.map((p) => p.text), ["1. Alpha", "a) sub one"]);
  const result = await replaceParagraphs(bytes, paras, [[{ runs: paras[0].runs }, { runs: [{ text: "2. Inserted", style: 0 }] }], null]);
  assert.deepEqual(read(result.bytes).lines.map((l) => l.text), ["1. Alpha", "2. Inserted", "a) sub one", "b) sub two", "3. Beta", "4. Gamma"]);
});

test("an item deleted inside a box closes the box up, and what's below it follows", async () => {
  const box = (p) => p.drawRectangle({ x: 60, y: 690, width: 460, height: 70, color: rgb(0.9, 0.95, 1), borderColor: rgb(0, 0, 0.5), borderWidth: 1 });
  const bytes = await page([["- first item", 72, 740], ["- second item", 72, 722], ["- third item", 72, 704], ["Under the box", 72, 670]], box);
  const second = paragraphsOn(bytes, 0).find((p) => p.text.includes("second"));
  const result = await replaceParagraphs(bytes, [second], [[]]);
  const [first, third, under] = read(result.bytes).lines;
  assert.deepEqual([first.text, third.text, under.text], ["- first item", "- third item", "Under the box"]);
  near(third.y - first.y, 18, 1);
  near(under.y - third.y, 34, 1);
  // the box: its colour ends as far under the last item as before, and nothing of it is left lower
  const doc = mupdf.Document.openDocument(result.bytes, "application/pdf");
  const pixmap = doc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
  const isPaper = (y) => pixmap.getPixels().slice(Math.round(y) * pixmap.getStride() + 400 * 3, Math.round(y) * pixmap.getStride() + 400 * 3 + 3).every((v) => v === 255);
  const height = pixmap.getHeight();
  const filled = Array.from({ length: height }, (_, y) => y).filter((y) => !isPaper(y));
  doc.destroy();
  near(filled.length, 71 - 18, 2);
  assert.equal(filled.at(-1) - filled[0] + 1, filled.length); // one box, without a gap or a second edge below it
});

test("a tag beside a heading that grows leaves the heading's number whole", async () => {
  const bytes = await page([["3", 64, 740, { size: 16 }], ["Heading of the part", 160, 740, { size: 20 }], ["TAG", 480, 742, { size: 8 }], ["Text below it that runs over nearly the whole width of the page, past where the tag above it starts", 70, 721, { size: 11 }], ["i", 30, 660]]);
  const tag = paragraphsOn(bytes, 0).find((p) => p.text === "TAG");
  const { bytes: out } = await replaceParagraph(bytes, tag, "TAG and a few more words that will not fit there on one line of it");
  const text = read(out).lines.map((l) => l.text).join(" ");
  for (const word of ["3", "Heading of the part", "Text below it"]) assert.ok(text.includes(word), `${word} is in ${text}`);
});

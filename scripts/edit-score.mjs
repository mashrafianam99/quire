// How invisible is a text edit? Rewrites paragraphs with their own unchanged text and compares the
// page's pixels before and after: 0% = nothing moved, 100%+ = the letters landed somewhere else.
// With --round-trip it adds a sentence, then edits that away again: everything must return to its place.
//   node scripts/edit-score.mjs file.pdf [more.pdf …] [--pages 5] [--per-page 6] [--seconds 50]
// `--engine path/to/textedit-pdf.js` scores another version of the code, for a before/after.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import * as mupdf from "mupdf";

const SCALE = 2;          // pixels per point
const MARGIN = 4;         // pt around the paragraph that are compared too
const INVISIBLE = 0.05;   // up to 5% of the ink changed (anti-aliasing) counts as invisible
const MIN_LETTERS = 3;
const UNTOUCHED = 0.002;  // the rest of the page may differ by this share of its ink (rounding)

/** The page as grey pixels, and a point inside each of its lines (PDF user space). */
export function look(bytes, pageIndex, { withLines = false } = {}) {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  try {
    const page = doc.loadPage(pageIndex);
    const pix = page.toPixmap(mupdf.Matrix.scale(SCALE, SCALE), mupdf.ColorSpace.DeviceGray, false);
    const view = { w: pix.getWidth(), h: pix.getHeight(), x: pix.getX(), y: pix.getY(), stride: pix.getStride(), px: pix.getPixels().slice() };
    pix.destroy();
    if (!withLines) return view;
    const toPage = page.getTransform();
    const points = [];
    let line;
    page.toStructuredText("preserve-whitespace").walk({
      beginLine() { line = []; },
      onChar(c, origin, font, size, q) { if (c.trim()) line.push([(q[0] + q[6]) / 2, (q[1] + q[7]) / 2]); },
      endLine() { if (line.length >= MIN_LETTERS) points.push(line[line.length >> 1]); },
    });
    const inv = mupdf.Matrix.invert(toPage);
    return { ...view, toPage, points: points.map(([x, y]) => [x * inv[0] + y * inv[2] + inv[4], x * inv[1] + y * inv[3] + inv[5]]) };
  } finally {
    doc.destroy();
  }
}

/** The ink inside a page-space rect, and how much of it differs: {ink, changed}. */
export function inkChange(a, b, [x0, y0, x1, y1]) {
  const from = (v, origin) => Math.max(0, Math.floor((v - MARGIN) * SCALE) - origin);
  const to = (v, origin, max) => Math.min(max, Math.ceil((v + MARGIN) * SCALE) - origin);
  const [left, right, top, bottom] = [from(x0, a.x), to(x1, a.x, a.w), from(y0, a.y), to(y1, a.y, a.h)];
  const counts = new Uint32Array(256);
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) counts[a.px[y * a.stride + x]]++;
  const paper = counts.indexOf(Math.max(...counts)); // the commonest grey is the background
  let ink = 0, changed = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = y * a.stride + x;
      ink += Math.abs(a.px[i] - paper);
      changed += Math.abs(a.px[i] - b.px[i]);
    }
  }
  return { ink, changed };
}

const SENTENCE = " and some more words that are not here to stay";

/** The runs with a sentence put in after the first word. */
function withSentence([first, ...rest]) {
  const at = first.text.search(/\S(?=\s|$)/) + 1;
  return [{ ...first, text: first.text.slice(0, at) + SENTENCE + first.text.slice(at) }, ...rest];
}

/** The runs with that sentence cut out again, wherever its letters ended up. */
function withoutSentence(runs) {
  const from = runs.map((r) => r.text).join("").indexOf(SENTENCE);
  if (from === -1) throw new Error("The added sentence can't be found again");
  let at = 0;
  return runs.map((r) => {
    const start = at;
    at += r.text.length;
    return { ...r, text: [...r.text].filter((_, i) => start + i < from || start + i >= from + SENTENCE.length).join("") };
  });
}

/** A point in the paragraph's first letters (PDF user space). */
function startOf({ layout, toUser: m, size }) {
  const [x, y] = [layout.firstPage[0] + size / 5, layout.firstPage[1] - size / 4];
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    pages: { type: "string", default: "5" }, "per-page": { type: "string", default: "6" },
    seconds: { type: "string", default: "50" }, engine: { type: "string" }, verbose: { type: "boolean" }, "round-trip": { type: "boolean" } } });
  if (!positionals.length) throw new Error("Give one or more PDF files.");
  const { findParagraph, replaceParagraph } = await import(values.engine ? pathToFileURL(values.engine) : "../src/textedit-pdf.js");
  const stopAt = performance.now() + Number(values.seconds) * 1000;
  const scores = [];
  const errors = {};
  let ownFont = 0, files = 0, damaged = 0;
  for (const [n, file] of positionals.entries()) {
    if (performance.now() > stopAt) break;
    const bytes = new Uint8Array(readFileSync(file));
    let count;
    try {
      const doc = mupdf.Document.openDocument(bytes, "application/pdf");
      count = doc.needsPassword() ? 0 : doc.countPages();
      doc.destroy();
    } catch { continue; } // not a readable PDF: nothing to score
    files++;
    const pages = Math.min(count, Number(values.pages));
    for (let p = 0; p < pages && performance.now() < stopAt; p++) {
      const pageIndex = Math.floor((p * count) / pages);
      let before;
      try { before = look(bytes, pageIndex, { withLines: true }); } catch { continue; } // a page MuPDF can't draw
      const take = Math.min(before.points.length, Number(values["per-page"]));
      for (let k = 0; k < take && performance.now() < stopAt; k++) {
        try {
          const point = before.points[Math.floor((k * before.points.length) / take)];
          const para = findParagraph(bytes, pageIndex, point);
          if (!para) continue;
          let result;
          if (values["round-trip"]) {
            const longer = await replaceParagraph(bytes, para, withSentence(para.runs));
            if (longer.newPage !== null) continue; // editing back doesn't take the new page away
            const again = findParagraph(longer.bytes, pageIndex, startOf(para));
            result = await replaceParagraph(longer.bytes, again, withoutSentence(again.runs));
          } else {
            result = await replaceParagraph(bytes, para, para.runs);
          }
          const after = look(result.bytes, pageIndex);
          const here = inkChange(before, after, mupdf.Rect.transform(para.rect, before.toPage));
          const page = inkChange(before, after, [-Infinity, -Infinity, Infinity, Infinity]);
          const change = here.ink ? here.changed / here.ink : 0;
          scores.push(change);
          if (page.changed - here.changed > UNTOUCHED * page.ink) {
            damaged++;
            if (values.verbose) console.log(`${n}:${pageIndex + 1} changed the rest of the page: ${para.text.slice(0, 60)}`);
          }
          if (result.usedOwnFont && !result.fallbackChars.length) ownFont++;
          if (values.verbose && change > INVISIBLE) {
            console.log(`${n}:${pageIndex + 1} ${(change * 100).toFixed(0)}% ${para.layout.align ?? ""} ${para.lineCount}->${result.lines} lines, ${para.font.name}: ${para.text.slice(0, 60)}`);
          }
        } catch (e) {
          if (values.verbose) console.log(`${n}:${pageIndex + 1} refused: ${e.message.slice(0, 90)}`);
          const why = e.message.replace(/:.*/s, "");
          errors[why] = (errors[why] ?? 0) + 1;
        }
      }
    }
  }
  scores.sort((a, b) => a - b);
  const pct = (v) => `${(100 * v).toFixed(1)}%`;
  const total = scores.length + Object.values(errors).reduce((a, b) => a + b, 0);
  console.log(JSON.stringify({ files, paragraphs: total, invisible: scores.filter((s) => s <= INVISIBLE).length,
    ownFont, damagedElsewhere: damaged, refused: errors }));
  if (scores.length) {
    console.log(`invisible ${pct(scores.filter((s) => s <= INVISIBLE).length / total)}, own font ${pct(ownFont / total)}, `
      + `median change ${pct(scores[scores.length >> 1])}, mean ${pct(scores.reduce((a, b) => a + b, 0) / scores.length)}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

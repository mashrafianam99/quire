// Links, form fields and notes while text is edited. Removing letters with MuPDF also removes the links over
// them, so a page's annotations are set aside first; afterwards they're put back, moved with what they sit on.
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFString } from "pdf-lib";
import * as mupdf from "mupdf";
import { linkTo } from "./links.js";

const { Matrix, Rect } = mupdf;
const ASIDE = "QuireAnnots"; // where a page's annotations wait while its text is edited
const MARKUP = new Set(["Highlight", "Underline", "StrikeOut", "Squiggly"]);
const LETTER = /[\p{L}\p{N}\p{M}]/u;
const name = (key) => PDFName.of(key);
const POINT_KEYS = ["QuadPoints", "Vertices", "L", "CL"]; // x, y, x, y, ...

/** Set the annotations of page `pageIndex` aside (MuPDF document; before the page is loaded). */
export function setAside(pdf, pageIndex) {
  const page = pdf.findPage(pageIndex);
  const annots = page.get("Annots");
  if (!annots.isArray() || !annots.length) return;
  page.put(ASIDE, annots);
  page.delete("Annots");
}

const numbers = (array) => array.asArray().map((n, i) => array.lookup(i, PDFNumber).asNumber());
const normal = ([a, b, c, d]) => [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
const contains = ([x0, y0, x1, y1], x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
const subtypeOf = (dict) => dict.lookupMaybe(name("Subtype"), PDFName)?.decodeText();

/** Move an annotation by [x, y] (PDF user space); its look moves with its Rect. */
function translate(dict, [x, y]) {
  const { context } = dict;
  const moved = (array) => context.obj(numbers(array).map((n, i) => n + (i % 2 ? y : x)));
  for (const key of ["Rect", ...POINT_KEYS]) {
    const array = dict.lookupMaybe(name(key), PDFArray);
    if (array) dict.set(name(key), moved(array));
  }
  const ink = dict.lookupMaybe(name("InkList"), PDFArray);
  if (ink) dict.set(name("InkList"), context.obj(ink.asArray().map((_, i) => moved(ink.lookup(i, PDFArray)))));
}

/** The boxes (page space) an annotation covers: one per line for a link or highlight that says so, else its Rect. */
function boxesFrom(quads, rect, toPage) {
  if (quads.length < 8) return [Rect.transform(normal(rect), toPage)];
  return Array.from({ length: Math.floor(quads.length / 8) }, (_, i) => {
    const q = quads.slice(i * 8, i * 8 + 8);
    const [xs, ys] = [q.filter((_, k) => k % 2 === 0), q.filter((_, k) => k % 2 === 1)];
    return Rect.transform([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], toPage);
  });
}
const boxesOf = (dict, toPage) => {
  const quads = dict.lookupMaybe(name("QuadPoints"), PDFArray);
  return boxesFrom(quads ? numbers(quads) : [], numbers(dict.lookup(name("Rect"), PDFArray)), toPage);
};

/**
 * Where the old text's [start, end) is in the new text, or null when it's gone. What was typed inside it, or
 * instead of it, belongs to it.
 */
export function rangeAfter(before, after, [start, end]) {
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shorter - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  // whole words count as changed ("here" -> "there")
  const splitsWord = (s, i) => LETTER.test(s[i - 1] ?? "") && LETTER.test(s[i] ?? "");
  while (head && (splitsWord(before, head) || splitsWord(after, head))) head--;
  while (tail && (splitsWord(before, before.length - tail) || splitsWord(after, after.length - tail))) tail--;
  const [changedTo, longer] = [before.length - tail, after.length - before.length];
  if (start > head && end < changedTo) { // text changed on both sides: look for the words themselves
    const words = before.slice(start, end);
    let best = null;
    for (let at = after.indexOf(words, head); at !== -1 && at + words.length <= after.length - tail; at = after.indexOf(words, at + 1)) {
      if (best === null || Math.abs(at - start) < Math.abs(best - start)) best = at;
    }
    return best === null ? null : [best, best + words.length];
  }
  const from = start >= changedTo ? start + longer : start <= head ? start : changedTo + longer;
  const to = end <= head ? end : end >= changedTo ? end + longer : head;
  return to > from && after.slice(from, to).trim() ? [from, to] : null;
}

const isStraight = ({ layout }) => Boolean(layout) && Math.abs(layout.dir[1]) < 0.01 && layout.dir[0] > 0;

/** The letters of the paragraph under `boxes`: {range, first} (`first`: the box and letter it starts with), or null. */
function lettersUnder(boxes, para) {
  const { boxes: letters } = para.original;
  let range = null;
  let first = null;
  letters.forEach((l, i) => {
    if (!l || !para.text[i].trim()) return;
    const box = boxes.find((b) => contains(b, (l[0] + l[2]) / 2, (l[1] + l[3]) / 2));
    if (!box) return;
    first ??= { box, letter: l };
    range = [range?.[0] ?? i, i + 1];
  });
  if (!range) return null;
  // much larger than the words under it: a clickable card or a frame, not these words
  const size = para.size;
  const [x0, y0, x1, y1] = [0, 1, 2, 3].map((k) => (k < 2 ? Math.min : Math.max)(...letters.filter(Boolean).map((l) => l[k])));
  if (boxes.some((b) => b[1] < y0 - size || b[3] > y1 + size || b[0] < x0 - size * 2 || b[2] > x1 + size * 4)) return null;
  return { range, first };
}

/**
 * The links over a paragraph's words (before the page's annotations are set aside; `page` is MuPDF's):
 * [{annot: its place in the page's list, range: the letters it's on, url: null for a place in the document}].
 */
export function linksOver(page, para) {
  const annots = page.getObject().get("Annots");
  if (!isStraight(para) || !annots.isArray()) return [];
  const toPage = Matrix.invert(para.toUser);
  const out = [];
  annots.forEach((annot, i) => {
    const values = (key) => {
      const list = annot.get(key);
      return list.isArray() ? Array.from({ length: list.length }, (_, k) => list.get(k).asNumber()) : [];
    };
    if (!annot.isDictionary() || annot.get("Subtype").asName() !== "Link" || values("Rect").length !== 4) return;
    const words = lettersUnder(boxesFrom(values("QuadPoints"), values("Rect"), toPage), para);
    if (!words) return;
    const action = annot.get("A");
    const uri = action.isDictionary() ? action.get("URI") : null;
    out.push({ annot: Number(i), range: words.range, url: uri?.isString() ? uri.asString() : null });
  });
  return out.sort((a, b) => a.range[0] - b.range[0]);
}

/**
 * Put the annotations of the edited page back.
 * @param {PDFDocument} doc pdf-lib document
 * @param {{page: PDFPage, para: object, text: string,  (only para.toUser is needed when no paragraph was edited)
 *   written: {page: PDFPage, at: number, end: number, line: number, left: number, right: number, baseline: number}[],
 *   movedBy: (box: number[]) => {page: PDFPage, down: number}|null}} edit `written`: every new letter's place
 *   (page space); `movedBy`: where content under `box` (page space) went, null when it stayed, without a page when it's gone; `linkAt`: each letter's
 *   link, {keep: an index into para.links} or {url}, when the edit says so itself (null: links follow their words)
 */
export function putAnnotsBack(doc, { page, para, text, written, movedBy, linkAt = null }) {
  const wanted = linkAt ? linkRanges(linkAt, text) : null;
  returnAnnots(doc, { page, para, text, written, movedBy, wanted });
  for (const { link, range } of wanted ?? []) {
    if (link.url) addLink(doc, { para, text, written }, range, link.url);
  }
}

/** The stretches of text with one link: [{link, range}]. */
function linkRanges(linkAt, text) {
  const out = [];
  const same = (a, b) => a.keep === b.keep && a.url === b.url;
  linkAt.forEach((link, i) => {
    if (!link || !text[i].trim()) return;
    const last = out.at(-1);
    if (last && same(last.link, link) && !linkAt.slice(last.range[1], i).some((l) => !l || !same(l, link))) last.range[1] = i + 1;
    else out.push({ link, range: [i, i + 1] });
  });
  return out;
}

const LINK_REACH = [0.8, 0.25]; // a new link's box reaches this many font sizes above and below the baseline

/** Add a link to `url` over the letters [start, end), one per line. */
function addLink(doc, { para, text, written }, [start, end], url) {
  const target = linkTo(url);
  if (!target) return;
  const letters = written.filter((w) => w.at >= start && w.at < end && text.slice(w.at, w.end).trim());
  const { context } = doc;
  for (const on of Map.groupBy(letters, (w) => w.line).values()) {
    const { page, baseline } = on[0];
    const box = [Math.min(...on.map((w) => w.left)), baseline - para.size * LINK_REACH[0], Math.max(...on.map((w) => w.right)), baseline + para.size * LINK_REACH[1]];
    const annot = context.obj({ Type: "Annot", Subtype: "Link", Rect: Rect.transform(box, para.toUser), Border: [0, 0, 0], F: 4, P: page.ref,
      A: { S: "URI", URI: PDFString.of(target.replace(/[^\x21-\x7e]|[()\\]/gu, percentCoded)) } });
    page.node.addAnnot(context.register(annot));
  }
}
const percentCoded = (c) => [...new TextEncoder().encode(c)].map((b) => `%${b.toString(16).toUpperCase()}`).join("");

/** Take what a field shows on a page, or a field, out of the form, and a field with nothing left to show too. */
function leaveForm(doc, item, dict) {
  const field = dict.lookupMaybe(name("Parent"), PDFDict);
  const list = field ? field.lookupMaybe(name("Kids"), PDFArray) : doc.catalog.lookupMaybe(name("AcroForm"), PDFDict)?.lookupMaybe(name("Fields"), PDFArray);
  const at = list?.indexOf(item) ?? -1;
  if (at === -1) return;
  list.remove(at);
  if (field && !list.size()) leaveForm(doc, dict.get(name("Parent")), field);
}

function returnAnnots(doc, { page, para, text, written, movedBy, wanted }) {
  const aside = page.node.lookupMaybe(name(ASIDE), PDFArray);
  page.node.delete(name(ASIDE));
  if (!aside) return;
  const toPage = Matrix.invert(para.toUser);
  const lists = new Map([[page, []]]);
  const add = (target, item) => { if (!lists.has(target)) lists.set(target, []); lists.get(target).push(item); };
  const sent = new Map(); // annotation ref -> the page it's on now, null when it's gone

  const items = aside.asArray();
  items.forEach((item, i) => {
    const dict = aside.lookupMaybe(i, PDFDict);
    if (!dict || !dict.lookupMaybe(name("Rect"), PDFArray)) return add(page, item);
    const subtype = subtypeOf(dict);
    if (subtype === "Popup") return undefined; // goes where its note goes, below
    const boxes = boxesOf(dict, toPage);
    const words = isStraight(para) && (subtype === "Link" || MARKUP.has(subtype)) ? lettersUnder(boxes, para) : null;
    if (words) {
      const known = wanted ? (para.links ?? []).findIndex((l) => l.annot === i) : -1;
      const ranges = known === -1 ? [rangeAfter(para.text, text, words.range)].filter(Boolean) : wanted.filter((w) => w.link.keep === known).map((w) => w.range);
      const placed = follow(doc, dict, item, words, ranges, { para, text, written, subtype });
      sent.set(item, placed[0]?.page ?? null);
      for (const p of placed) add(p.page, p.item);
      return undefined;
    }
    const all = boxes.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
    const to = movedBy(all);
    if (to?.page === null) {
      sent.set(item, null);
      if (subtype === "Widget") leaveForm(doc, item, dict);
      if (item instanceof PDFRef) doc.context.delete(item);
      return undefined;
    }
    if (to) translate(dict, [para.toUser[2] * to.down, para.toUser[3] * to.down]);
    sent.set(item, to?.page ?? page);
    return add(to?.page ?? page, item);
  });
  items.forEach((item, i) => {
    const dict = aside.lookupMaybe(i, PDFDict);
    if (!dict || subtypeOf(dict) !== "Popup" || !dict.lookupMaybe(name("Rect"), PDFArray)) return;
    const target = sent.get([...sent.keys()].find((ref) => ref === dict.get(name("Parent"))));
    if (target !== null) add(target ?? page, item);
  });
  for (const [target, list] of lists) {
    if (!list.length) continue;
    for (const item of list) doc.context.lookupMaybe(item, PDFDict)?.set(name("P"), target.ref);
    const own = target.node.Annots();
    target.node.set(name("Annots"), doc.context.obj([...(own?.asArray() ?? []), ...list]));
  }
}

/** Put a link or highlight over its words, which are now at `ranges`: [{page, item}], nothing when they're gone. */
function follow(doc, dict, item, { first: { box, letter } }, ranges, { para, text, written, subtype }) {
  const lettersIn = ([start, end]) => written.filter((w) => w.at >= start && w.at < end && text.slice(w.at, w.end).trim());
  const lines = ranges.flatMap((range) => [...Map.groupBy(lettersIn(range), (w) => w.line).values()]).map((on) => ({ page: on[0].page, box: [
    Math.min(...on.map((w) => w.left)) - Math.max(0, letter[0] - box[0]), on[0].baseline + box[1] - letter[4],
    Math.max(...on.map((w) => w.right)) + Math.max(0, letter[0] - box[0]), on[0].baseline + box[3] - letter[4],
  ] }));
  if (!lines.length) return [];
  const toUser = (b) => Rect.transform(b, para.toUser);
  if (lines.length === 1) {
    const rect = toUser(lines[0].box);
    const old = normal(numbers(dict.lookup(name("Rect"), PDFArray)));
    if (lines[0].page === written[0].page && rect.every((v, i) => Math.abs(v - old[i]) < 0.05)) return [{ page: lines[0].page, item }]; // nothing changed
  }
  const { context } = doc;
  if (subtype === "Link") { // one per line, which every reader understands
    return lines.map(({ page, box: b }, i) => {
      const own = i === 0 ? dict : dict.clone(context);
      own.set(name("Rect"), context.obj(toUser(b)));
      own.delete(name("QuadPoints"));
      return { page, item: i === 0 ? item : context.register(own) };
    });
  }
  // a highlight stays one note: its lines on the first page they're on
  const shown = lines.filter((l) => l.page === lines[0].page).map((l) => toUser(l.box));
  dict.set(name("QuadPoints"), context.obj(shown.flatMap(([x0, y0, x1, y1]) => [x0, y1, x1, y1, x0, y0, x1, y0])));
  dict.set(name("Rect"), context.obj([0, 1, 2, 3].map((k) => (k < 2 ? Math.min : Math.max)(...shown.map((r) => r[k])))));
  dict.delete(name("AP")); // drawn for the old place; readers draw it again from the points
  return [{ page: lines[0].page, item }];
}

// ---------- editing one page of a document on its own (find & replace) ----------

const INDEX = "QuireIndex";
const PLACE_KEYS = ["Rect", "InkList", ...POINT_KEYS];

/** Give page `pageIndex` of `single` stand-ins for the annotations of `page`: only their places, so nothing else is copied. */
export function addStandIns(single, pageIndex, page) {
  const annots = page.get("Annots");
  if (!annots.isArray() || !annots.length) return;
  const list = single.newArray();
  annots.forEach((annot, i) => {
    if (!annot.isDictionary() || !annot.get("Rect").isArray()) return;
    const stand = single.newDictionary();
    stand.put("Type", single.newName("Annot"));
    stand.put("Subtype", single.newName(annot.get("Subtype").asName()));
    stand.put(INDEX, single.newInteger(Number(i)));
    for (const key of PLACE_KEYS) if (annot.get(key).isArray()) stand.put(key, single.graftObject(annot.get(key)));
    list.push(single.addObject(stand));
  });
  single.findPage(pageIndex).put("Annots", list);
}

/**
 * Give the real annotations the places their stand-ins ended up at. `pages` are the edited pages:
 * [{page, edited}], the first being the page the annotations are on.
 */
export function takePlaces(pdf, map, pages) {
  const annots = pages[0].page.get("Annots");
  if (!annots.isArray() || !annots.length) return;
  const real = [];
  annots.forEach((annot) => { real.push(annot); });
  const used = new Set();
  const lists = pages.map(({ edited }, n) => {
    const list = pdf.newArray();
    // one that got no stand-in stays
    if (n === 0) for (const annot of real) if (!annot.isDictionary() || !annot.get("Rect").isArray()) list.push(annot);
    const stands = edited.get("Annots");
    if (stands.isArray()) {
      stands.forEach((stand) => {
        const i = stand.get(INDEX);
        if (!i.isInteger()) return;
        let annot = real[i.asNumber()];
        if (used.has(i.asNumber())) { // a link that now runs over several lines
          const copy = pdf.newDictionary();
          annot.forEach((value, key) => { copy.put(key, value); });
          annot = pdf.addObject(copy);
        }
        used.add(i.asNumber());
        const width = (d) => d.get("Rect", 2).asNumber() - d.get("Rect", 0).asNumber();
        if (MARKUP.has(annot.get("Subtype").asName()) && Math.abs(width(annot) - width(stand)) > 0.05) annot.delete("AP");
        for (const key of PLACE_KEYS) {
          if (stand.get(key).isArray()) annot.put(key, map.graftObject(stand.get(key)));
          else annot.delete(key);
        }
        annot.put("P", pages[n].page);
        list.push(annot);
      });
    }
    return list;
  });
  lists.forEach((list, n) => { if (n === 0 || list.length) pages[n].page.put("Annots", list); });
}

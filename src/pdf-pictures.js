// Pictures on a page: find the one under a point, then move, resize, replace or delete it. The page's drawing
// instructions are read for where each picture is drawn; a changed one is drawn again at the same place in them, so
// what lay over or under it still does, with its own crop and transparency. Only that one instruction changes.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFStream, decodePDFRawStream } from "pdf-lib";
import { imagesToPdf } from "./image-to-pdf.js";
import { openPdf } from "./textedit-read.js";

const BACKGROUND_SHARE = 0.8; // a picture over this much of the page is its background, or a scan
const MAX_DEPTH = 12;         // of forms drawn inside forms
const TOLERANCE = 0.5;        // pt

const multiply = ([a, b, c, d, e, f], [A, B, C, D, E, F]) =>
  [a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D, e * A + f * C + E, e * B + f * D + F];
const apply = ([a, b, c, d, e, f], x, y) => [x * a + y * c + e, x * b + y * d + f];
function invert([a, b, c, d, e, f]) {
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}
const isFlat = ([a, b, c, d]) => Math.abs(a * d - b * c) < 1e-9;
const boxOf = (points) => [0, 1].map((i) => Math.min(...points.map((p) => p[i])))
  .concat([0, 1].map((i) => Math.max(...points.map((p) => p[i]))));
const corners = ([x0, y0, x1, y1]) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const mapBox = (m, box) => boxOf(corners(box).map(([x, y]) => apply(m, x, y)));
const overlap = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const contains = (a, b) => a[0] <= b[0] + TOLERANCE && a[1] <= b[1] + TOLERANCE && a[2] >= b[2] - TOLERANCE && a[3] >= b[3] - TOLERANCE;
const area = ([x0, y0, x1, y1]) => Math.max(0, x1 - x0) * Math.max(0, y1 - y0);

// ---------- reading drawing instructions ----------

const SPACE = /(?:[\0\t\n\f\r ]+|%[^\r\n]*)+/y;
const WORD = /\/?[^\0\t\n\f\r ()<>[\]{}/%]*/y;
const INLINE_END = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g;

/** The end of the string "(...)" starting at `i`. */
function stringEnd(s, i) {
  for (let depth = 0; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i + 1;
  }
  return s.length;
}

/** Every instruction: its name, operands (as written) and [start, end) in the text. */
export function* operators(s) {
  let args = [];
  let start = -1;
  for (let i = 0; i < s.length;) {
    SPACE.lastIndex = i;
    if (SPACE.test(s)) { i = SPACE.lastIndex; continue; }
    let end;
    if (s[i] === "(") end = stringEnd(s, i);
    else if (s[i] === "<" && s[i + 1] !== "<") end = (s.indexOf(">", i) + 1) || s.length;
    else if ("<>".includes(s[i])) end = i + 2;
    else if ("[]{})".includes(s[i])) end = i + 1;
    else { WORD.lastIndex = i; WORD.test(s); end = WORD.lastIndex; }
    const token = s.slice(i, end);
    if (start < 0) start = i;
    i = end;
    if (!/^[A-Za-z'"]/.test(token) || /^(true|false|null)$/.test(token)) { args.push(token); continue; }
    if (token === "ID") { // an inline picture's data runs to its EI
      INLINE_END.lastIndex = i;
      i = INLINE_END.test(s) ? INLINE_END.lastIndex : s.length;
    }
    yield { name: token, args, start, end: i };
    args = [];
    start = -1;
  }
}

const latin1 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
};
const toBytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function textOf(contents) {
  const streams = contents instanceof PDFArray ? contents.asArray().map((_, i) => contents.lookup(i)) : [contents];
  return streams.filter((s) => s instanceof PDFRawStream).map((s) => latin1(decodePDFRawStream(s).decode())).join("\n");
}
const numbers = (array) => (array instanceof PDFArray ? array.asArray().map((_, i) => array.lookup(i, PDFNumber).asNumber()) : null);
const entry = (resources, kind, name) => resources?.lookupMaybe(PDFName.of(kind), PDFDict)?.get(PDFName.of(name));
const decodeName = (token) => token.slice(1).replace(/#([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

/**
 * Every picture the page draws, in drawing order. `chain` is the page's instructions and those of the forms the picture
 * is nested in; `frames` are the places in them (outermost first) where it could be drawn, each with the transform and
 * clip box there; `crops` are the clip paths that cut into it.
 */
function picturesOf(doc, page) {
  const pictures = [];
  const { x, y, width, height } = page.getMediaBox();
  const bounds = [x, y, x + width, y + height];

  const scan = (chain, state, outer) => {
    const index = chain.length - 1;
    const { text, resources } = chain[index];
    const open = []; // the states saved by q, and where each is back after its Q
    let now = state;
    let path = null;
    let clipping = null;
    const frame = (at, pos) => ({ stream: index, pos, ctm: at.ctm, clip: at.clip, looks: at.looks.length });
    for (const { name, args, start, end } of operators(text)) {
      const values = args.map(Number);
      if (name === "q") open.push({ state: now, frame: frame(now, null) });
      else if (name === "Q") {
        const last = open.pop();
        if (last) { now = last.state; last.frame.pos = end; }
      } else if (name === "cm") now = { ...now, ctm: multiply(values, now.ctm) };
      else if (name === "gs") now = { ...now, looks: [...now.looks, entry(resources, "ExtGState", decodeName(args.at(-1) ?? "/"))].filter(Boolean) };
      else if (/^(m|l|c|v|y|re|h)$/.test(name)) {
        path ??= { start, points: [] };
        const at = name === "re" ? corners([values[0], values[1], values[0] + values[2], values[1] + values[3]])
          : Array.from({ length: values.length >> 1 }, (_, i) => [values[2 * i], values[2 * i + 1]]);
        const { ctm } = now;
        path.points.push(...at.map(([px, py]) => apply(ctm, px, py)));
      } else if (name === "W" || name === "W*") clipping = { name, end: start };
      else if (/^(n|S|s|f|F|f\*|B|B\*|b|b\*)$/.test(name)) {
        if (clipping && path?.points.length) {
          const box = boxOf(path.points);
          const crop = { box, ctm: now.ctm, source: `${text.slice(path.start, clipping.end)} ${clipping.name} n` };
          now = { ...now, clip: overlap(now.clip, box), crops: [...now.crops, crop] };
        }
        path = null;
        clipping = null;
      } else if (name === "Do") {
        const key = decodeName(args.at(-1) ?? "/");
        const ref = entry(resources, "XObject", key);
        const object = ref && doc.context.lookup(ref);
        if (!(object instanceof PDFStream)) continue;
        const kind = object.dict.lookup(PDFName.of("Subtype"));
        const saved = open.map((o) => o.frame);
        if (kind === PDFName.of("Image")) {
          if (String(object.dict.lookup(PDFName.of("ImageMask"))) === "true" || isFlat(now.ctm)) continue;
          const whole = mapBox(now.ctm, [0, 0, 1, 1]);
          const box = overlap(now.clip, whole);
          if (!(box[2] > box[0] && box[3] > box[1])) continue;
          pictures.push({
            ref, box, chain, key, ctm: now.ctm, looks: now.looks, range: [start, end],
            crops: now.crops.filter((c) => !contains(c.box, whole)),
            frames: [...outer, ...saved, frame(now, start)],
            isBackground: area(box) > area(bounds) * BACKGROUND_SHARE,
          });
        } else if (kind === PDFName.of("Form") && chain.length < MAX_DEPTH && object instanceof PDFRawStream) {
          const matrix = numbers(object.dict.lookup(PDFName.of("Matrix"))) ?? [1, 0, 0, 1, 0, 0];
          const ctm = multiply(matrix, now.ctm);
          const bbox = numbers(object.dict.lookup(PDFName.of("BBox")));
          const box = bbox ? mapBox(ctm, bbox) : now.clip;
          const crop = bbox && { box, ctm, source: `${bbox[0]} ${bbox[1]} ${bbox[2] - bbox[0]} ${bbox[3] - bbox[1]} re W n` };
          const own = object.dict.lookupMaybe(PDFName.of("Resources"), PDFDict) ?? resources;
          scan([...chain, { text: textOf(object), resources: own, form: object, ref, range: [start, end] }],
            { ...now, ctm, clip: overlap(now.clip, box), crops: crop ? [...now.crops, crop] : now.crops },
            [...outer, ...saved, frame(now, end)]);
        }
      }
    }
  };

  const contents = page.node.Contents();
  if (contents) {
    scan([{ text: textOf(contents), resources: page.node.Resources() }], { ctm: [1, 0, 0, 1, 0, 0], clip: bounds, crops: [], looks: [] }, []);
  }
  return pictures;
}

const summary = ({ box, isBackground }, order, pageIndex) => ({ pageIndex, order, box, isBackground });

/** The topmost picture at `point` ([x, y] in PDF user space), or null: {pageIndex, order, box: [x0, y0, x1, y1]}. */
export async function findPicture(bytes, pageIndex, [px, py]) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  return picturesOf(doc, doc.getPage(pageIndex)).map((p, i) => summary(p, i, pageIndex))
    .findLast(({ box: [x0, y0, x1, y1] }) => px >= x0 && px <= x1 && py >= y0 && py <= y1) ?? null;
}

// ---------- changing one ----------

const LINK_SLACK = 3; // pt

/** Links on the picture go where it goes. */
function moveLinks(page, box, change) {
  const annots = page.node.Annots();
  if (!annots) return;
  for (const ref of [...annots.asArray()]) {
    const annot = page.doc.context.lookup(ref);
    if (!(annot instanceof PDFDict) || annot.lookup(PDFName.of("Subtype")) !== PDFName.of("Link")) continue;
    const rect = numbers(annot.lookup(PDFName.of("Rect")));
    if (!rect || area(rect) < area(box) / 4) continue; // a link on words over the picture
    if (!contains([box[0] - LINK_SLACK, box[1] - LINK_SLACK, box[2] + LINK_SLACK, box[3] + LINK_SLACK], boxOf([rect.slice(0, 2), rect.slice(2)]))) continue;
    if (!change) page.node.removeAnnot(ref);
    else {
      annot.set(PDFName.of("Rect"), page.doc.context.obj(mapBox(change, rect)));
      annot.delete(PDFName.of("QuadPoints"));
    }
  }
}

/** `resources` with more entries ([kind, name, ref] each), and without the picture `key` if `text` doesn't draw it any more. */
function resourcesWith(context, resources, added, key, text) {
  const own = resources ? resources.clone(context) : context.obj({});
  const change = (kind, edit) => {
    const dict = own.lookupMaybe(PDFName.of(kind), PDFDict)?.clone(context) ?? context.obj({});
    edit(dict);
    own.set(PDFName.of(kind), dict);
  };
  for (const [kind, name, ref] of added) change(kind, (dict) => dict.set(PDFName.of(name), ref));
  const isDrawn = [...operators(text)].some((o) => o.name === "Do" && decodeName(o.args.at(-1) ?? "/") === key);
  if (!isDrawn) change("XObject", (dict) => dict.delete(PDFName.of(key)));
  return own;
}

/**
 * Take `ref` off every list of pictures and forms it's on without being drawn, so it leaves the file: pages often share
 * one list, or inherit it.
 */
function dropUnused(doc, ref) {
  const [XObject, Resources] = ["XObject", "Resources"].map((n) => PDFName.of(n));
  const lists = new Map(); // XObject dictionary -> whether something may draw `ref` through it
  const look = (resources, textOfUser) => {
    const list = resources instanceof PDFDict ? resources.lookup(XObject) : null;
    if (!(list instanceof PDFDict)) return;
    const keys = list.entries().filter(([, value]) => value === ref).map(([key]) => key.decodeText());
    if (!keys.length) return;
    const text = textOfUser?.() ?? "";
    const draws = [...operators(text)].filter((o) => o.name === "Do").map((o) => decodeName(o.args.at(-1) ?? "/"));
    const usesList = (key) => { // a form without a list of its own uses this one
      const form = doc.context.lookup(list.get(PDFName.of(key)));
      return form instanceof PDFStream && form.dict.lookup(PDFName.of("Subtype")) === PDFName.of("Form") && !form.dict.has(Resources);
    };
    lists.set(list, lists.get(list) || draws.some((key) => keys.includes(key) || usesList(key)));
  };
  for (const page of doc.getPages()) look(page.node.Resources(), () => (page.node.Contents() ? textOf(page.node.Contents()) : ""));
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream) look(object.dict.lookup(Resources), () => textOf(object));
    else if (object instanceof PDFDict) {
      if (object.lookup(PDFName.of("Type")) !== PDFName.of("Font")) look(object.lookup(Resources), null); // a font's letters may draw it
      look(object, null);
    }
  }
  for (const [list, isUsed] of lists) if (!isUsed) for (const [key, value] of list.entries()) if (value === ref) list.delete(key);
}

const splice = (text, edits) => [...edits].sort((a, b) => b.start - a.start || b.end - a.end)
  .reduce((s, { start, end, with: by }) => s.slice(0, start) + by + s.slice(end), text);

/** The transform that puts a new picture (`width` x `height`) in the middle of `box`, turned as the old one was. */
function fitInto([x0, y0, x1, y1], [a, b], width, height) {
  // shortcut: only quarter turns; a picture set at an angle is replaced by an upright one
  const turn = Math.round(Math.atan2(b, a) / (Math.PI / 2));
  const [cos, sin] = [Math.round(Math.cos(turn * Math.PI / 2)), Math.round(Math.sin(turn * Math.PI / 2))];
  const [w, h] = turn % 2 ? [height, width] : [width, height];
  const s = Math.min((x1 - x0) / w, (y1 - y0) / h);
  const m = [cos * s, sin * s, -sin * s, cos * s, 0, 0];
  const [cx, cy] = apply(m, width / 2, height / 2);
  return [...m.slice(0, 4), (x0 + x1) / 2 - cx, (y0 + y1) / 2 - cy];
}

/**
 * Change the picture found by findPicture in exactly these `bytes`.
 * @param {{box?: number[], image?: Uint8Array|{bytes: Uint8Array, size: [number, number]}, remove?: boolean}} change
 *   `box`: its new place; `image`: another picture (as imagesToPdf takes them) for the same place, in its own proportions
 * @returns {Promise<{bytes: Uint8Array, picture: object|null}>} `picture`: the picture as findPicture gives it, in the new bytes
 */
export async function changePicture(bytes, { pageIndex, order }, { box, image, remove = false }) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const page = doc.getPage(pageIndex);
  const picture = picturesOf(doc, page)[order];
  if (!picture) throw new Error("That picture isn't on the page any more.");
  const { context } = doc;
  const { chain, range, box: from } = picture;
  const last = chain.length - 1;
  const edits = chain.map(() => []);
  const added = chain.map(() => []);
  edits[last].push({ start: range[0], end: range[1], with: "" });
  let to = null;
  let change = [1, 0, 0, 1, 0, 0];

  if (!remove) {
    let { ref, ctm, crops } = picture;
    if (box) {
      const [sx, sy] = [(box[2] - box[0]) / (from[2] - from[0]), (box[3] - box[1]) / (from[3] - from[1])];
      if (!(sx > 0 && sy > 0)) throw new Error("A picture can't be that small.");
      change = [sx, 0, 0, sy, box[0] - from[0] * sx, box[1] - from[1] * sy];
      to = box;
    }
    if (image) {
      const [embedded] = await doc.embedPdf(await imagesToPdf([image])); // upright, whatever the camera did
      await embedded.embed();
      ref = embedded.ref;
      ctm = fitInto(from, ctm, embedded.width, embedded.height);
      crops = [];
      to = mapBox(ctm, [0, 0, embedded.width, embedded.height]);
    }
    // the innermost place whose clip lets all of it show; else the end of the page, on top of everything
    const frame = picture.frames.findLast((f) => f.pos !== null && !isFlat(f.ctm) && contains(f.clip, to ?? from))
      ?? { stream: 0, pos: chain[0].text.length, ctm: [1, 0, 0, 1, 0, 0], looks: 0, isEnd: true };
    const { stream } = frame;
    const taken = new Set(["XObject", "ExtGState"].flatMap((kind) => (chain[stream].resources?.lookupMaybe(PDFName.of(kind), PDFDict)?.keys() ?? []).map((k) => k.decodeText())));
    let count = 0;
    const add = (kind, value) => {
      while (taken.has(`QuirePic${count}`)) count++;
      const name = `QuirePic${count++}`;
      added[stream].push([kind, name, value]);
      return name;
    };
    let at = frame.ctm;
    const goTo = (m) => {
      const cm = multiply(m, invert(at)).map((v) => v.toFixed(12).replace(/\.?0+$/, "")); // (never as 1e-7)
      at = m;
      return `${cm.join(" ")} cm`;
    };
    const drawing = ["q", ...picture.looks.slice(frame.looks).map((look) => `/${add("ExtGState", look)} gs`),
      ...crops.flatMap((c) => [goTo(multiply(c.ctm, change)), c.source]),
      goTo(multiply(ctm, change)), `/${add("XObject", ref)} Do`, "Q"].join("\n");
    if (frame.isEnd) {
      let depth = 0;
      for (const { name } of operators(chain[0].text)) depth = name === "q" ? depth + 1 : name === "Q" ? Math.max(0, depth - 1) : depth;
      edits[0].push({ start: 0, end: 0, with: "q\n" });
      edits[0].push({ start: frame.pos, end: frame.pos, with: `\n${"Q ".repeat(depth + 1)}\n${drawing}\n` });
    } else edits[stream].push({ start: frame.pos, end: frame.pos, with: `\n${drawing}\n` });
  }

  // write the changed instructions back, from the innermost form out; forms are copied, as other places may draw them too
  for (let i = last; i >= 0; i--) {
    const { text, resources, form, range: drawnAt } = chain[i];
    const changed = splice(text, edits[i]);
    const own = resourcesWith(context, resources, added[i], picture.key, i === last ? changed : `/${picture.key} Do`);
    if (i === 0) {
      page.node.set(PDFName.of("Contents"), context.register(context.flateStream(toBytes(changed))));
      page.node.set(PDFName.of("Resources"), own);
      break;
    }
    const copy = context.flateStream(toBytes(changed));
    for (const [k, v] of form.dict.entries()) if (!["Length", "Filter", "DecodeParms"].includes(k.decodeText())) copy.dict.set(k, v);
    copy.dict.set(PDFName.of("Resources"), own);
    const name = `QuireForm${i}x${context.largestObjectNumber}`;
    added[i - 1].push(["XObject", name, context.register(copy)]);
    edits[i - 1].push({ start: drawnAt[0], end: drawnAt[1], with: `/${name} Do` });
  }
  moveLinks(page, from, remove ? null : change);
  for (const unused of [...chain.slice(1).map((c) => c.ref), picture.ref]) dropUnused(doc, unused);

  const all = picturesOf(doc, page);
  const now = remove ? -1 : all.findLastIndex((p) => contains(p.box, to ?? from) && contains(to ?? from, p.box));
  const pdf = openPdf(await doc.save()); // drops what nothing draws any more: a deleted picture is gone from the file
  try {
    return { bytes: pdf.saveToBuffer("garbage=compact").asUint8Array().slice(), picture: now === -1 ? null : summary(all[now], now, pageIndex) };
  } finally {
    pdf.destroy();
  }
}

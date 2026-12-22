// What's in the text edit box: one block per paragraph, each with a span per run. Filling it from the PDF's
// paragraphs, showing it in their own fonts and places, list markers, and reading it back as runs.
import { BANGLA_FAMILY, BANGLA_LETTER, familiesOf, familyOf, fontIn } from "./fontnames.js";
import { LIST_MARKER, labelFor, markerOf } from "./lists.js";

const GENERIC = { serif: "Times New Roman, serif", mono: "Courier New, monospace", sans: "Arial, Helvetica, sans-serif" };
const MAX_FIT = 0.4; // em
export const WRAP_SLACK = 0.1; // the PDF side lets a line run this many font sizes past its column
const PLACEHOLDER = "\u200b"; // holds the caret in an empty list item, after its marker
const withoutPlaceholder = (text) => text.replaceAll(PLACEHOLDER, "");
const BASELINE = 0.35; // a letter's middle is about this many font sizes above the baseline

export const cssColor = (c) => {
  if (c.length === 1) return `rgb(${c[0] * 255} ${c[0] * 255} ${c[0] * 255})`;
  if (c.length === 4) { // naive CMYK preview; the PDF keeps the real CMYK value
    const [C, M, Y, K] = c;
    return `rgb(${255 * (1 - C) * (1 - K)} ${255 * (1 - M) * (1 - K)} ${255 * (1 - Y) * (1 - K)})`;
  }
  return `rgb(${c[0] * 255} ${c[1] * 255} ${c[2] * 255})`;
};
const rgbOf = (css) => (css.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => Math.round(Number(v)));
const pt = (n) => `calc(var(--pt) * ${n})`;

/** The box's paragraphs: elements, top to bottom; `data-para` says which of the PDF's paragraphs each came from. */
export const blocksOf = (box) => [...box.querySelectorAll(":scope > [data-para]")];

/** The block the text position `node` is in, or null. */
export const blockAt = (box, node) => {
  let at = node;
  while (at && at.parentNode !== box) at = at.parentNode;
  return at?.dataset?.para ? at : null;
};

// ---------- filling ----------

/** One span per run; `data-style` says which PDF style it came from and `data-link` which link it's on. Sizes and other
 * fonts are kept in custom properties (`--size` in points, `--font` an index into the page's families, none
 * for the style's own), which are inherited and read back exactly whatever the zoom; `restyle` shows them. */
function spanFor({ text, style, bold, italic, underline, strike, color, family, size, link }, para, index) {
  const families = familiesOf(para.fonts);
  const s = para.styles[style] ?? para.styles[0];
  const span = document.createElement("span");
  span.dataset.style = String(style);
  if (link) span.dataset.link = JSON.stringify(link.url ? link : { keep: link.keep, of: index, was: para.links[link.keep].url });
  span.textContent = text;
  const lines = [(underline ?? Boolean(s.underline)) && "underline", (strike ?? Boolean(s.strike)) && "line-through"].filter(Boolean);
  Object.assign(span.style, {
    fontWeight: (bold ?? s.font.bold) ? "700" : "400",
    fontStyle: (italic ?? s.font.italic) ? "italic" : "normal",
    color: cssColor(color ?? s.color),
    textDecorationLine: lines.join(" ") || "none",
    ...(s.rise && { verticalAlign: pt(-s.rise), lineHeight: "0" }), // x², H₂O
  });
  span.style.setProperty("--size", String(size ?? s.size));
  span.style.setProperty("--own-font", String(families.indexOf(familyOf(s.font.name))));
  if (family) span.style.setProperty("--font", String(families.indexOf(family)));
  return span;
}

/** A paragraph's runs, each on one link or none: a link's own words apart from the rest. */
export function linkedRuns(para) {
  let at = 0;
  return para.runs.flatMap((run) => {
    const start = at;
    at += run.text.length;
    const cuts = para.links.flatMap(({ range }) => range).filter((x) => x > start && x < at);
    return [start, ...new Set(cuts.sort((a, b) => a - b))].map((from, i, all) => {
      const keep = para.links.findIndex(({ range }) => from >= range[0] && from < range[1]);
      return { ...run, text: run.text.slice(from - start, (all[i + 1] ?? at) - start), ...(keep !== -1 && { link: { keep } }) };
    });
  });
}

/** The runs split after the list marker they start with: [marker's, rest]. */
function splitMarker(runs) {
  const marker = markerOf(runs.map((r) => r.text).join(""));
  if (!marker) return [[], runs];
  let left = marker.length;
  const [head, rest] = [[], []];
  for (const run of runs) {
    const cut = Math.min(left, run.text.length);
    left -= cut;
    if (cut) head.push({ ...run, text: run.text.slice(0, cut) });
    if (cut < run.text.length) rest.push({ ...run, text: run.text.slice(cut) });
  }
  return [head, rest];
}

function markerSpan(runs, para, index) {
  const span = document.createElement("span");
  span.className = "list-marker";
  span.append(...runs.map((r) => spanFor(r, para, index)));
  return span;
}

function blockFor(para, index, { runs, align, leading }) {
  const block = document.createElement("div");
  const own = para.styles.findIndex((s, i) => i >= (para.ownStyles?.[0] ?? 0) && s.font.rawName === para.font.rawName);
  Object.assign(block.dataset, { para: String(index), align: align ?? para.layout.align, style: String(Math.max(0, own)) });
  if (leading) block.dataset.leading = String(leading);
  Object.assign(block.style, { color: cssColor(para.color), fontWeight: para.font.bold ? "700" : "400", fontStyle: para.font.italic ? "italic" : "normal" });
  block.style.setProperty("--size", String(para.size));
  block.style.setProperty("--own-font", String(familiesOf(para.fonts).indexOf(familyOf(para.font.name))));
  const [marker, rest] = para.layout.itemLeft === null ? [[], runs] : splitMarker(runs);
  if (marker.length) block.append(markerSpan(marker, para, index));
  block.append(...rest.map((r) => spanFor(r, para, index)));
  if (!block.textContent) block.append(document.createElement("br")); // so there's a line to type on
  return block;
}

/** Fill the box: `edits` are each paragraph's blocks ([{runs, align?, leading?}]), or null for one as it is in the PDF. */
export function fill(box, paras, edits = []) {
  box.replaceChildren(...paras.flatMap((para, i) => (edits[i] ?? [{ runs: linkedRuns(para) }]).map((b) => blockFor(para, i, b))));
}

// ---------- places ----------

const leftOf = ({ layout: { firstLeft, bodyLeft, columnLeft } }) => Math.min(firstLeft, bodyLeft, columnLeft ?? Infinity);
export const lineHeightOf = (para, block) => Number(block.dataset.leading) || para.layout.leading / para.size;

/** Put every block where its paragraph is in the PDF: its column, indents, line spacing and distance from the one before. To be called after `restyle`. */
export function layBlocks(box, paras) {
  const left = Math.min(...paras.map(leftOf));
  const before = (para) => (para.layout.leading / 2 + BASELINE * para.size); // from a block's top to its first baseline
  blocksOf(box).forEach((block, n, all) => {
    const index = Number(block.dataset.para);
    const para = paras[index];
    const { layout } = para;
    const { align } = block.dataset;
    const previous = all[n - 1];
    const above = paras[index - 1];
    const margin = !previous ? 0 : previous.dataset.para === block.dataset.para ? layout.gap - layout.leading
      : layout.firstPage[1] - above.layout.firstPage[1] - above.layout.baselines.at(-1) - (above.layout.leading - before(above)) - before(para);
    const turned = !Number.isFinite(layout.right);
    const indented = !turned && (align === "left" || align === "justify");
    Object.assign(block.style, {
      textAlign: align,
      lineHeight: String(lineHeightOf(para, block)),
      marginTop: pt(margin),
      marginLeft: turned ? "0" : pt(leftOf(para) - left),
      width: turned ? "auto" : pt(layout.right - leftOf(para) + para.size * WRAP_SLACK),
      paddingLeft: indented ? pt(layout.bodyLeft - leftOf(para)) : "0",
      textIndent: indented ? pt(layout.firstLeft - layout.bodyLeft) : "0",
    });
    // the item's text starts where it does in the PDF, however wide its marker is here
    const marker = block.querySelector(".list-marker");
    if (!marker) return;
    marker.style.marginRight = "0";
    if (!indented || !LIST_MARKER.test(block.textContent)) return; // (its letters may be gone by now)
    const natural = marker.getBoundingClientRect().width / parseFloat(getComputedStyle(box).getPropertyValue("--pt"));
    marker.style.marginRight = pt(Math.max(0, layout.itemLeft - layout.firstLeft - natural));
  });
}

// ---------- looks ----------

/** What the text in `el` looks like: its PDF style, and what the user changed. */
export function lookOf(el, para, families) {
  const css = getComputedStyle(el);
  const style = Number(el.closest("[data-style]")?.dataset.style ?? 0);
  const own = para.styles[style] ?? para.styles[0];
  const family = families[css.getPropertyValue("--font") || -1];
  return {
    css, style, own,
    bold: Number(css.fontWeight) >= 600,
    italic: css.fontStyle !== "normal",
    family: family === familyOf(own.font.name) ? undefined : family,
    size: Number(css.getPropertyValue("--size")) || own.size,
  };
}

const measurer = document.createElement("canvas").getContext("2d");

/**
 * The letter spacing (em) that makes `fontFamily` run as wide as style `index` does in the PDF, whose kerning and
 * tracking the browser doesn't know, so lines in the box break where they will on the page.
 */
function spacingFor(paras, index, fontFamily) {
  const para = paras.find(({ ownStyles: [from, to] = [0, Infinity] }) => index >= from && index < to);
  const { font, size } = para.styles[index];
  measurer.font = `${font.italic ? "italic " : ""}${font.bold ? "bold " : ""}100px ${fontFamily}`;
  const widths = new Map();
  const widthOf = (c) => {
    if (!widths.has(c)) widths.set(c, measurer.measureText(c).width / 100);
    return widths.get(c);
  };
  let [extra, count, at] = [0, 0, 0];
  for (const run of para.runs) {
    for (const c of run.text) {
      const advance = para.original.advances[at];
      at += c.length;
      if (run.style !== index || advance == null || BANGLA_LETTER.test(c) || (c === " " && para.layout.align === "justify")) continue; // its spaces are stretched
      extra += advance / size - widthOf(c);
      count++;
    }
  }
  const spacing = count ? extra / count : para.styles[index].spacing.track;
  return Math.abs(spacing) < MAX_FIT ? spacing : para.styles[index].spacing.track; // too far off: not this font's letters
}

/**
 * Show every element in the font its text will be written in. `faces(rawName)` gives the CSS names a PDF
 * font was loaded under (see pdffaces.js); those are the real bold and italic, so the browser mustn't slant or thicken them.
 */
export function restyle(box, paras, faces) {
  const [para] = paras; // the fonts and styles are the page's, shared
  const families = familiesOf(para.fonts);
  const fitted = new Map(); // style -> letter spacing
  for (const el of [box, ...box.querySelectorAll("*")]) {
    const { own, bold, italic, family } = lookOf(el, para, families);
    const isOwn = !family && bold === own.font.bold && italic === own.font.italic;
    const font = isOwn ? own.font : fontIn(para.fonts, family ?? familyOf(own.font.name), { bold, italic });
    const loaded = font?.rawName ? faces(font.rawName) : [];
    const installed = font ? [familyOf(font.name)] : [];
    // (Bangla is always written in our own font, whatever the font around it)
    const fontFamily = [...[BANGLA_FAMILY, ...loaded, ...installed].map((n) => `"${n.replace(/["\\]/g, "")}"`), GENERIC[(font ?? own.font).family]].join(", ");
    if (isOwn && !fitted.has(own)) fitted.set(own, spacingFor(paras, para.styles.indexOf(own), fontFamily));
    Object.assign(el.style, {
      fontFamily,
      fontSynthesis: loaded.length ? "none" : "weight style",
      fontSize: "calc(var(--size) * var(--pt))",
      letterSpacing: family || BANGLA_LETTER.test(el.textContent) ? "0" : `${fitted.get(own) ?? own.spacing.track}em`,
    });
  }
}

// ---------- reading back ----------

/** Whether `el` is drawn with a line of this kind ("underline", "line-through"): text-decoration isn't inherited, so look up to the box. */
function hasLine(el, box, kind) {
  for (let at = el; at && at !== box.parentElement; at = at.parentElement) {
    if (getComputedStyle(at).textDecorationLine.includes(kind)) return true;
  }
  return false;
}

/** The link the text in `el` is on: {keep: one of the PDF's, of: the paragraph it's from, was: its address or null} or {url}, else undefined. */
export const linkAt = (el) => JSON.parse(el?.closest("[data-link]")?.dataset.link || "null") ?? undefined;

/** The same for the PDF side; a link of another paragraph is made again from its address. */
const linkFor = (link, index) => (!link || link.url ? link : link.of === index ? { keep: link.keep } : link.was ? { url: link.was } : undefined);

/**
 * Read a block back as runs. Text keeps the PDF style of the span it sits in (typing inherits
 * it); the rest comes from what the user sees, so Ctrl+B / Ctrl+I / Ctrl+U and the toolbar's markup of any
 * shape works. What's as in the style itself isn't sent, so a CMYK or grey style keeps its exact colour.
 */
function readRuns(block, box, para) {
  const families = familiesOf(para.fonts);
  const runs = [];
  const add = (raw, el) => {
    const text = withoutPlaceholder(raw);
    if (!text) return;
    const { css, style, own, bold, italic, family, size } = lookOf(el, para, families);
    const seen = rgbOf(css.color);
    const [underline, strike] = [hasLine(el, box, "underline"), hasLine(el, box, "line-through")];
    const run = {
      style, bold, italic, family,
      underline: underline === Boolean(own.underline) ? undefined : underline,
      strike: strike === Boolean(own.strike) ? undefined : strike,
      size: size === own.size ? undefined : size,
      color: seen.join() === rgbOf(cssColor(own.color)).join() ? undefined : seen.map((v) => v / 255),
      link: linkFor(linkAt(el), Number(block.dataset.para)),
    };
    const last = runs.at(-1);
    if (last && JSON.stringify({ ...last, text: undefined }) === JSON.stringify(run)) last.text += text;
    else runs.push({ ...run, text });
  };
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) add(child.data, node);
      else if (child.nodeName === "BR") { if (!isLast(child, block)) add("\n", node); } // the browser ends an empty line with one
      else {
        // a block the browser made for a new line starts on its own line
        if (/^(DIV|P)$/.test(child.nodeName) && child.previousSibling) add("\n", node);
        walk(child);
      }
    }
  };
  walk(block);
  return runs;
}
const isLast = (node, block) => {
  for (let at = node; at !== block; at = at.parentNode) if (at.nextSibling) return false;
  return true;
};

const textOf = (runs) => runs.map((r) => r.text).join("");

/** What each paragraph has become: its blocks [{runs, align, leading?}], none when nothing is left of it. */
export function readBox(box, paras) {
  const blocks = blocksOf(box).map((block) => ({ index: Number(block.dataset.para), runs: readRuns(block, box, paras[0]),
    align: block.dataset.align, ...(block.dataset.leading && { leading: Number(block.dataset.leading) }) }));
  return paras.map((para, i) => {
    const own = blocks.filter((b) => b.index === i).map(({ index, ...b }) => b);
    return own.some((b) => textOf(b.runs).trim()) ? own : [];
  });
}

// ---------- editing ----------

/** What was typed right after a list marker, which the browser puts inside it, goes to the item's text. */
function tidyMarkers(box) {
  for (const marker of box.querySelectorAll(".list-marker")) {
    const label = markerOf(marker.textContent);
    const extra = label ? marker.textContent.slice(label.length) : "";
    if (!extra) continue;
    const range = document.createRange();
    range.setStart(...positionIn(marker, label.length));
    range.setEnd(marker, marker.childNodes.length);
    range.deleteContents();
    const rest = document.createTreeWalker(marker.parentNode, NodeFilter.SHOW_TEXT);
    rest.currentNode = marker.lastElementChild ?? marker;
    let next = rest.nextNode();
    while (next && marker.contains(next)) next = rest.nextNode();
    if (next) next.data = extra + next.data;
    else marker.after(extra);
  }
}

/** Every child of the box must be a block: wrap what the browser left loose, and make one when there's none. */
export function tidy(box, paras) {
  const loose = [...box.childNodes].filter((n) => !n.dataset?.para);
  tidyMarkers(box);
  for (const block of blocksOf(box)) {
    // a line break at the very end shows only with something after it
    if (block.textContent.endsWith("\n") && block.lastChild.nodeName !== "BR") block.append(document.createElement("br"));
    if (!block.textContent.includes(PLACEHOLDER) || isEmptyItem(block)) continue;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) walker.currentNode.data = withoutPlaceholder(walker.currentNode.data);
  }
  for (const node of loose) {
    const before = node.previousSibling;
    if (before?.dataset?.para) { before.append(node); continue; }
    const block = blockFor(paras[0], 0, { runs: [] });
    node.replaceWith(block);
    block.replaceChildren(node);
  }
  if (box.childNodes.length) return;
  box.append(blockFor(paras[0], 0, { runs: [] }));
  getSelection().collapse(box.firstChild, 0);
}

/** How many letters into `block` the position (node, offset) is. */
export function offsetIn(block, node, offset) {
  const range = document.createRange();
  range.setStart(block, 0);
  range.setEnd(node, offset);
  return withoutPlaceholder(range.toString()).length;
}

/** The position `offset` letters into `block`: [node, offset]. */
export function positionIn(block, offset) {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let last = null;
  for (let node = walker.nextNode(), left = offset; node; node = walker.nextNode()) {
    // right after a list marker is where the item's text starts, not the marker's end
    const isMarkerEnd = left === node.length && node.parentElement.closest(".list-marker") && node.data;
    if (left <= node.length && !isMarkerEnd) return [node, left];
    left -= node.length;
    last = node;
  }
  return last ? [last, last.length] : [block, 0];
}

/** Start a new line in the same paragraph. (The browser's own command would start a new paragraph.) */
export function breakLine(box) {
  if (!getSelection().isCollapsed) document.execCommand("delete");
  const range = getSelection().getRangeAt(0);
  const line = document.createTextNode("\n");
  range.insertNode(line);
  getSelection().collapse(line, 1);
  box.dispatchEvent(new Event("input"));
}

/** At a list item's end or in it: start the next item, with the next number and what's after the caret. */
export function newItem(box, paras, block) {
  const para = paras[Number(block.dataset.para)];
  const [marker, rest] = splitMarker(readRuns(block, box, paras[0]));
  // the item isn't whole until its marker is there, so nothing may look at it yet
  box.addEventListener("input", (e) => e.stopImmediatePropagation(), { capture: true, once: true });
  document.execCommand("insertParagraph");
  const next = blockAt(box, getSelection().anchorNode);
  if (!next || next === block) return;
  next.querySelector(".list-marker")?.remove(); // split inside the marker, or copied with it
  const own = markerSpan(marker.map((r) => ({ ...r, link: undefined })), para, 0);
  next.prepend(own);
  if (!next.textContent.slice(own.textContent.length)) { // a place for the caret after the marker
    while (own.nextSibling) own.nextSibling.remove();
    next.append(spanFor({ ...(rest.at(-1) ?? marker[0]), link: undefined, text: PLACEHOLDER }, para, 0));
  }
  getSelection().collapse(...positionIn(next, own.textContent.length));
}

/** Whether nothing but its marker is in a list item. */
export const isEmptyItem = (block) => {
  const text = withoutPlaceholder(block.textContent);
  return !text.slice(markerOf(text)?.length ?? text.length).trim();
};

const isCounted = (marker) => marker !== null && marker.kind !== "bullet";

/**
 * After items came or went, count the numbers on: an item keeps its number but for the items added and removed
 * before it, and a new one follows the one above it. One the user typed over stays.
 */
export function renumber(box, paras) {
  const blocks = blocksOf(box);
  const lists = new Map(); // list -> {shift, value}: how many more items there are by now, and the last one's number
  paras.forEach((para, i) => {
    const was = para.layout.itemLeft === null ? null : markerOf(para.text);
    if (!isCounted(was)) return;
    const key = `${was.kind}|${was.label.at(-1)}|${Math.round(para.layout.firstLeft)}`;
    const list = lists.get(key) ?? { shift: 0, value: was.value - 1 };
    lists.set(key, list);
    const items = blocks.filter((b) => b.dataset.para === String(i) && isCounted(markerOf(b.textContent)));
    items.forEach((block, n) => {
      const now = markerOf(block.textContent);
      const value = n ? list.value + 1 : was.value + list.shift;
      const auto = block.dataset.label ?? was.label;
      if (now.label === auto || n) setLabel(block, now.label, labelFor(was, value));
      list.value = markerOf(block.textContent).value;
      if (now.label === auto) block.dataset.label = markerOf(block.textContent).label;
    });
    list.shift += items.length - 1;
  });
}

/** Write another label into the marker's own text, wherever the browser split it. */
function setLabel(block, from, to) {
  if (from === to) return;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.data.trim()) continue;
    if (node.data.includes(from)) node.data = node.data.replace(from, to);
    return;
  }
}

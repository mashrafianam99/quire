// Edit-text mode: click any line of real PDF text and its whole paragraph opens in a box drawn over it, as
// wide as its column and in the PDF's own fonts; click an empty spot to type new text there. The bar above
// the box (textedit-bar.js) changes font, size, style, colour and alignment, moves the text or deletes it.
// Enter (or clicking elsewhere) applies, Shift+Enter adds a line break, Ctrl+B / Ctrl+I / Ctrl+U toggle bold /
// italic / underline, Esc cancels. The PDF work happens in textedit-pdf.js, reached through the `find` and
// `commit` callbacks; the box hands back runs [{text, style, bold, italic, underline, color?, family?, size?}].
import { showBangla } from "./bangla-font.js";
import { BANGLA_FAMILY, BANGLA_LETTER, familiesOf, familyOf, fontIn } from "./fontnames.js";
import { loadPageFaces } from "./pdffaces.js";
import { createTextBar } from "./textedit-bar.js";

const GENERIC = { serif: "Times New Roman, serif", mono: "Courier New, monospace", sans: "Arial, Helvetica, sans-serif" };

const MAX_FIT = 0.4; // em
const BOX_PADDING = 2; // px, as in styles.css; the text itself starts exactly at the column
const WRAP_SLACK = 0.1; // the PDF side lets a line run this many font sizes past its column
const MUPDF_NAME_MAX = 31; // MuPDF, which names the fonts here, cuts names to this length

const cssColor = (c) => {
  if (c.length === 1) return `rgb(${c[0] * 255} ${c[0] * 255} ${c[0] * 255})`;
  if (c.length === 4) { // naive CMYK preview; the PDF keeps the real CMYK value
    const [C, M, Y, K] = c;
    return `rgb(${255 * (1 - C) * (1 - K)} ${255 * (1 - M) * (1 - K)} ${255 * (1 - Y) * (1 - K)})`;
  }
  return `rgb(${c[0] * 255} ${c[1] * 255} ${c[2] * 255})`;
};

const rgbOf = (css) => (css.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => Math.round(Number(v)));
const toCss = (c) => `rgb(${c.map((v) => v * 255).join(" ")})`;

/**
 * Fill the box with one span per run; a span's data-style says which PDF style it came from. Sizes and other
 * fonts are kept in custom properties (`--size` in points, `--font` an index into the page's families, none
 * for the style's own), which are inherited and read back exactly whatever the zoom; `restyle` shows them.
 */
function fill(box, para, runs) {
  const families = familiesOf(para.fonts);
  box.replaceChildren(...runs.map(({ text, style, bold, italic, underline, color, family, size }) => {
    const s = para.styles[style] ?? para.styles[0];
    const span = document.createElement("span");
    span.dataset.style = String(style);
    span.textContent = text;
    Object.assign(span.style, {
      fontWeight: (bold ?? s.font.bold) ? "700" : "400",
      fontStyle: (italic ?? s.font.italic) ? "italic" : "normal",
      color: color ? toCss(color) : cssColor(s.color),
      textDecorationLine: underline ? "underline" : "none",
      ...(s.rise && { verticalAlign: `calc(var(--pt) * ${-s.rise})`, lineHeight: "0" }), // x², H₂O
    });
    span.style.setProperty("--size", String(size ?? s.size));
    span.style.setProperty("--own-font", String(families.indexOf(familyOf(s.font.name))));
    if (family) span.style.setProperty("--font", String(families.indexOf(family)));
    return span;
  }));
}

/** What the text in `el` looks like: its PDF style, and what the user changed. */
function lookOf(el, para, families) {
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
function spacingFor(para, index, fontFamily) {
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
function restyle(box, para, faces) {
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
    if (isOwn && !fitted.has(own)) fitted.set(own, spacingFor(para, para.styles.indexOf(own), fontFamily));
    Object.assign(el.style, {
      fontFamily,
      fontSynthesis: loaded.length ? "none" : "weight style",
      fontSize: "calc(var(--size) * var(--pt))",
      letterSpacing: family || BANGLA_LETTER.test(el.textContent) ? "0" : `${fitted.get(own) ?? own.spacing.track}em`,
    });
  }
}

/** Whether `el` is drawn underlined: text-decoration isn't inherited, so look up to the box. */
function underlined(el, box) {
  for (let at = el; at && at !== box.parentElement; at = at.parentElement) {
    if (getComputedStyle(at).textDecorationLine.includes("underline")) return true;
  }
  return false;
}

/**
 * Read the box back as runs. Text keeps the PDF style of the span it sits in (typing inherits
 * it); the rest comes from what the user sees, so Ctrl+B / Ctrl+I / Ctrl+U and the toolbar's markup of any
 * shape works. A colour, family or size is only sent when it differs from the style's own, so a CMYK or
 * grey style keeps its exact colour.
 */
function readRuns(box, para) {
  const families = familiesOf(para.fonts);
  const runs = [];
  const add = (text, el) => {
    const { css, style, own, bold, italic, family, size } = lookOf(el, para, families);
    const seen = rgbOf(css.color);
    const run = {
      style, bold, italic, family,
      underline: underlined(el, box),
      size: size === own.size ? undefined : size,
      color: seen.join() === rgbOf(cssColor(own.color)).join() ? undefined : seen.map((v) => v / 255),
    };
    const last = runs.at(-1);
    if (last && JSON.stringify({ ...last, text: undefined }) === JSON.stringify(run)) last.text += text;
    else runs.push({ ...run, text });
  };
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) add(child.data, node);
      else if (child.nodeName === "BR") add("\n", node);
      else {
        // a block the browser made for a new line starts on its own line
        if (/^(DIV|P)$/.test(child.nodeName) && child.previousSibling) add("\n", node);
        walk(child);
      }
    }
  };
  walk(box);
  return runs;
}

/** Put the caret `offset` characters into the box. */
function placeCaret(box, offset) {
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(), left = offset; node; node = walker.nextNode()) {
    if (left <= node.length) {
      getSelection().collapse(node, left);
      return;
    }
    left -= node.length;
  }
  getSelection().collapse(box, box.childNodes.length);
}

/**
 * @param {ReturnType<import("./viewer.js").createViewer>} viewer
 * @param {HTMLElement} container the scrolling viewer element
 * @param {{find: (pageIndex: number, point: number[], opts: {canAdd: boolean}) => Promise<object|null>,
 *          commit: (para: object, edit: {runs: object[], align: string, move: number[]}, opts: {force: boolean}) =>
 *            Promise<{overflowLines?: number}|undefined>,
 *          onChange: () => void}} hooks find: the paragraph at a point (with the document's `bytes`), or an empty new one where there's none and `canAdd`
 */
export function createTextEditor(viewer, container, { find, commit, onChange }) {
  showBangla();
  let active = false;
  let editing = null; // {para, pageNumber, box, bar, align, move, original: the edit as opened, to spot "no change"}

  let loaded = null; // the page's fonts: {bytes, pageIndex, fonts: a promise}, and once there, `families`
  /** The CSS names of the PDF font `rawName`, if it's loaded by now. */
  const faces = (rawName) => [...(loaded?.families ?? [])]
    .filter(([name]) => name === rawName || (rawName.length >= MUPDF_NAME_MAX && name.startsWith(rawName))).flatMap(([, names]) => names);

  function dropFaces() {
    loaded?.fonts.then(({ drop }) => drop());
    loaded = null;
  }

  /** Load the fonts of the page `para` is on, then call `ready`; until then the box shows similar ones. */
  async function showFaces({ bytes, pageIndex }, ready) {
    if (loaded?.bytes !== bytes || loaded.pageIndex !== pageIndex) {
      dropFaces();
      const none = { families: new Map(), drop() {} }; // the box still works, in similar fonts
      const mine = { bytes, pageIndex, fonts: loadPageFaces(bytes, pageIndex).catch(() => none) };
      loaded = mine;
      mine.families = (await mine.fonts).families;
    } else {
      await loaded.fonts;
    }
    ready();
  }

  const BAR_GAP = 6;
  /** Keep the bar on screen: above the box, or under it when there's no room; never past the right edge. */
  function placeBar({ box, bar: { bar } }) {
    Object.assign(bar.style, { left: box.style.left, top: box.style.top, translate: "0 0" });
    const [at, view, edge] = [bar.getBoundingClientRect(), container.getBoundingClientRect(), box.getBoundingClientRect()];
    const x = Math.max(view.left + BAR_GAP - at.left, Math.min(0, view.left + container.clientWidth - BAR_GAP - at.right));
    const above = edge.top - at.height - BAR_GAP;
    const top = above >= view.top ? above : edge.bottom + BAR_GAP;
    bar.style.translate = `${x}px ${top - at.top}px`;
  }

  function place() {
    const { para, pageNumber, box, bar, move } = editing;
    const view = viewer.pageView(pageNumber);
    if (!view?.div) return;
    if (box.parentElement !== view.div) view.div.append(box, bar.bar);
    viewer.placeOnPage(box, pageNumber, para.rect.map((v, i) => v + move[i % 2]));
    // the column's width stays fixed; the height grows with the text (field-sizing)
    box.style.width = `calc(${box.style.width} + ${2 * BOX_PADDING + para.size * WRAP_SLACK * view.viewport.scale}px)`;
    box.style.minHeight = box.style.height;
    box.style.height = "";
    box.style.setProperty("--pt", `${view.viewport.scale}px`); // viewport.scale = CSS px per PDF point
    box.style.lineHeight = String(para.layout.leading / para.size);
    placeBar(editing);
  }

  function close() {
    const { box, bar } = editing ?? {};
    editing = null; // first, so the box's blur handler sees nothing to apply
    box?.remove();
    bar?.destroy();
  }

  const editOf = ({ box, para, align, move }) => ({ runs: readRuns(box, para), align, move });
  const isBlank = ({ box }) => !box.textContent.trim();

  async function finish(apply, { remove = false } = {}) {
    if (!editing) return;
    // a size typed but not confirmed yet counts too: leaving the field sets it
    if (apply && !remove && editing.bar.bar.contains(document.activeElement)) document.activeElement.blur();
    const { para, pageNumber, original } = editing;
    const edit = remove ? { ...editOf(editing), runs: [] } : editOf(editing);
    const key = JSON.stringify(edit);
    const nothingTyped = para.isNew && (remove || isBlank(editing));
    close();
    if (!apply || nothingTyped || key === original) return;
    // A second apply of the same too-long text means "place it anyway".
    const result = await commit(para, edit, { force: para.refusedKey === key });
    if ((result?.overflowLines || result?.retype) && active && !editing) {
      open({ ...para, refusedKey: result.retype ? null : key }, pageNumber, edit);
    }
  }

  /** Let `handle` drag the text (dropping it applies), or nudge it with the arrow keys. */
  function makeMovable(handle) {
    const moveTo = (x, y) => {
      if (!editing) return;
      const { para: { rect }, pageNumber } = editing;
      const [x0, y0, x1, y1] = viewer.pageView(pageNumber).viewport.viewBox;
      const within = (v, low, high) => Math.max(Math.min(low, 0), Math.min(Math.max(high, 0), v)); // stay on the page
      editing.move = [within(x, x0 - rect[0], x1 - rect[2]), within(y, y0 - rect[1], y1 - rect[3])];
      place();
    };
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const pageDiv = handle.closest(".page");
      const from = viewer.pdfPoint(pageDiv, e);
      const [mx, my] = editing.move;
      const drag = (ev) => { const to = viewer.pdfPoint(pageDiv, ev); moveTo(mx + to[0] - from[0], my + to[1] - from[1]); };
      const drop = (ev) => {
        handle.removeEventListener("pointermove", drag);
        handle.removeEventListener("pointerup", drop);
        handle.removeEventListener("pointercancel", drop);
        if (ev.type === "pointercancel") moveTo(mx, my);
        else if (editing && (editing.move[0] !== mx || editing.move[1] !== my) && !isBlank(editing)) finish(true);
      };
      handle.setPointerCapture(e.pointerId);
      handle.addEventListener("pointermove", drag);
      handle.addEventListener("pointerup", drop);
      handle.addEventListener("pointercancel", drop);
    });
    const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    handle.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); finish(true); return; }
      const arrow = ARROWS[e.key];
      if (!arrow) return;
      e.preventDefault();
      const { viewport } = viewer.pageView(editing.pageNumber);
      const step = viewport.scale * (e.shiftKey ? 10 : 1); // 1 or 10 points, whichever way the page is turned
      const [a, b] = [viewport.convertToPdfPoint(0, 0), viewport.convertToPdfPoint(arrow[0] * step, arrow[1] * step)];
      moveTo(editing.move[0] + b[0] - a[0], editing.move[1] + b[1] - a[1]);
    });
  }

  function open(para, pageNumber, { runs = para.runs, align = para.layout.align, move = [0, 0] } = {}) {
    const box = document.createElement("div");
    box.className = "text-edit-box";
    box.contentEditable = "true";
    box.spellcheck = false;
    box.setAttribute("role", "textbox");
    box.setAttribute("aria-multiline", "true");
    box.setAttribute("aria-label", `${para.isNew ? "Type new text" : "Edit this paragraph"}. Enter applies, Shift+Enter adds a line break, `
      + "Control+B, Control+I and Control+U toggle bold, italic and underline, Escape cancels.");
    Object.assign(box.style, { color: cssColor(para.color), textAlign: align,
      fontWeight: para.font.bold ? "700" : "400", fontStyle: para.font.italic ? "italic" : "normal",
      background: viewer.backgroundOf(pageNumber, para.rect) });
    box.style.setProperty("--size", String(para.size));
    box.style.setProperty("--own-font", String(familiesOf(para.fonts).indexOf(familyOf(para.font.name))));
    fill(box, para, para.runs);
    const show = () => { restyle(box, para, faces); if (editing?.box === box) placeBar(editing); };
    showFaces(para, () => { if (editing?.box === box) show(); });
    const bar = createTextBar(box, para, {
      align, onLook: show,
      onAlign: (picked) => { editing.align = picked; box.style.textAlign = picked; },
      onDelete: () => finish(true, { remove: true }),
      onClose: finish,
    });
    makeMovable(bar.handle);
    box.addEventListener("input", show);
    box.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); finish(true); }
      else if (e.key === "Enter") { e.preventDefault(); document.execCommand("insertText", false, "\n"); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); } // stay in the mode
      // Chrome's Ctrl+U is "view source", not underline, so do it here
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "u") { e.preventDefault(); document.execCommand("underline"); }
    });
    // only plain text comes in; its style is the one around the caret
    box.addEventListener("paste", (e) => {
      e.preventDefault();
      document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
    });
    box.addEventListener("drop", (e) => e.preventDefault());
    // Clicking elsewhere applies; but pdf.js detaching the box mid-zoom, or using the bar, must not.
    const away = () => setTimeout(() => {
      const at = document.activeElement;
      if (document.hasFocus() && box.isConnected && at !== box && !bar.bar.contains(at) && editing?.box === box) finish(true);
    }, 0);
    box.addEventListener("blur", away);
    bar.bar.addEventListener("focusout", away);
    editing = { para, pageNumber, box, bar, align: para.layout.align, move: [0, 0], original: null };
    place();
    show();
    // read back once as opened from the PDF (computed styles need the box on the page)
    editing.original = JSON.stringify(editOf(editing));
    Object.assign(editing, { align, move });
    if (runs !== para.runs) { fill(box, para, runs); show(); } // reopened with text that didn't fit
    box.focus();
    placeCaret(box, runs === para.runs ? para.caret : Infinity);
  }

  let picks = 0;
  async function pick(e) {
    if (!active || e.button !== 0 || e.target.closest?.(".text-edit-box, .text-edit-bar, .picture-box")) return;
    const pageDiv = e.target.closest?.(".page");
    if (!pageDiv) return;
    e.preventDefault(); // no text selection while picking a paragraph
    e.stopPropagation();
    const mine = ++picks;
    const pageNumber = Number(pageDiv.dataset.pageNumber);
    const point = viewer.pdfPoint(pageDiv, e);
    // a click that ends an edit only does that, unless it's on other text
    const canAdd = !editing || (editing.para.isNew && isBlank(editing));
    await finish(true); // clicking another paragraph applies the open edit first
    if (editing) return; // that edit didn't fit and was reopened; settle it first
    const para = await find(pageNumber - 1, point, { canAdd });
    if (para && active && !editing && mine === picks) open(para, pageNumber); // only the last of a double-click's two
  }
  // a finger going down may be the start of a scroll or a pinch, so touch waits for the tap
  container.addEventListener("pointerdown", (e) => { if (e.pointerType !== "touch") pick(e); }, { capture: true });
  container.addEventListener("click", (e) => { if (e.pointerType === "touch") pick(e); }, { capture: true });

  // pdf.js removes unknown children of a page when it re-renders it (e.g. on zoom)
  viewer.eventBus.on("pagerendered", ({ pageNumber }) => {
    if (editing?.pageNumber === pageNumber) { place(); editing.box.focus(); }
  });

  return {
    get active() { return active; },
    start() {
      active = true;
      container.classList.add("text-editing");
      onChange();
    },
    /** Leave the mode; an open edit is discarded. */
    stop() {
      if (!active) return;
      active = false;
      close();
      dropFaces();
      container.classList.remove("text-editing");
      onChange();
    },
  };
}

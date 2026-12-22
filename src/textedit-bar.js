// The bar above the text edit box: move, font, size, bold, italic, underline, colour, alignment and delete.
// Buttons never take the focus, so the box keeps its selection; the font, size and colour inputs do, so the
// box's last selection is put back before they act.
import { familiesOf } from "./fontnames.js";

const ALIGNMENTS = { left: "Align left", center: "Centre", right: "Align right", justify: "Justify" };
const MIN_SIZE = 1;
const MAX_SIZE = 400;
const MARK = "quire-mark"; // a font name nothing has: finds what execCommand changed

const icon = (name) => `<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const rgbOf = (css) => (css.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => Math.round(Number(v)));
const hexOf = (css) => `#${rgbOf(css).map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const elements = (box) => [...box.querySelectorAll("*")];

/**
 * Give the box's selected words, or with nothing selected all of it, a font (`--font`, an index into the
 * page's families) or a size (`--size`, points). The box's own styling turns those into CSS.
 */
function setLook(box, property, value, wholeValue = () => value) {
  const selection = getSelection();
  if (selection.isCollapsed) {
    // shortcut: a change to the whole box isn't in its own Ctrl+Z; Esc still cancels everything
    for (const el of [box, ...elements(box)]) {
      if (el === box || el.style.getPropertyValue(property)) el.style.setProperty(property, wholeValue(el));
    }
    return;
  }
  document.execCommand("styleWithCSS", false, true);
  // the box styles itself again on input, which would wipe the mark before it's read here
  box.addEventListener("input", (e) => e.stopImmediatePropagation(), { capture: true, once: true });
  const [command, argument, css] = property === "--font" ? ["fontName", MARK, "fontFamily"] : ["fontSize", "7", "fontSize"];
  document.execCommand(command, false, argument);
  const marked = elements(box).filter((el) => el.style[css].includes(property === "--font" ? MARK : "xxx-large"));
  for (const el of marked) {
    el.style[css] = "";
    for (const inner of elements(el)) inner.style.removeProperty(property);
    el.style.setProperty(property, value);
  }
}

/**
 * @param {HTMLElement} box the edit box
 * @param {object} para what's edited (from findParagraph)
 * @param {{align: string, onLook: () => void, onAlign: (align: string) => void, onDelete: () => void,
 *   onClose: (apply: boolean) => void}} hooks onLook: the text's look changed, so the box must be styled again
 */
export function createTextBar(box, para, { align, onLook, onAlign, onDelete, onClose }) {
  const families = familiesOf(para.fonts);
  const bar = document.createElement("div");
  bar.className = "text-edit-bar";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Text style");
  bar.innerHTML = `
    <button type="button" class="move" data-move aria-label="Move this text: drag, or use the arrow keys, then Enter" title="Drag to move this text (or arrow keys, then Enter)">${icon("move")}</button>
    <select data-font aria-label="Font" title="Font of the selected words, or of all of it"></select>
    <input data-size type="number" min="${MIN_SIZE}" max="${MAX_SIZE}" step="0.5" aria-label="Font size in points" title="Size in points" />
    <button type="button" data-command="bold" aria-label="Bold (Ctrl+B)" title="Bold (Ctrl+B)"><b>B</b></button>
    <button type="button" data-command="italic" aria-label="Italic (Ctrl+I)" title="Italic (Ctrl+I)"><i>I</i></button>
    <button type="button" data-command="underline" aria-label="Underline (Ctrl+U)" title="Underline (Ctrl+U)"><u>U</u></button>
    <input data-color type="color" aria-label="Text colour" title="Text colour" />
    ${Object.entries(ALIGNMENTS).map(([name, label]) => `<button type="button" data-align="${name}" aria-label="${label}" title="${label}">${icon(`align-${name}`)}</button>`).join("")}
    <button type="button" data-delete aria-label="Delete this text" title="Delete this text">${icon("trash")}</button>`;
  const $ = (selector) => bar.querySelector(selector);
  const [font, size, color] = [$("[data-font]"), $("[data-size]"), $("[data-color]")];
  font.append(...families.map((name, i) => new Option(name, String(i))));

  let range = null; // the box's last selection
  const restore = () => {
    box.focus();
    if (!range) return;
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  };
  /** Show the look of the text at the caret. */
  const show = () => {
    // the caret may be on the box itself, between two runs: then the run before it counts
    const at = range?.startContainer === box ? box.childNodes[Math.max(0, range.startOffset - 1)] ?? box : range?.startContainer;
    // a selection that starts at the end of a word belongs to what follows it
    const next = at?.nodeType === Node.TEXT_NODE && !range.collapsed && range.startOffset === at.length ? range.endContainer : at;
    const el = (next?.nodeType === Node.TEXT_NODE ? next.parentElement : next) ?? box;
    const css = getComputedStyle(box.contains(el) ? el : box);
    font.value = css.getPropertyValue("--font") || css.getPropertyValue("--own-font");
    size.value = String(Math.round(Number(css.getPropertyValue("--size")) * 10) / 10);
    color.value = hexOf(css.color);
    for (const b of bar.querySelectorAll("[data-command]")) {
      b.setAttribute("aria-pressed", String(document.activeElement === box && document.queryCommandState(b.dataset.command)));
    }
  };
  const track = () => {
    const selection = getSelection();
    if (!selection.rangeCount || !box.contains(selection.anchorNode)) return;
    range = selection.getRangeAt(0).cloneRange();
    show();
  };
  document.addEventListener("selectionchange", track);

  for (const b of bar.querySelectorAll("button:not([data-move])")) b.addEventListener("pointerdown", (e) => e.preventDefault());
  for (const b of bar.querySelectorAll("[data-command]")) {
    b.onclick = () => { restore(); document.execCommand(b.dataset.command); onLook(); track(); };
  }
  font.onchange = () => { const picked = font.value; restore(); setLook(box, "--font", picked); onLook(); track(); };
  size.onchange = () => {
    const picked = Math.min(MAX_SIZE, Math.max(MIN_SIZE, Number(size.value) || para.size));
    restore();
    // all of it: raised letters and other sizes in it keep their proportion
    const main = Number(getComputedStyle(range && box.contains(range.startContainer) ? range.startContainer.parentElement : box).getPropertyValue("--size")) || para.size;
    setLook(box, "--size", picked, (el) => (Number(el.style.getPropertyValue("--size")) || main) * (picked / main));
    onLook();
    track();
  };
  color.onchange = () => {
    const picked = color.value;
    restore();
    if (getSelection().isCollapsed) getSelection().selectAllChildren(box);
    document.execCommand("styleWithCSS", false, true);
    document.execCommand("foreColor", false, picked);
    if (!box.textContent) box.style.color = picked;
    onLook();
  };
  const showAlign = (now) => {
    for (const b of bar.querySelectorAll("[data-align]")) b.setAttribute("aria-pressed", String(b.dataset.align === now));
  };
  for (const b of bar.querySelectorAll("[data-align]")) {
    b.disabled = !Number.isFinite(para.layout.right); // turned text has no column to align in
    b.onclick = () => { showAlign(b.dataset.align); onAlign(b.dataset.align); restore(); };
  }
  showAlign(align);
  $("[data-delete]").onclick = onDelete;
  bar.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(false); }
    // Enter in the size box sets the size and goes back to the text; on a button it presses it
    else if (e.key === "Enter" && e.target === size) { e.preventDefault(); size.onchange(); }
  });
  show();
  return { bar, handle: $("[data-move]"), destroy: () => { document.removeEventListener("selectionchange", track); bar.remove(); } };
}

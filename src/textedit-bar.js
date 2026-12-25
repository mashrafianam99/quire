// The bar above the text edit box: move, font, size, bold, italic, underline, strikethrough, colour, link, alignment,
// line spacing, copying the style, taking in the next paragraph, a table's rows, and delete; also spelling, and letters the PDF has no
// text for. Buttons never take the focus, so the box keeps its selection; the lists and inputs do, so the box's last selection is put
// back before they act.
import { UNNAMED, familiesOf } from "./fontnames.js";
import { linkTo } from "./links.js";
import { watchSpelling } from "./textedit-spell.js";
import { blockAt, blocksOf, cssColor, lineHeightOf, linkAt, lookOf } from "./textedit-box.js";

const ALIGNMENTS = { left: "Align left", center: "Centre", right: "Align right", justify: "Justify" };
const MIN_SIZE = 1;
const MAX_SIZE = 400;
const MARK = "quire-mark"; // a font name nothing has: finds what execCommand changed
const SINGLE = 1.2; // font sizes from line to line in single-spaced text
const SPACINGS = [1, 1.15, 1.5, 2, 2.5, 3];
const LINK_BLUE = "rgb(5, 99, 193)"; // as in Word

const icon = (name) => `<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const rgbOf = (css) => (css.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => Math.round(Number(v)));
const hexOf = (css) => `#${rgbOf(css).map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const elements = (box) => [...box.querySelectorAll("*")];
const elementOf = (node) => (node?.nodeType === Node.TEXT_NODE ? node.parentElement : node);

/** The blocks the selection touches: the one with the caret, or all from its start to its end. */
function chosenBlocks(box) {
  const selection = getSelection();
  return blocksOf(box).filter((b) => selection.containsNode(b, true) || b.contains(selection.anchorNode));
}

/** Put the selected words in elements of their own, and return those. */
function markSelected(box, bySize = false) {
  document.execCommand("styleWithCSS", false, true);
  // the box styles itself again on input, which would wipe the mark before it's read here
  box.addEventListener("input", (e) => e.stopImmediatePropagation(), { capture: true, once: true });
  document.execCommand(bySize ? "fontSize" : "fontName", false, bySize ? "7" : MARK);
  const css = bySize ? "fontSize" : "fontFamily";
  const marked = elements(box).filter((el) => el.style[css].includes(bySize ? "xxx-large" : MARK));
  for (const el of marked) el.style[css] = "";
  return marked;
}

/**
 * Give the box's selected words, or with nothing selected the whole paragraph, a font (`--font`, an index into the
 * page's families) or a size (`--size`, points). The box's own styling turns those into CSS.
 */
function setLook(box, property, value, wholeValue = () => value) {
  if (getSelection().isCollapsed) {
    for (const block of chosenBlocks(box)) {
      for (const el of [block, ...elements(block)]) {
        if (el === block || el.style.getPropertyValue(property)) el.style.setProperty(property, wholeValue(el));
      }
    }
    return;
  }
  for (const el of markSelected(box, property === "--size")) {
    for (const inner of elements(el)) inner.style.removeProperty(property);
    el.style.setProperty(property, value);
  }
}

/** With only a caret: select the link it's in, else the word. */
function selectAround(box) {
  const selection = getSelection();
  if (!selection.isCollapsed) return;
  const at = elementOf(selection.anchorNode)?.closest("[data-link]");
  const own = at?.dataset.link;
  if (own) {
    const same = [...blockAt(box, at).querySelectorAll("[data-link]")].filter((el) => el.dataset.link === own);
    selection.setBaseAndExtent(same[0], 0, same.at(-1), same.at(-1).childNodes.length);
    return;
  }
  selection.modify("move", "backward", "word");
  selection.modify("extend", "forward", "word");
  while (/\s$/.test(selection.toString())) selection.modify("extend", "backward", "character"); // Windows takes the space too
}

/**
 * @param {HTMLElement} box the edit box
 * @param {object[]} paras what's edited: paragraphs from findParagraph, sharing their styles
 * @param {{onLook: () => void, onDelete: () => void, onClose: (apply: boolean) => void, onMore: (() => void)|null,
 *   onRow: ((row: "add"|"delete") => void)|null, onNames: (names: object[]) => void, onCopyStyle: (style: object) => void}} hooks onLook: the
 *   text's look changed, so the box must be styled again; onMore: take in the next paragraph; onRow: add a row under the table's row that's
 *   edited, or delete that; onNames: which letters those `ask` showed are; onCopyStyle: the look at the caret, for another paragraph
 */
export function createTextBar(box, paras, { onLook, onDelete, onClose, onMore, onRow, onNames, onCopyStyle }) {
  const [para] = paras; // (fonts and styles are the page's)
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
    <button type="button" data-command="strikeThrough" aria-label="Strikethrough" title="Strikethrough"><s>S</s></button>
    <input data-color type="color" aria-label="Text colour" title="Text colour" />
    <button type="button" data-link-open aria-expanded="false" aria-label="Link" title="Link on the selected words">${icon("link")}</button>
    ${Object.entries(ALIGNMENTS).map(([name, label]) => `<button type="button" data-align="${name}" aria-label="${label}" title="${label}">${icon(`align-${name}`)}</button>`).join("")}
    <select data-spacing aria-label="Line spacing" title="Line spacing"></select>
    <button type="button" data-copy-style aria-label="Copy this style to another paragraph" title="Copy this style, then click the paragraph that gets it">${icon("brush")}</button>
    <button type="button" data-more aria-label="Also edit the next paragraph" title="Also edit the next paragraph">${icon("more-below")}</button>
    <button type="button" data-row="add" aria-label="Add a row below" title="Add a row below">${icon("row-add")}</button>
    <button type="button" data-row="delete" aria-label="Delete this row" title="Delete this row">${icon("row-delete")}</button>
    <button type="button" data-delete aria-label="Delete this text" title="Delete this text">${icon("trash")}</button>
    <button type="button" class="done" data-done aria-label="Apply (Ctrl+Enter)" title="Apply (Ctrl+Enter)">${icon("check")}</button>
    <div class="spell-row" role="group" aria-label="Spelling" hidden></div>
    <form class="letters-row" aria-label="Letters without text" autocomplete="off" hidden></form>
    <form class="link-row" hidden>
      <input data-url type="text" inputmode="url" autocomplete="off" spellcheck="false" aria-label="Where the link goes" placeholder="example.com or name@example.com" />
      <button type="submit">Set link</button>
      <button type="button" data-unlink>Remove link</button>
      <span class="link-problem" role="alert"></span>
    </form>`;
  const $ = (selector) => bar.querySelector(selector);
  const [font, size, color, spacing, linkRow, url] = ["[data-font]", "[data-size]", "[data-color]", "[data-spacing]", ".link-row", "[data-url]"].map($);
  font.append(...families.map((name, i) => new Option(name, String(i))));

  let range = null; // the box's last selection
  const turned = !Number.isFinite(para.layout.right); // turned text has no column to align in
  const restore = () => {
    box.focus();
    if (!range) return;
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  };
  /** Show the look of the text at the caret. */
  const lookAt = () => {
    // the caret may be on the box itself, between two runs: then the run before it counts
    const at = range?.startContainer === box ? box.childNodes[Math.max(0, range.startOffset - 1)] ?? box : range?.startContainer;
    // a selection that starts at the end of a word belongs to what follows it
    const next = at?.nodeType === Node.TEXT_NODE && !range.collapsed && range.startOffset === at.length ? range.endContainer : at;
    const el = elementOf(next) ?? box;
    return box.contains(el) && el !== box ? el : blocksOf(box)[0] ?? box;
  };
  const showSpacing = (block) => {
    const now = lineHeightOf(paras[Number(block.dataset.para)], block) / SINGLE;
    const known = SPACINGS.find((v) => Math.abs(v - now) < 0.03);
    const options = known ? SPACINGS : [now, ...SPACINGS].sort((a, b) => a - b);
    spacing.replaceChildren(...options.map((v) => new Option(`${Math.round(v * 100) / 100}×`, String(v), false, v === (known ?? now))));
  };
  const show = () => {
    const el = lookAt();
    const css = getComputedStyle(el);
    const block = blockAt(box, el);
    font.value = css.getPropertyValue("--font") || css.getPropertyValue("--own-font");
    size.value = String(Math.round(Number(css.getPropertyValue("--size")) * 10) / 10);
    color.value = hexOf(css.color);
    for (const b of bar.querySelectorAll("[data-command]")) {
      b.setAttribute("aria-pressed", String(document.activeElement === box && document.queryCommandState(b.dataset.command)));
    }
    if (!block) return;
    showAlign(block.dataset.align);
    showSpacing(block);
    $("[data-link-open]").setAttribute("aria-pressed", String(Boolean(linkAt(el))));
  };
  const track = () => {
    const selection = getSelection();
    if (!selection.rangeCount || !box.contains(selection.anchorNode)) return;
    range = selection.getRangeAt(0).cloneRange();
    show();
  };
  document.addEventListener("selectionchange", track);

  for (const b of bar.querySelectorAll("button:not([data-move], [type=submit])")) b.addEventListener("pointerdown", (e) => e.preventDefault());
  for (const b of bar.querySelectorAll("[data-command]")) {
    b.onclick = () => { restore(); document.execCommand(b.dataset.command); onLook(); track(); };
  }
  font.onchange = () => { const picked = font.value; restore(); setLook(box, "--font", picked); onLook(); track(); };
  size.onchange = () => {
    const picked = Math.min(MAX_SIZE, Math.max(MIN_SIZE, Number(size.value) || para.size));
    restore();
    // all of it: raised letters and other sizes in it keep their proportion
    const main = Number(getComputedStyle(lookAt()).getPropertyValue("--size")) || para.size;
    setLook(box, "--size", picked, (el) => (Number(el.style.getPropertyValue("--size")) || main) * (picked / main));
    onLook();
    track();
  };
  color.onchange = () => {
    const picked = color.value;
    restore();
    const [block] = chosenBlocks(box);
    if (getSelection().isCollapsed && block) getSelection().selectAllChildren(block);
    document.execCommand("styleWithCSS", false, true);
    document.execCommand("foreColor", false, picked);
    if (block && !block.textContent) block.style.color = picked;
    onLook();
  };
  const showAlign = (now) => {
    for (const b of bar.querySelectorAll("[data-align]")) b.setAttribute("aria-pressed", String(b.dataset.align === now));
  };
  for (const b of bar.querySelectorAll("[data-align]")) {
    b.disabled = turned;
    b.onclick = () => { restore(); for (const block of chosenBlocks(box)) block.dataset.align = b.dataset.align; onLook(); show(); };
  }
  spacing.disabled = turned;
  spacing.onchange = () => {
    const picked = Number(spacing.value);
    restore();
    for (const block of chosenBlocks(box)) block.dataset.leading = String(picked * SINGLE);
    onLook();
    show();
  };

  // ---------- links ----------
  const openLinks = (isOpen) => {
    linkRow.hidden = !isOpen;
    $("[data-link-open]").setAttribute("aria-expanded", String(isOpen));
    onLook(); // the bar's height changed
  };
  $("[data-link-open]").onclick = () => {
    if (!linkRow.hidden) { openLinks(false); restore(); return; }
    restore();
    selectAround(box);
    track();
    const link = linkAt(lookAt());
    url.value = link?.url ?? link?.was ?? "";
    url.placeholder = link && !url.value ? "goes to a place in this document" : "example.com or name@example.com";
    $("[data-unlink]").disabled = !link;
    $(".link-problem").textContent = "";
    openLinks(true);
    url.focus();
  };
  /** Put the selected words on `target`, or on no link with null. */
  const setLink = (target) => {
    openLinks(false);
    restore();
    if (getSelection().isCollapsed) return;
    for (const el of markSelected(box)) {
      const before = linkAt(el);
      const css = getComputedStyle(el);
      for (const inner of elements(el)) delete inner.dataset.link;
      el.dataset.link = target ? JSON.stringify({ url: target }) : "";
      // a new link looks like one; a link taken off no longer does
      if (target && !before) Object.assign(el.style, { color: LINK_BLUE, textDecorationLine: "underline" });
      else if (!target && css.color === LINK_BLUE) el.style.color = blockAt(box, el).style.color;
    }
    if (!target && document.queryCommandState("underline")) document.execCommand("underline");
    onLook();
    track();
  };
  linkRow.onsubmit = (e) => {
    e.preventDefault();
    const target = linkTo(url.value);
    if (target) { setLink(target); return; }
    $(".link-problem").textContent = "Type a web or mail address, like example.com";
    onLook();
  };
  $("[data-unlink]").onclick = () => setLink(null);

  // ---------- spelling ----------
  const spellRow = $(".spell-row");
  const spelling = watchSpelling(box, (found) => {
    spellRow.hidden = !found;
    const button = (text, act, className = "") => {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: text, className, onclick: () => { restore(); act(); } });
      b.addEventListener("pointerdown", (e) => e.preventDefault()); // keeps the box's selection
      return b;
    };
    spellRow.replaceChildren(...(found ? [
      ...found.suggestions.map((s) => button(s, () => found.replace(s), "suggestion")),
      ...(found.suggestions.length ? [] : [`No suggestions for “${found.word}”`]),
      button("Ignore", found.ignore),
      button("Add to dictionary", found.add),
    ] : []));
    onLook(); // the bar's height changed
  });
  spelling.check();

  // ---------- letters without text ----------
  const lettersRow = $(".letters-row");
  /** Ask which letters these are: suggestLetters' names, each with `families`, the CSS names of the PDF's own font to show it in. */
  const ask = (letters) => {
    const fields = letters.map(({ glyph, is, families }, i) => {
      const shape = Object.assign(document.createElement("span"), { textContent: String.fromCodePoint(UNNAMED + glyph) });
      shape.style.fontFamily = families.join(", ");
      const input = Object.assign(document.createElement("input"), { value: is, maxLength: 4, spellcheck: false });
      input.setAttribute("aria-label", `Unknown letter ${i + 1} of ${letters.length} is`);
      const label = document.createElement("label");
      label.append(shape, input);
      return label;
    });
    lettersRow.replaceChildren("The PDF doesn't say which letters these are. Are Quire's guesses right?", ...fields,
      Object.assign(document.createElement("button"), { type: "submit", textContent: "Use these letters" }));
    lettersRow.hidden = !letters.length;
    lettersRow.onsubmit = (e) => {
      e.preventDefault();
      onNames(letters.map((letter, i) => ({ ...letter, is: fields[i].lastChild.value.trim() })).filter(({ is }) => is));
    };
    onLook(); // the bar's height changed
  };

  // ---------- the rest ----------
  $("[data-copy-style]").onclick = () => {
    const el = lookAt();
    const block = blockAt(box, el);
    const { css, own, bold, italic, size: points } = lookOf(el, para, families);
    const isAsItWas = hexOf(css.color) === hexOf(cssColor(own.color));
    const lineOf = (command) => { restore(); return document.queryCommandState(command); };
    onCopyStyle({ family: families[css.getPropertyValue("--font") || css.getPropertyValue("--own-font")], size: points, bold, italic,
      underline: lineOf("underline"), strike: lineOf("strikeThrough"), color: isAsItWas ? own.color : rgbOf(css.color).map((v) => v / 255),
      align: block.dataset.align, leading: lineHeightOf(paras[Number(block.dataset.para)], block) });
  };
  $("[data-more]").hidden = !onMore;
  $("[data-more]").onclick = onMore;
  for (const b of bar.querySelectorAll("[data-row]")) Object.assign(b, { hidden: !onRow, onclick: () => onRow(b.dataset.row) });
  $("[data-done]").onclick = () => onClose(true);
  $("[data-delete]").onclick = onDelete;
  bar.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !linkRow.hidden) { e.preventDefault(); e.stopPropagation(); openLinks(false); restore(); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(false); }
    // Enter in the size box sets the size and goes back to the text; on a button it presses it
    else if (e.key === "Enter" && e.target === size) { e.preventDefault(); size.onchange(); }
  });
  show();
  return { bar, ask, handle: $("[data-move]"), checkSpelling: spelling.check, destroy: () => { spelling.stop(); document.removeEventListener("selectionchange", track); bar.remove(); } };
}

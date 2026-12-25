// Edit-text mode: click any line of real PDF text and its whole paragraph opens in a box drawn over it, as
// wide as its column and in the PDF's own fonts; drag over several to open them together, or click an empty spot
// to type new text there. The bar above the box (textedit-bar.js) changes the text's look, moves it or deletes it.
// Enter (or clicking elsewhere) applies; in a list, or with several paragraphs open, it starts the next one and Ctrl+Enter
// applies. Shift+Enter adds a line break, Ctrl+B / Ctrl+I / Ctrl+U toggle bold / italic / underline, Esc cancels.
// The box's own text is in textedit-box.js. The PDF work happens in textedit-pdf.js, reached through the
// `find`, `findAll` and `commit` callbacks.
import { showBangla } from "./bangla-font.js";
import { markerOf } from "./lists.js";
import { loadPageFaces } from "./pdffaces.js";
import { createTextBar } from "./textedit-bar.js";
import {
  WRAP_SLACK, blockAt, blocksOf, breakLine, fill, isEmptyItem, layBlocks, linkedRuns, newItem, offsetIn, positionIn, readBox, renumber, restyle, tidy,
} from "./textedit-box.js";
import { createHistory, selectAgain, selectionIn } from "./textedit-history.js";
import { between, forMore, withNames, withSharedStyles } from "./textedit-group.js";
import { caretAt, createSelection, selectionBetween } from "./textedit-select.js";
import { UNNAMED_LETTER, familiesOf } from "./fontnames.js";

const BOX_PADDING = 2; // px, as in styles.css; the text itself starts exactly at the column
const MUPDF_NAME_MAX = 31; // MuPDF, which names the fonts here, cuts names to this length
const DRAG_FROM = 5; // px; a press that moves less is a click

/** Select from letter `from` to `to`, each [which paragraph, how many letters into it]. */
function select(box, from, to = from) {
  const placeOf = ([index, offset]) => {
    const block = blocksOf(box).find((b) => b.dataset.para === String(index)) ?? box.firstChild;
    return positionIn(block, offset);
  };
  getSelection().setBaseAndExtent(...placeOf(from), ...placeOf(to));
}

/**
 * @param {ReturnType<import("./viewer.js").createViewer>} viewer
 * @param {HTMLElement} container the scrolling viewer element
 * @param {{find: (pageIndex: number, point: number[], opts: {canAdd: "anywhere"|"cell"|null}) => Promise<object|null>,
 *          findAll: (pageIndex: number, from?: number[]) => Promise<object[]>, suggest: (paras: object[]) => Promise<object[]>,
 *          name: (paras: object[], names: object[], options: {isTyped: boolean}) => Promise<object[]|null>,
 *          commit: (paras: object[], edit: {edits: (object[]|null)[], move: number[], close: boolean, row: "add"|"delete"|null}, opts: {force: boolean}) =>
 *            Promise<{overflowLines?: number, retype?: boolean, place?: {pageIndex: number, point: number[]}}|undefined>,
 *          onChange: () => void, onNote: (text: string) => void}} hooks find: the paragraph at a point (with the document's `bytes`), or an
 *   empty new one where there's none and `canAdd` ("cell": only in an empty cell of a table); findAll: every paragraph of a page, for a drag `from` a
 *   point (see paragraphsOn); suggest: which letters those without text are (suggestLetters); name: write these names, and return the paragraphs as
 *   they're read then; commit: `edits`, `row` and `place` as in textedit-several.js
 */
export function createTextEditor(viewer, container, { find, findAll, suggest, name, commit, onChange, onNote }) {
  showBangla();
  let active = false;
  let editing = null; // {paras, pageNumber, box, bar, move, original: each paragraph's edit as opened (JSON), to spot "no change"}
  let painter = null; // a copied style, for the next paragraph clicked: see textedit-bar.js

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
    const { paras, pageNumber, box, bar, move } = editing;
    const view = viewer.pageView(pageNumber);
    if (!view?.div) return;
    if (box.parentElement !== view.div) view.div.append(box, bar.bar);
    const rect = [0, 1, 2, 3].map((k) => (k < 2 ? Math.min : Math.max)(...paras.map((p) => p.rect[k])));
    viewer.placeOnPage(box, pageNumber, rect.map((v, i) => v + move[i % 2]));
    // the column's width stays fixed; the height grows with the text
    box.style.width = `calc(${box.style.width} + ${2 * BOX_PADDING + paras[0].size * WRAP_SLACK * view.viewport.scale}px)`;
    box.style.minHeight = box.style.height;
    box.style.height = "";
    box.style.setProperty("--pt", `${view.viewport.scale}px`); // viewport.scale = CSS px per PDF point
    placeBar(editing);
  }

  function close() {
    const { box, bar } = editing ?? {};
    editing = null; // first, so the box's blur handler sees nothing to apply
    box?.remove();
    bar?.destroy();
  }

  const isBlank = ({ box }) => !box.textContent.trim();
  /** What became of each paragraph, null for one that's as it was. */
  const editsOf = ({ box, paras, original }) => readBox(box, paras).map((blocks, i) => (JSON.stringify(blocks) === original[i] ? null : blocks));

  /** Close the box; with `apply` what was typed is written, or with `remove` the text deleted. `row`: a row is added to its table too, or deleted. */
  async function finish(apply, { remove = false, row = null } = {}) {
    if (!editing) return;
    // a size typed but not confirmed yet counts too: leaving the field sets it
    if (apply && !remove && editing.bar.bar.contains(document.activeElement)) document.activeElement.blur();
    const { paras, pageNumber, move, box } = editing;
    const moved = move.some(Boolean);
    const edits = remove ? paras.map(() => []) : moved ? readBox(box, paras) : editsOf(editing);
    const nothingTyped = paras[0].isNew && (remove || isBlank(editing));
    const { refusedKey } = editing;
    close();
    if (!apply) return;
    if (row) await send(paras, pageNumber, { edits: nothingTyped ? paras.map(() => null) : edits, move, refusedKey, row });
    else if (!nothingTyped && (moved || edits.some(Boolean))) await send(paras, pageNumber, { edits, move, refusedKey });
  }

  /** Have the edit written; what's refused opens again as it was typed, and after adding a row its first cell opens. */
  async function send(paras, pageNumber, { edits, move, refusedKey = null, row = null }) {
    const key = JSON.stringify([edits, move]);
    // A second apply of the same too-long text means "place it anyway". What's left closes up, but one deleted paragraph outside a table leaves its place empty.
    const { itemLeft, cell } = paras[0].layout;
    const result = await commit(paras, { edits, move, row, close: Boolean(paras.length > 1 || itemLeft !== null || cell) }, { force: refusedKey === key });
    if ((result?.overflowLines || result?.retype) && active && !editing) {
      open(paras, pageNumber, { edits, move, refusedKey: result.retype ? null : key });
    }
    if (result?.place && active) await pick(result.place.pageIndex + 1, result.place.point);
  }

  /** Let `handle` drag the text (dropping it applies), or nudge it with the arrow keys. */
  function makeMovable(handle) {
    const moveTo = (x, y) => {
      if (!editing) return;
      const { paras: [{ rect }], pageNumber } = editing;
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

  /** What's behind the box: the page's colour, which hides the text it stands for. Words in a picture stay as they are, so they show through. */
  const behind = ({ isPicture, isOverWords, rect }, pageNumber) => (isPicture || isOverWords ? "transparent" : viewer.backgroundOf(pageNumber, rect));

  /**
   * Open `found` in a box. `edits` are what was typed before, if it's opened again; `from` and `to` ([which paragraph, how
   * many letters into it]) say what to select.
   */
  function open(found, pageNumber, { edits = null, move = [0, 0], refusedKey = null, from = [0, found[0].caret], to = from } = {}) {
    const paras = withSharedStyles(found);
    const [para] = paras;
    const several = paras.length > 1;
    const box = document.createElement("div");
    box.className = "text-edit-box";
    box.contentEditable = "true";
    box.spellcheck = false;
    box.setAttribute("role", "textbox");
    box.setAttribute("aria-multiline", "true");
    const isList = para.layout.itemLeft !== null;
    box.setAttribute("aria-label", `${para.isNew ? "Type new text" : several ? `Edit these ${paras.length} paragraphs` : isList ? "Edit this list item" : "Edit this paragraph"}. `
      + `${several || isList ? `Enter starts the next ${isList ? "item" : "paragraph"}, Control+Enter applies` : "Enter applies"}, Shift+Enter adds a line break, `
      + "Control+B, Control+I and Control+U toggle bold, italic and underline, Escape cancels.");
    box.style.background = behind(para, pageNumber);
    box.style.setProperty("--size", String(para.size));
    box.style.setProperty("--own-font", "0");
    fill(box, paras);
    const { cell } = para.layout;
    const isOneRow = paras.every(({ layout: { cell: c } }) => c?.remove && String(c.cells) === String(cell.cells) && c.rect[3] === cell.rect[3]);
    const show = () => { restyle(box, paras, faces); layBlocks(box, paras); if (editing?.box === box) placeBar(editing); };
    const facesShown = showFaces(para, () => { if (editing?.box === box) show(); });
    const bar = createTextBar(box, paras, {
      onLook: () => { show(); history.add(); },
      onDelete: () => finish(true, { remove: true }),
      onClose: finish,
      onMore: para.isNew || !Number.isFinite(para.layout.right) ? null : () => extend(null),
      onRow: isOneRow ? (row) => finish(true, { row }) : null,
      onNames: nameLetters,
      onCopyStyle: async (style) => {
        await finish(true);
        if (active && !editing) paint(style); // (after it: a written edit opens the document again, which ends this)
      },
    });
    if (several) bar.handle.hidden = true; // shortcut: several paragraphs can't be moved together
    else makeMovable(bar.handle);
    const history = createHistory(box, () => { show(); bar.checkSpelling(); });
    box.addEventListener("input", (e) => {
      const at = selectionIn(box);
      tidy(box, paras);
      renumber(box, paras);
      selectAgain(box, at ?? selectionIn(box));
      show();
      history.add(e.inputType);
    });
    box.addEventListener("beforeinput", (e) => {
      if (!e.inputType.startsWith("history")) return;
      e.preventDefault();
      if (e.inputType === "historyUndo") history.undo(); else history.redo();
    });
    box.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onEnter(e.ctrlKey || e.metaKey); }
      else if (e.key === "Enter") { e.preventDefault(); breakLine(box); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); } // stay in the mode
      else if (e.key === "Backspace" && joinItems()) e.preventDefault();
      else if ((e.ctrlKey || e.metaKey) && /^[zy]$/i.test(e.key)) {
        e.preventDefault();
        if (e.key.toLowerCase() === "y" || e.shiftKey) history.redo(); else history.undo();
      }
      // Chrome's Ctrl+U is "view source", not underline, so do it here
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "u") { e.preventDefault(); document.execCommand("underline"); }
    });
    // only plain text comes in; its style is the one around the caret
    box.addEventListener("paste", (e) => {
      e.preventDefault();
      document.execCommand("insertText", false, e.clipboardData.getData("text/plain").replace(/\r/g, ""));
    });
    box.addEventListener("drop", (e) => e.preventDefault());
    // Clicking elsewhere applies; but pdf.js detaching the box mid-zoom, or using the bar, must not.
    const away = () => setTimeout(() => {
      const at = document.activeElement;
      if (document.hasFocus() && box.isConnected && at !== box && !bar.bar.contains(at) && editing?.box === box && !extending) finish(true);
    }, 0);
    box.addEventListener("blur", away);
    bar.bar.addEventListener("focusout", away);
    editing = { paras, pageNumber, box, bar, move: [0, 0], original: null, refusedKey };
    place();
    show();
    // read back once as opened from the PDF (computed styles need the box on the page)
    editing.original = readBox(box, paras).map((blocks) => JSON.stringify(blocks));
    editing.move = move;
    if (edits) { fill(box, paras, edits); renumber(box, paras); place(); show(); } // opened again
    history.add(); // the look it opens with
    if (paras.some(({ text }) => UNNAMED_LETTER.test(text))) askNames(editing, facesShown);
    box.focus();
    if (edits && from[0] === 0 && from[1] === found[0].caret) select(box, [paras.length - 1, Infinity]);
    else select(box, from, to);
  }

  /** Ask which letters those without text are. */
  async function askNames({ paras, box, bar }, facesShown) {
    const letters = await suggest(paras);
    await facesShown;
    if (editing?.box === box) bar.ask(letters.map((letter) => ({ ...letter, families: faces(letter.rawName) })));
  }

  /** Give letters the text the user says they are, and open the same paragraphs again with what was typed: it can use these letters now. */
  async function nameLetters(names) {
    if (!names.length) return;
    const { paras, pageNumber, move } = editing;
    const edits = editsOf(editing);
    close();
    const found = await name(paras, names, { isTyped: edits.some(Boolean) }); // nothing when it failed: then what was typed is still there, as it was
    if (active && !editing) open(found ?? paras, pageNumber, { edits: edits.some(Boolean) ? withNames(edits, paras, found ? names : []) : null, move });
  }

  /** The block the caret is in, and how far into it; null while words are selected. */
  function caret() {
    const selection = getSelection();
    const block = editing && selection.isCollapsed ? blockAt(editing.box, selection.anchorNode) : null;
    return block && { block, offset: offsetIn(block, selection.anchorNode, selection.anchorOffset) };
  }

  function onEnter(done) {
    const { box, paras } = editing;
    const block = blockAt(box, getSelection().focusNode);
    const isItem = block && paras[Number(block.dataset.para)].layout.itemLeft !== null && markerOf(block.textContent);
    if (done || !block) { finish(true); return; }
    if (isItem && isEmptyItem(block)) { // Enter on an empty item ends the list
      if (blocksOf(box).length > 1) block.remove();
      renumber(box, paras);
      finish(true);
    } else if (isItem) {
      if (!getSelection().isCollapsed) document.execCommand("delete");
      newItem(box, paras, blockAt(box, getSelection().anchorNode));
      box.dispatchEvent(new Event("input"));
    } else if (paras.length > 1 || blocksOf(box).length > 1) {
      document.execCommand("insertParagraph");
    } else {
      finish(true);
    }
  }

  /** Backspace right after a list marker joins the item to the one above it; true when it did. */
  function joinItems() {
    const at = caret();
    const above = at?.block.previousElementSibling;
    if (!above || at.offset !== markerOf(at.block.textContent)?.length) return false;
    getSelection().setBaseAndExtent(...positionIn(above, Infinity), ...positionIn(at.block, at.offset));
    document.execCommand("delete");
    return true;
  }

  // ---------- several paragraphs ----------

  let extending = false; // the box is about to open again with more in it, so losing the focus doesn't apply it
  /**
   * Take more of the page's paragraphs into the open box, with what's typed so far: up to the one at `point` (PDF user
   * space), or the next one below without it. `anchor` ([which paragraph, how many letters into it]): select from there.
   */
  async function extend(point, anchor = null) {
    if (!editing || editing.paras[0].isNew || extending) return;
    extending = true;
    try {
      const { paras, pageNumber, box, move, refusedKey } = editing;
      const all = await findAll(pageNumber - 1);
      if (editing?.box !== box) return;
      const known = (p) => paras.find((o) => o.starts.some((s) => p.starts.some((t) => String(s) === String(t))));
      const [first, last] = [all.findIndex(known), all.findLastIndex(known)];
      if (first === -1) return;
      const next = () => all.findIndex((p, i) => i > last && between(all, first, i).length > paras.length && between(all, first, i).at(-1) === p);
      const target = point ? all.indexOf(selectionBetween(all, point, point)?.paras[0]) : next();
      if (target === -1) { onNote("There's no more text below this on the page."); return; }
      const chosen = between(all, Math.min(first, target), Math.max(last, target)).map((p) => known(p)?.plain ?? p);
      const more = withSharedStyles(chosen);
      if (paras.some((p) => !chosen.includes(p.plain))) return; // it isn't in line with these
      const indexOf = (i) => chosen.indexOf(paras[i].plain);
      const at = all[target];
      const end = [chosen.indexOf(known(at)?.plain ?? at), point ? caretAt(at, point) : at.text.length];
      const options = { edits: forMore(editsOf(editing), paras, more), move, refusedKey, from: anchor ? [indexOf(anchor[0]), anchor[1]] : end, to: end };
      close();
      open(more, pageNumber, options);
    } finally {
      extending = false;
      editing?.box.focus();
    }
  }

  /** Change into copying `style`: the next paragraph clicked, or those dragged over, get it. Null ends it. */
  function paint(style) {
    painter = style;
    container.classList.toggle("text-painting", Boolean(style));
    onChange();
  }

  /** Give `paras` the copied style, words, links and all else staying. */
  async function paintOn(paras, pageNumber) {
    const { align, leading, family, ...look } = painter;
    paint(null);
    const shared = withSharedStyles(paras);
    const known = familiesOf(shared[0].fonts).includes(family); // shortcut: a font only another page has isn't brought along
    if (!known) onNote(`This page doesn't have the font ${family}, so its own font stays.`);
    const edits = shared.map((para) => [{ align: Number.isFinite(para.layout.right) ? align : para.layout.align, leading,
      runs: linkedRuns(para).map(({ text, style, link }) => ({ text, style, link, ...look, ...(known && { family }) })) }]);
    await send(shared, pageNumber, { edits, move: [0, 0] });
  }

  // ---------- picking ----------

  let picks = 0;
  const isFree = () => !editing || (editing.paras[0].isNew && isBlank(editing));
  async function pick(pageNumber, point, wasFree = isFree()) {
    const mine = ++picks;
    // a click that ends an edit only does that, unless it's on other text or in an empty cell
    const canAdd = painter ? null : wasFree ? "anywhere" : "cell";
    await finish(true); // clicking another paragraph applies the open edit first
    if (editing) return; // that edit didn't fit and was reopened; settle it first
    const para = await find(pageNumber - 1, point, { canAdd });
    if (!para || !active || editing || mine !== picks) return; // only the last of a double-click's two
    if (painter) await paintOn([para], pageNumber);
    else open([para], pageNumber);
  }

  const chosen = createSelection(viewer);
  /** From pressing the mouse on a page: a click picks what's there, a drag chooses several paragraphs. */
  function press(e, pageNumber) {
    const pageDiv = () => viewer.pageView(pageNumber)?.div;
    const start = viewer.pdfPoint(pageDiv(), e);
    const wasFree = isFree();
    let all = null; // the page's paragraphs (a promise), once it's a drag
    let latest = null;
    const choose = (paras) => {
      const selection = pageDiv() ? selectionBetween(paras, start, viewer.pdfPoint(pageDiv(), latest)) : null;
      if (selection) chosen.show(pageDiv(), pageNumber, selection);
      return selection;
    };
    const drag = (ev) => {
      if (!all && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < DRAG_FROM) return;
      latest = ev;
      all ??= finish(true).then(() => (editing ? [] : findAll(pageNumber - 1, start)));
      all.then((paras) => { if (latest === ev) choose(paras); }).catch(() => {}); // (reported where it's awaited, below)
    };
    const stop = async (ev) => {
      for (const [type, listener] of [["pointermove", drag], ["pointerup", stop], ["pointercancel", stop]]) window.removeEventListener(type, listener);
      if (!all) { if (ev.type === "pointerup") await pick(pageNumber, start); return; }
      const paras = await all;
      const isDone = ev.type === "pointerup" && active && !editing;
      const selection = isDone ? choose(paras) : null;
      latest = null;
      chosen.clear();
      if (!selection) { if (isDone) await pick(pageNumber, start, wasFree); return; } // nothing there to choose: like a click where it started
      if (painter) await paintOn(selection.paras, pageNumber);
      else open(selection.paras, pageNumber, { from: selection.from, to: selection.to });
    };
    window.addEventListener("pointermove", drag);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  }

  /** A drag that starts in the box and ends on other text takes that in too. */
  function watchLeaving({ box, pageNumber }) {
    window.addEventListener("pointerup", (e) => {
      const edge = box.getBoundingClientRect();
      const pageDiv = viewer.pageView(pageNumber)?.div;
      if (editing?.box !== box || !pageDiv || (e.clientY > edge.top - DRAG_FROM && e.clientY < edge.bottom + DRAG_FROM)) return;
      if (e.target.closest?.(".text-edit-bar")) return;
      const selection = getSelection();
      const block = blockAt(box, selection.anchorNode);
      if (block) extend(viewer.pdfPoint(pageDiv, e), [Number(block.dataset.para), offsetIn(block, selection.anchorNode, selection.anchorOffset)]);
    }, { once: true });
  }

  function onPress(e) {
    if (!active || e.button !== 0) return;
    if (e.target.closest?.(".text-edit-box")) { if (e.type === "pointerdown" && editing) watchLeaving(editing); return; }
    const pageDiv = e.target.closest?.(".page");
    if (!pageDiv || e.target.closest(".text-edit-bar, .picture-box")) return;
    e.preventDefault(); // no text selection while picking a paragraph
    e.stopPropagation();
    const pageNumber = Number(pageDiv.dataset.pageNumber);
    if (e.shiftKey && editing?.pageNumber === pageNumber && !editing.paras[0].isNew) extend(viewer.pdfPoint(pageDiv, e));
    else if (e.type === "click") pick(pageNumber, viewer.pdfPoint(pageDiv, e));
    else press(e, pageNumber);
  }
  // a finger going down may be the start of a scroll or a pinch, so touch waits for the tap
  container.addEventListener("pointerdown", (e) => { if (e.pointerType !== "touch") onPress(e); }, { capture: true });
  container.addEventListener("click", (e) => { if (e.pointerType === "touch") onPress(e); }, { capture: true });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && painter) { e.stopPropagation(); paint(null); } }, { capture: true });

  // pdf.js removes unknown children of a page when it re-renders it (e.g. on zoom)
  viewer.eventBus.on("pagerendered", ({ pageNumber }) => {
    if (editing?.pageNumber !== pageNumber) return;
    place();
    editing.box.style.background = behind(editing.paras[0], pageNumber); // (it may have opened before the page was drawn)
    editing.box.focus();
  });

  return {
    get active() { return active; },
    /** Whether a copied style waits for the paragraph that gets it. */
    get painting() { return Boolean(painter); },
    start() {
      active = true;
      container.classList.add("text-editing");
      onChange();
    },
    /** Leave the mode; an open edit is discarded. */
    stop() {
      if (!active) return;
      active = false;
      painter = null;
      container.classList.remove("text-painting");
      close();
      dropFaces();
      container.classList.remove("text-editing");
      onChange();
    },
  };
}

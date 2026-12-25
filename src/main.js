import "./styles.css";
import { createViewer, Tool, Param, HIGHLIGHT_COLORS, CancelledError } from "./viewer.js";
import { renderThumbs } from "./thumbs.js";
import { askForSignature } from "./signature.js";
import { printPdf } from "./print.js";
import { createRedactor } from "./redact.js";
import { createTextEditor } from "./textedit.js";
import { hasSameLines } from "./textedit-group.js";
import { loadSpelling } from "./textedit-spell.js";
import { createPictureEditor } from "./picture-ui.js";
import { createReplacer, signature } from "./findreplace-ui.js";
import { createDefiner } from "./define.js";
import { createFormDesigner } from "./formdesign.js";
import { createThemeMenu } from "./theme.js";
import { createRecent } from "./recent.js";
import { createRecentView } from "./recent-ui.js";
import {
  applyPageOrder, deletePages, rotatePages, extractPages, mergePdfs,
} from "./pageops.js";

const $ = (sel) => document.querySelector(sel);
const app = $("#app");
const tabStrip = $("#tabs");
const thumbList = $("#thumbs");
const searchInput = $("#search");
const searchCount = $("#search-count");
const pageInput = $("#page-num");
const pageTotal = $("#page-total");
const zoomLabel = $("#zoom-label");

/** @type {{id:number, name:string, bytes:Uint8Array, dirty:boolean, undoStack?:Uint8Array[], redoStack?:Uint8Array[]}[]} */
const tabs = [];
let active = null; // the tab whose document the viewer shows
let activeDoc = null; // its pdf.js document
let nextId = 1;
let thumbs = null;

const viewer = createViewer($("#viewer"), { askPassword });

// ---------- feedback ----------
let toastTimer;
function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

function askPassword(wasWrong) {
  const dialog = $("#password-dialog");
  const input = dialog.querySelector("input");
  dialog.querySelector(".dialog-error").hidden = !wasWrong;
  input.value = "";
  dialog.returnValue = ""; // Escape keeps the previous value otherwise
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      resolve(dialog.returnValue === "ok" ? input.value : null);
    }, { once: true });
  });
}

// ---------- one-at-a-time queue ----------
// Every action that reads or replaces the viewer's document (tab switches, page edits,
// save, close) runs here in order, so `active` and the viewer's document never disagree.
let queue = Promise.resolve();
let pending = 0;
function serial(task) {
  pending++;
  thumbList.inert = true; // page indices on screen may be stale until the queue drains
  queue = queue
    .then(task)
    .catch((err) => toast(err.message))
    .finally(() => { if (--pending === 0) thumbList.inert = false; });
  return queue;
}

// ---------- tabs ----------
function renderTabs() {
  tabStrip.replaceChildren(...tabs.map((tab) => {
    const el = document.createElement("div");
    el.className = "tab" + (tab === active ? " active" : "");
    el.setAttribute("role", "tab");
    el.setAttribute("aria-selected", String(tab === active));
    el.innerHTML = `<button class="tab-name"></button>
      <button class="tab-close" aria-label="Close">×</button>`;
    el.querySelector(".tab-name").textContent = (tab.dirty ? "● " : "") + tab.name;
    el.querySelector(".tab-name").title = tab.name;
    el.querySelector(".tab-name").onclick = () => serial(() => showTab(tab));
    el.querySelector(".tab-close").onclick = () => serial(() => closeTabNow(tab));
    return el;
  }));
  // home: the start screen shown over open documents (Home button); they stay open underneath
  const home = atHome && tabs.length > 0;
  app.classList.toggle("empty", tabs.length === 0 || home);
  app.classList.toggle("home", home);
  // the phone's documents button shows how many are open; their names are in its menu
  $(".doc-count").textContent = tabs.length ? String(tabs.length) : "";
}

/** Keep annotations/form input when leaving a tab. */
async function stashActive() {
  if (!active || !viewer.hasEdits()) return;
  if (viewer.isModified()) active.dirty = true; // read first: saving resets pdf.js's flag
  active.bytes = await viewer.currentBytes(active.bytes);
}

let atHome = false;
function goHome() { atHome = true; replacer.close(); renderTabs(); }

/** Show an open tab; the one already loaded behind the start screen comes back as it was, without reopening. */
async function showTab(tab) {
  if (tab !== active) return activateNow(tab);
  atHome = false;
  renderTabs();
}

async function activateNow(tab, { keepView = false } = {}) {
  atHome = false;
  redactor.stop(); // marks and open edits belong to the document being replaced
  textEditor.stop();
  if (active !== tab) formDesigner.stop(); // the designer stays on while its own changes reopen the file
  if (active && active !== tab) {
    active.view = viewer.view; // so switching back returns to the same page, not page 1
    await stashActive();
  }
  active = tab;
  renderTabs();
  thumbs?.destroy();
  thumbs = null;
  try {
    const doc = await viewer.open(tab.bytes, { keepView, view: keepView ? null : tab.view });
    thumbs = renderThumbs(thumbList, doc, pageHandlers);
    pageTotal.textContent = `/ ${doc.numPages}`;
    pageInput.max = doc.numPages;
    // a restored page may already have been reached before the box and the new thumbs existed
    pageInput.value = viewer.view.page;
    thumbs.setActive(viewer.view.page);
    if (searchInput.value) viewer.find(searchInput.value);
    activeDoc = doc;
    replacer.refresh();
    return doc;
  } catch (err) {
    if (!(err instanceof CancelledError)) toast(`Couldn't open “${tab.name}”: ${err.message}`);
    await removeTabNow(tab);
  }
}

/**
 * Open `bytes` in a new tab; returns the pdf.js document, or undefined if it couldn't be opened.
 * `path` (desktop app only) is the file on disk, where the Save dialog starts.
 */
async function addTabNow(name, bytes, { dirty = false, path = null } = {}) {
  const tab = { id: nextId++, name, bytes, dirty, path };
  tabs.push(tab);
  return activateNow(tab);
}

async function removeTabNow(tab) {
  const i = tabs.indexOf(tab);
  if (i !== -1) tabs.splice(i, 1);
  if (active === tab) {
    active = null;
    const next = tabs[Math.min(i, tabs.length - 1)];
    if (next) await activateNow(next);
    else { thumbs?.destroy(); thumbs = null; activeDoc = null; replacer.close(); await viewer.close(); }
  }
  renderTabs();
}

async function closeTabNow(tab) {
  const unsaved = tab.dirty || (tab === active && viewer.isModified());
  if (unsaved && !confirm(`Close “${tab.name}” without saving?`)) return;
  await removeTabNow(tab);
}

// ---------- files ----------
const isPdf = (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
const isWord = (f) => /\.docx$/i.test(f.name)
  || f.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const PICTURE = /\.(jpe?g|png|webp|gif|bmp|heic|heif|svg)$/i;
const isImage = (f) => /^image\/(jpeg|png|webp|gif|bmp|heic|heif|svg\+xml)$/.test(f.type) || PICTURE.test(f.name);

/** All pictures picked together, as one PDF with a page each, named after the first. */
async function picturesToPdf(pictures) {
  const { imagesToPdf, pictureFromFile } = await import("./image-to-pdf.js");
  const bytes = await imagesToPdf(await Promise.all(pictures.map(pictureFromFile)));
  return { name: pictures[0].name.replace(/\.[^.]+$/, ".pdf"), bytes, converted: true };
}

/** PDFs as they are; Word files and pictures converted to PDF (marked `converted`, as they aren't saved yet). */
async function readFiles(fileList) {
  const all = [...fileList];
  const usable = all.filter((f) => isPdf(f) || isWord(f));
  const pictures = all.filter(isImage);
  if (usable.length + pictures.length < all.length) toast("Only PDF, Word (.docx) and picture files can be opened.");
  const read = await Promise.allSettled([...usable.map(async (f) => {
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (isPdf(f)) return { name: f.name, bytes };
    const { docxToPdf } = await import("./convert.js"); // MuPDF is large; load only when used
    return { name: f.name.replace(/\.docx$/i, ".pdf"), bytes: await docxToPdf(bytes), converted: true };
  }), ...(pictures.length ? [picturesToPdf(pictures)] : [])]);
  for (const r of read) if (r.status === "rejected") toast(r.reason.message);
  return read.filter((r) => r.status === "fulfilled").map((r) => r.value);
}

/** `paths` (desktop app): file name → its place on disk (the Save dialog starts there). */
async function openFiles(fileList, paths = new Map()) {
  for (const { name, bytes, converted } of await readFiles(fileList)) {
    serial(async () => {
      const doc = await addTabNow(name, bytes, { dirty: !!converted, path: converted ? null : paths.get(name) });
      if (doc) recentView.remember(name, bytes, doc);
    });
  }
}

// ---------- desktop app (Electron; window.quireDesktop comes from electron/preload.cjs) ----------
const desktop = window.quireDesktop;

/** Files from the desktop app ({name, path, bytes}) opened like picked files, remembering their paths. */
function openDesktopFiles(files) {
  if (!files.length) return;
  openFiles(files.map((f) => new File([f.bytes], f.name)), new Map(files.map((f) => [f.name, f.path])));
}

const chooseFiles = () => (desktop ? desktop.open().then(openDesktopFiles) : openInput.click());

if (desktop) {
  desktop.initialFiles().then(openDesktopFiles); // a double-clicked PDF that started Quire
  desktop.onOpenFiles(openDesktopFiles); // ones double-clicked while it's open
}

// ---------- Android app (Capacitor injects window.Capacitor; src/mobile.js does the native parts) ----------
const mobile = window.Capacitor?.isNativePlatform?.() ? import("./mobile.js") : null;

/** The phone layout (styles in `.android`): bar on top, tools at the bottom, page number on the page. */
function layOutForPhone() {
  document.documentElement.classList.add("android");
  const top = $(".topbar");
  for (const id of ["#undo", "#redo"]) { $(id).classList.add("doc-only"); top.insertBefore($(id), $("#save")); }
  top.append($(".more-button")); // ⋮ after Save
  $("#docs-menu").append(tabStrip);
  // search docks at the bottom, opened from ⋮ → Search, with previous/next match buttons
  const findBar = $("#find-bar");
  findBar.prepend($(".search"));
  const step = (previous) => { if (searchInput.value) viewer.find(searchInput.value, { again: true, previous }); };
  $("#show-search").onclick = () => { findBar.hidden = false; searchInput.focus(); searchInput.select(); };
  $("#find-prev").onclick = () => step(true);
  $("#find-next").onclick = () => step(false);
  $("#find-close").onclick = () => { findBar.hidden = true; searchInput.value = ""; viewer.find(""); searchInput.blur(); };
  const pill = $(".page-nav");
  pill.classList.add("page-pill");
  $(".workspace").append(pill);
  const workspace = $(".workspace");
  $("#show-pages").onclick = () => workspace.classList.toggle("pages-open");
  thumbList.addEventListener("click", (e) => { if (e.target.closest(".thumb-page")) workspace.classList.remove("pages-open"); });
  $("#viewer").addEventListener("pointerdown", () => workspace.classList.remove("pages-open"));
  $("#show-theme").onclick = () => $("#theme-menu").showPopover();
}

if (mobile) {
  layOutForPhone();
  mobile.then((m) => m.listenForFiles(
    ({ name, bytes }) => openFiles([new File([bytes], name)]),
    (name, why) => toast(`Couldn't open “${name}”: ${why}.`),
  )).catch((err) => toast(err.message));
}

const shareActive = () => serial(async () => {
  if (!active || !mobile) return;
  (await mobile).shareFile(active.name, await viewer.currentBytes(active.bytes));
});

// ---------- recent files ----------
const recent = createRecent();
const recentView = createRecentView({
  recent,
  cards: $(".recent-cards"),
  section: $(".recent"),
  menu: $("#recent-menu"),
  onOpen: (entry) => serial(async () => {
    const open = tabs.find((t) => t.name === entry.name);
    if (open) { await showTab(open); return; }
    const bytes = await recent.load(entry.id);
    if (!bytes) { toast(`“${entry.name}” is no longer kept on this device.`); return; }
    const doc = await addTabNow(entry.name, bytes);
    if (doc) recentView.remember(entry.name, bytes, doc);
  }),
});

const saveActive = () => serial(async () => {
  if (!active) return;
  const bytes = await viewer.currentBytes(active.bytes);
  // always ask where, like other editors; the desktop dialog starts at the file it came from
  const saved = await saveBytes(bytes, active.path ?? active.name);
  if (!saved) return;
  if (saved.path) { active.path = saved.path; active.name = saved.name; }
  active.bytes = bytes;
  active.dirty = false;
  viewer.markSaved();
  renderTabs();
  toast(saved.place ? `Saved to ${saved.place}/${saved.name}.` : "Saved.");
  if (activeDoc) recentView.remember(active.name, bytes, activeDoc); // reopening gives the saved version
});

const PDF_FILE = { description: "PDF document", type: "application/pdf", extension: ".pdf" };
const WORD_FILE = { description: "Word document", extension: ".docx",
  type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };

/**
 * Ask where to save and write the file: true, (desktop app) {path, name}, (Android) {name, place};
 * false/null if cancelled.
 */
async function saveBytes(bytes, name, file = PDF_FILE) {
  if (desktop) return desktop.saveAs(name, bytes, file.extension);
  // shortcut: Android saves into Documents/Quire without asking; a folder picker needs a native plugin
  if (mobile) return (await mobile).saveToDocuments(name, bytes);
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: file.description, accept: { [file.type]: [file.extension] } }],
      });
      const out = await handle.createWritable();
      await out.write(bytes);
      await out.close();
      return true;
    } catch (err) {
      if (err.name === "AbortError") return false;
      throw new Error(`Save failed: ${err.message}`);
    }
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: file.type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return true;
}

// ---------- document history (undo/redo for changes that rewrite the file) ----------
const HISTORY_LIMIT = 20; // whole-file snapshots, so keep memory bounded on big PDFs

/** Give a tab new document bytes, remembering `before` so Undo can bring it back. */
function changeBytes(tab, before, after) {
  tab.undoStack = [...(tab.undoStack ?? []), before].slice(-HISTORY_LIMIT);
  tab.redoStack = [];
  tab.bytes = after;
  tab.dirty = true;
}

/** Undo (back) or redo: pdf.js's own annotation steps first, then whole-document changes. */
const stepHistory = (back) => serial(async () => {
  if (!active) return;
  const tab = active;
  const [from, to] = back ? ["undoStack", "redoStack"] : ["redoStack", "undoStack"];
  if ((back ? viewer.canUndo() : viewer.canRedo()) || !tab[from]?.length) {
    if (back) viewer.undo(); else viewer.redo();
    return;
  }
  const wasEditingText = textEditor.active;
  tab[to] = [...(tab[to] ?? []), await viewer.currentBytes(tab.bytes)];
  tab.bytes = tab[from].at(-1);
  tab[from] = tab[from].slice(0, -1);
  tab.dirty = true;
  await activateNow(tab, { keepView: true });
  if (wasEditingText) textEditor.start(); // reopening ended the mode
});

// ---------- page operations ----------
const editPages = (op) => serial(async () => {
  if (!active) return;
  const tab = active;
  const bytes = await viewer.currentBytes(tab.bytes);
  changeBytes(tab, bytes, await op(bytes));
  await activateNow(tab, { keepView: true });
});

const baseName = (name) => name.replace(/\.pdf$/i, "");

const pageHandlers = {
  onSelect: (i) => viewer.goToPage(i + 1),
  onRotate: (i) => editPages((b) => rotatePages(b, [i], 90)),
  onDelete: (i) => editPages((b) => deletePages(b, [i])),
  onMove: (from, to) => editPages((b) => {
    const order = [...Array(viewer.pageCount).keys()];
    order.splice(to, 0, order.splice(from, 1)[0]);
    return applyPageOrder(b, order);
  }),
  onExtract: (i) => serial(async () => {
    if (!active) return;
    const bytes = await extractPages(await viewer.currentBytes(active.bytes), [i]);
    await addTabNow(`${baseName(active.name)} – page ${i + 1}.pdf`, bytes, { dirty: true });
  }),
};

async function combineWith(fileList) {
  const files = await readFiles(fileList);
  if (!files.length) return;
  if (!tabs.length) return openFiles(fileList);
  await editPages((b) => mergePdfs([b, ...files.map((f) => f.bytes)]));
}

// ---------- compare ----------
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Compares the open document (the new version) with `older` {name, bytes}; the report opens in a new tab. */
const compareWith = (older) => serial(async () => {
  if (!active) return;
  const newer = { name: active.name, bytes: await viewer.currentBytes(active.bytes) };
  toast(`Comparing “${newer.name}” with “${older.name}”…`);
  const { compareDocuments, buildReport } = await import("./compare.js"); // MuPDF is large; load only when used
  const result = await compareDocuments(older.bytes, newer.bytes);
  const report = await buildReport(older.bytes, newer.bytes, result, { oldName: older.name, newName: newer.name });
  await addTabNow(`Compare – ${baseName(older.name)} vs ${baseName(newer.name)}.pdf`, report);
  const pages = result.pairs.filter((p) => p.old.removed.length || p.new.added.length || p.visual.length).length;
  toast(pages ? `${plural(result.removed, "word")} removed, ${plural(result.added, "word")} added; ${plural(pages, "page")} with changes.`
    : "No differences found.");
});

/** Asks which earlier version to compare with: another open tab, or a file. */
function chooseComparison() {
  if (!active) return;
  const others = tabs.filter((t) => t !== active);
  if (!others.length) { compareInput.click(); return; }
  const dialog = $("#compare-dialog");
  dialog.querySelector("[data-compare-name]").textContent = active.name;
  const choices = dialog.querySelector(".compare-choices");
  choices.replaceChildren(choices.querySelector("legend"), ...others.map((t, i) => {
    const label = document.createElement("label");
    const radio = Object.assign(document.createElement("input"), { type: "radio", name: "older", value: String(t.id), checked: i === 0 });
    label.append(radio, ` ${t.name}`);
    return label;
  }));
  dialog.querySelector("[data-compare-file]").onclick = () => { dialog.close(); compareInput.click(); };
  dialog.onclose = () => {
    if (dialog.returnValue !== "ok") return;
    const id = Number(dialog.querySelector("input[name=older]:checked")?.value);
    const older = tabs.find((t) => t.id === id);
    if (older) compareWith({ name: older.name, bytes: older.bytes });
  };
  dialog.returnValue = "";
  dialog.showModal();
}

// ---------- tools, search, zoom, paging ----------
function setTool(mode) {
  redactor.stop();
  textEditor.stop();
  formDesigner.stop();
  viewer.setTool(mode);
  markTool(mode);
}
let currentTool = Tool.SELECT;
function markTool(mode) {
  currentTool = mode;
  for (const b of document.querySelectorAll("[data-tool]")) {
    b.setAttribute("aria-pressed", String(Tool[b.dataset.tool] === mode));
  }
  renderStyleBar(Object.keys(Tool).find((name) => Tool[name] === mode));
  syncSelectButton();
}

// ---------- pen / text / highlight style ----------
const PEN_COLORS = ["#000000", "#1d4ed8", "#dc2626", "#15803d", "#ea580c", "#7c3aed"];
let toolStyles = {
  DRAW: { colors: PEN_COLORS, color: "#000000", colorParam: Param.INK_COLOR,
    sizeParam: Param.INK_THICKNESS, min: 1, max: 20, size: 3 },
  TEXT: { colors: PEN_COLORS, color: "#000000", colorParam: Param.FREETEXT_COLOR,
    sizeParam: Param.FREETEXT_SIZE, min: 8, max: 72, size: 14 },
  HIGHLIGHT: { colors: Object.values(HIGHLIGHT_COLORS), color: HIGHLIGHT_COLORS.yellow,
    colorParam: Param.HIGHLIGHT_COLOR },
};
for (const s of Object.values(toolStyles)) {
  viewer.setStyle(s.colorParam, s.color);
  if (s.sizeParam) viewer.setStyle(s.sizeParam, s.size);
}

const styleBar = $("#style-bar");
const sizeInput = $("#style-size");
let styledTool = null;

function updateStyle(name, change) {
  toolStyles = { ...toolStyles, [name]: { ...toolStyles[name], ...change } };
  const s = toolStyles[name];
  if ("color" in change) viewer.setStyle(s.colorParam, s.color);
  if ("size" in change) viewer.setStyle(s.sizeParam, s.size);
  renderStyleBar(name);
}

function renderStyleBar(name) {
  styledTool = name;
  const s = toolStyles[name];
  styleBar.hidden = !s;
  if (!s) return;
  styleBar.querySelector(".swatches").replaceChildren(...s.colors.map((color) => {
    const b = document.createElement("button");
    b.className = "swatch";
    b.style.background = color;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(color === s.color));
    b.setAttribute("aria-label", `Color ${color}`);
    b.onclick = () => updateStyle(name, { color });
    return b;
  }));
  sizeInput.parentElement.hidden = !s.sizeParam;
  if (s.sizeParam) Object.assign(sizeInput, { min: s.min, max: s.max, value: s.size });
}
sizeInput.oninput = () => {
  if (toolStyles[styledTool]?.sizeParam) updateStyle(styledTool, { size: Number(sizeInput.value) });
};

// ---------- sign & print ----------
async function signDocument() {
  if (!active) return;
  const file = await askForSignature();
  if (file) serial(() => viewer.addImage(file));
}

const recognizeText = () => serial(async () => {
  if (!active) return;
  const tab = active;
  const { ocrPdf } = await import("./ocr.js"); // large; load only when used
  const bytes = await viewer.currentBytes(tab.bytes);
  const result = await ocrPdf(bytes, (n, total) => toast(`Recognizing text… page ${n} of ${total}`));
  if (!result.bytes) { toast("This PDF already has selectable text on every page."); return; }
  changeBytes(tab, bytes, result.bytes);
  await activateNow(tab, { keepView: true });
  const plural = (n) => `${n} page${n === 1 ? "" : "s"}`;
  toast(`Text recognized on ${plural(result.recognized)}.`
    + (result.skipped ? ` ${plural(result.skipped)} already had text.` : ""));
});

const kb = (n) => (n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

const compressDocument = () => serial(async () => {
  if (!active) return;
  const tab = active;
  const { compressPdf } = await import("./compress-pdf.js"); // MuPDF is large; load only when used
  const bytes = await viewer.currentBytes(tab.bytes);
  const result = compressPdf(bytes);
  if (!result.bytes) { toast("This PDF is already as small as Quire can make it."); return; }
  changeBytes(tab, bytes, result.bytes);
  await activateNow(tab, { keepView: true });
  const saved = Math.round((1 - result.after / result.before) * 100);
  toast(`Compressed ${kb(result.before)} → ${kb(result.after)} (${saved}% smaller). Save to keep it.`);
});

const makePdfA = () => serial(async () => {
  if (!active) return;
  const tab = active;
  const { toPdfA } = await import("./pdfa.js"); // MuPDF is large; load only when used
  const bytes = await viewer.currentBytes(tab.bytes);
  const result = toPdfA(bytes);
  if (!result.bytes) { toast(`Quire can't make this a PDF/A: ${result.problems.join("; ")}.`); return; }
  changeBytes(tab, bytes, result.bytes);
  await activateNow(tab, { keepView: true });
  const fonts = result.replacedFonts.length
    ? ` Fonts that weren't in the file were added (${result.replacedFonts.join(", ")}).` : "";
  toast(`Made a PDF/A-2b.${fonts} Save to keep it; do this last, as later edits may undo it.`);
});

const exportWord = () => serial(async () => {
  if (!active) return;
  const tab = active;
  toast("Converting to Word…");
  const { pdfToDocx } = await import("./pdf-to-docx.js"); // MuPDF and docx are large; load only when used
  const docx = await pdfToDocx(await viewer.currentBytes(tab.bytes));
  if (await saveBytes(docx, `${baseName(tab.name)}.docx`, WORD_FILE)) toast("Saved as a Word document.");
});

// ---------- redaction ----------
const redactBar = $("#redact-bar");
const redactor = createRedactor(viewer, $("#viewer"), () => {
  const n = redactor.marks.length;
  $("#redact").setAttribute("aria-pressed", String(redactor.active));
  redactBar.hidden = !redactor.active;
  $("#redact-hint").textContent = n
    ? `${n} area${n === 1 ? "" : "s"} marked · click one to unmark`
    : "Drag over anything you want removed";
  $("#redact-apply").disabled = !n;
  syncSelectButton();
});

function startRedacting() {
  if (!active) return;
  setTool(Tool.SELECT);
  redactor.start();
}

const applyRedaction = () => serial(async () => {
  const marks = redactor.marks;
  if (!active || !marks.length) return;
  const tab = active;
  toast("Removing marked content…");
  const { redactPdf } = await import("./redact-pdf.js"); // MuPDF is large; load only when used
  const before = await viewer.currentBytes(tab.bytes);
  changeBytes(tab, before, redactPdf(before, marks));
  await activateNow(tab, { keepView: true });
  toast(`Permanently removed ${marks.length} area${marks.length === 1 ? "" : "s"}. Save to keep the result.`);
});

// ---------- edit text ----------
const loadTextEdit = () => import("./textedit-pdf.js"); // MuPDF is large; load only when used
const loadPictures = () => import("./pdf-pictures.js");
// a picture clicked in Edit text mode
const pictureEditor = createPictureEditor(viewer, {
  commit: (picture, { box, file, remove }) => serial(async () => {
    const { tab, bytes } = picture;
    if (tab !== active) return;
    const [{ changePicture }, { pictureFromFile }] = await Promise.all([loadPictures(), import("./image-to-pdf.js")]);
    const result = await changePicture(bytes, picture, { box, remove, image: file && await pictureFromFile(file) });
    changeBytes(tab, bytes, result.bytes);
    await activateNow(tab, { keepView: true });
    textEditor.start(); // reopening the document ended the mode
    if (result.picture) pictureEditor.open({ ...result.picture, tab, bytes: result.bytes });
  }),
});

const SLOW_EDIT = 4; // paragraphs changed together that take long enough to say so
const EDIT_HINT = $("#text-bar .context-label").textContent;
const textEditor = createTextEditor(viewer, $("#viewer"), {
  async find(pageIndex, point, { canAdd }) {
    let found = null;
    const hadPicture = pictureEditor.isOpen;
    await pictureEditor.finish(); // a click elsewhere lets go of a picture
    pictureEditor.close(); // (applying a move picks it again)
    await serial(async () => {
      if (!active) return;
      const tab = active;
      const bytes = await viewer.currentBytes(tab.bytes);
      const { findParagraph, newParagraph } = await loadTextEdit();
      const text = findParagraph(bytes, pageIndex, point);
      if (!text) {
        const picture = await (await loadPictures()).findPicture(bytes, pageIndex, point);
        if (picture && !picture.isBackground) { pictureEditor.open({ ...picture, tab, bytes }); return; }
      }
      const added = !text && canAdd && !hadPicture ? newParagraph(bytes, pageIndex, point) : null;
      const para = text ?? (canAdd === "cell" && !added?.layout.cell ? null : added);
      if (!para) return;
      if (para.isOverWords) toast("These words are part of a picture, so they can't be changed here: what you type is added on top. To change them, use Tools → To Word.");
      else if (para.isPicture) toast("This page is a picture, so the words in it can't be changed here: what you type is added on top. To change them, use Tools → Recognize text, then Tools → To Word.");
      found = { ...para, tab, bytes }; // replace exactly what was read
    });
    return found;
  },
  async findAll(pageIndex, from) {
    let found = [];
    await serial(async () => {
      if (!active) return;
      const tab = active;
      const bytes = await viewer.currentBytes(tab.bytes);
      const { paragraphsOn } = await loadTextEdit();
      found = paragraphsOn(bytes, pageIndex, from).map((para) => ({ ...para, tab, bytes }));
    });
    return found;
  },
  async suggest(paras) {
    const [{ suggestLetters }, spelling] = await Promise.all([import("./lettershapes.js"), loadSpelling().catch(() => null)]); // (without the words it goes by the shapes alone)
    return suggestLetters(paras[0].bytes, paras, spelling?.isKnown);
  },
  name: (paras, names, { isTyped }) => serial(async () => {
    const [{ tab, bytes, pageIndex }] = paras;
    if (tab !== active) return null;
    const [{ findParagraph }, { nameLetters }] = await Promise.all([loadTextEdit(), import("./textedit-fonts.js")]);
    const named = nameLetters(bytes, pageIndex, names);
    const found = paras.map(({ point }) => findParagraph(named, pageIndex, point));
    if (!found.every((now, i) => now && (!isTyped || hasSameLines(paras[i], now)))) {
      toast("With these letters this text is a list, which what you typed doesn't fit. Apply what you typed first, then click the text again.");
      return null;
    }
    changeBytes(tab, bytes, named);
    await activateNow(tab, { keepView: true });
    textEditor.start(); // reopening the document ended the mode
    toast("These letters have their text now, so they can be searched, copied and typed.");
    return found.map((now) => ({ ...now, tab, bytes: named }));
  }),
  commit: (paras, { edits, move, close, row }, { force }) => serial(async () => {
    const [para] = paras;
    if (para.tab !== active) return undefined; // the tab changed meanwhile; drop the edit
    const { replaceParagraphs } = await import("./textedit-several.js");
    let result;
    const count = edits.filter(Boolean).length;
    if (count >= SLOW_EDIT) {
      toast(`Changing ${count} paragraphs…`);
      await new Promise((resolve) => { requestAnimationFrame(() => setTimeout(resolve, 0)); }); // shown before the work holds up the page
    }
    try {
      result = await replaceParagraphs(para.bytes, paras, edits,
        { allowOverflow: force || (para.isNew === true && !para.layout.cell), move, close, row }); // new text goes exactly where it was put; in a table its row makes room
    } catch (err) {
      if (!err.unsupported) throw err;
      toast(err.message);
      return { retype: true };
    }
    if (!result.bytes) {
      const n = result.overflowLines;
      toast(`${paras.some((p) => p.layout.cell) ? "Its row in the table can't get that tall here."
        : `This needs about ${n} more line${n === 1 ? "" : "s"} than there's room for, and it can't continue on a new page here (it's inside a box, or the page is turned).`} `
        + "Shorten it, or apply it again to place it anyway (it will overlap the text below).");
      return { overflowLines: n };
    }
    changeBytes(para.tab, para.bytes, result.bytes);
    await activateNow(para.tab, { keepView: true });
    textEditor.start(); // reopening the document ended the mode; stay in it for the next paragraph
    const notes = [];
    const { newPage, lastPage } = result;
    const next = para.pageIndex + 2;
    if (lastPage !== null && newPage !== null && newPage <= lastPage) {
      notes.push(`It didn't all fit, so the rest continues on page ${next} and the pages after it.`);
    } else if (lastPage !== null) {
      notes.push(`It didn't all fit, so the rest runs on into page ${next}${lastPage + 1 > next ? `, which moves the text on the pages up to ${lastPage + 1}` : ""}`
        + `${newPage !== null ? `; the rest is on a new page ${newPage + 1}` : ""}.`);
    } else if (newPage !== null) notes.push(`It didn't all fit, so the rest continues on a new page ${newPage + 1}.`);
    if (result.overflows) notes.push("The text may now overlap what's below it.");
    if (result.changedBangla) notes.push("Bangla in the edited text is now in Noto Sans Bengali: PDFs don't keep what's needed to join its letters in their own font.");
    if (!result.usedOwnFont) notes.push("This document's font couldn't be reused, so a similar standard font was used.");
    else if (result.fallbackChars.length) {
      notes.push(`The document's font has no “${result.fallbackChars.join(" ")}”, so a similar font was used for ${result.fallbackChars.length === 1 ? "it" : "them"}.`);
    }
    if (notes.length) toast(notes.join(" "));
    else if (count >= SLOW_EDIT) $("#toast").hidden = true;
    return { place: result.place };
  }),
  onNote: toast,
  onChange: () => {
    $("#text-bar .context-label").textContent = textEditor.painting ? "Click a paragraph, or drag over several, to give them the copied style. Esc cancels." : EDIT_HINT;
    $("#edit-text").setAttribute("aria-pressed", String(textEditor.active));
    $("#text-bar").hidden = !textEditor.active;
    if (!textEditor.active) pictureEditor.close();
    syncSelectButton();
  },
});

// ---------- find & replace ----------
const loadReplace = () => import("./findreplace.js"); // MuPDF is large; load only when used
const refit = () => { if (viewer.fitsWidth) viewer.fitWidth(); }; // the page re-fits when a panel narrows the view
const replacer = createReplacer($(".workspace"), {
  async find(query, options) {
    let found = null;
    await serial(async () => {
      if (!active) return;
      const { bytes } = active; // (unsaved notes aren't in these, but they don't change the page's words either)
      const { countHidden, findAll } = await loadReplace();
      found = { matches: await findAll(bytes, query, options), hidden: await countHidden(bytes, query, options) };
    });
    return found;
  },
  replace: ({ query, options, ids, seen, replacement }, onProgress) => serial(async () => {
    if (!active) return;
    const tab = active;
    const { findAll, replaceAll } = await loadReplace();
    const before = await viewer.currentBytes(tab.bytes);
    const matches = await findAll(before, query, options);
    if (signature(matches) !== seen) { toast("The document changed meanwhile. Check the list, then replace again."); return; }
    const nextFrame = () => new Promise((resolve) => setTimeout(resolve)); // let the progress show
    const { bytes, replaced, lookalikes, problems } = await replaceAll(before, matches.filter((m) => ids.has(m.id)), replacement,
      (done, total) => { onProgress(done, total); return nextFrame(); });
    if (replaced) {
      const wasEditingText = textEditor.active;
      changeBytes(tab, before, bytes);
      await activateNow(tab, { keepView: true });
      if (wasEditingText) textEditor.start(); // reopening ended the mode
    }
    const missed = ids.size - replaced;
    toast(`${replaced ? `Replaced ${replaced}. Undo brings ${replaced === 1 ? "it" : "them all"} back.` : "Nothing was replaced."}`
      + (lookalikes ? ` In ${plural(lookalikes, "place")} the document's font lacks some of the letters, so a similar one was used.` : "")
      + (missed ? ` ${missed} couldn't be changed: ${problems.join("; ")}.` : ""));
  }),
  goTo: (pageIndex) => viewer.goToPage(pageIndex + 1),
  onChange: () => {},
  onResize: refit,
});
function openReplacer() {
  if (!active || atHome) return;
  formDesigner.stop(); // its panel is in the same place
  replacer.open();
}

// Double-click a word while reading (Select tool, no edit mode) to look it up offline.
createDefiner($("#viewer"), $(".workspace"), () => currentTool === Tool.SELECT && !redactor.active && !textEditor.active && !formDesigner.active && !replacer.active, refit);

// ---------- form designer ----------
const loadForms = () => import("./forms.js"); // pdf-lib's form code is only needed while designing

/** Runs a form change on the open document as one undoable step; resolves to `op`'s extra result. */
const editForm = (op) => serial(async () => {
  const tab = active;
  const before = await viewer.currentBytes(tab.bytes);
  const [after, result] = await op(await loadForms(), before);
  changeBytes(tab, before, after);
  await activateNow(tab, { keepView: true });
  return result;
});

function syncFormBar() {
  $("#form-design").setAttribute("aria-pressed", String(formDesigner.active));
  $("#form-bar").hidden = !formDesigner.active;
  for (const b of document.querySelectorAll("[data-field-type]")) b.setAttribute("aria-pressed", String(b.dataset.fieldType === formDesigner.type));
  syncSelectButton();
}

const formDesigner = createFormDesigner(viewer, $("#viewer"), $(".workspace"), {
  list: async () => (active ? (await loadForms()).listFields(await viewer.currentBytes(active.bytes)) : []),
  add: (spec) => editForm(async (f, b) => { const r = await f.addField(b, spec); return [r.bytes, r.name]; }),
  update: (name, changes) => editForm(async (f, b) => [await f.updateField(b, name, changes)]),
  remove: (name) => editForm(async (f, b) => [await f.removeField(b, name)]),
  onChange: syncFormBar,
  onResize: refit,
});

function startFormDesign() {
  if (!active) return;
  setTool(Tool.SELECT);
  replacer.close();
  formDesigner.start();
  toast("Drag on the page to add the chosen field (or just click). Click a field to change it, drag it to move it, drag its corner to resize. Delete removes it.");
}

// Redact and Edit text are modes of their own, so Select shouldn't look pressed during them.
function syncSelectButton() {
  if (redactor.active || textEditor.active || formDesigner.active) $('[data-tool="SELECT"]').setAttribute("aria-pressed", "false");
}

function startTextEditing() {
  if (!active) return;
  setTool(Tool.SELECT);
  textEditor.start();
  if (document.documentElement.classList.contains("android")) toast("Tap text or a picture to change it, or an empty spot to add new text. ✓ applies.");
  else toast("Click text or a picture to change it, drag over several paragraphs, or click an empty spot to add new text. Ctrl+Enter applies, Shift+Enter adds a line break, Esc cancels.");
}

const printActive = () => serial(async () => {
  if (!active) return;
  toast("Preparing to print…");
  await printPdf(await viewer.currentBytes(active.bytes));
});

viewer.eventBus.on("pagechanging", ({ pageNumber }) => {
  pageInput.value = pageNumber;
  thumbs?.setActive(pageNumber);
});
// pdf.js can change mode itself (e.g. double-clicking an existing drawing); mirror it.
viewer.eventBus.on("annotationeditormodechanged", ({ mode }) => markTool(mode));
viewer.eventBus.on("scalechanging", ({ scale }) => {
  zoomLabel.textContent = `${Math.round(scale * 100)}%`;
});
const showMatches = ({ matchesCount }) => {
  if (!searchInput.value || !matchesCount) { searchCount.textContent = ""; return; }
  searchCount.textContent = matchesCount.total
    ? `${matchesCount.current} / ${matchesCount.total}` : "No matches";
};
viewer.eventBus.on("updatefindmatchescount", showMatches);
viewer.eventBus.on("updatefindcontrolstate", showMatches);

// ---------- wiring ----------
const openInput = $("#open-input");
const combineInput = $("#combine-input");
openInput.onchange = () => { openFiles(openInput.files); openInput.value = ""; };
combineInput.onchange = () => { combineWith(combineInput.files); combineInput.value = ""; };
for (const b of document.querySelectorAll("[data-open]")) b.onclick = chooseFiles;
$("#combine").onclick = () => combineInput.click();
const compareInput = $("#compare-input");
compareInput.onchange = async () => {
  const [older] = await readFiles(compareInput.files); // a Word file is converted, like Open
  compareInput.value = "";
  if (older) compareWith(older);
};
$("#compare").onclick = chooseComparison;
$("#save").onclick = saveActive;
$("#print").onclick = printActive;
$("#share").onclick = shareActive;
$("#ocr").onclick = recognizeText;
$("#compress").onclick = compressDocument;
$("#pdfa").onclick = makePdfA;
for (const menu of document.querySelectorAll(".more-menu")) { // the Tools and Theme menus
  menu.addEventListener("beforetoggle", (e) => {
    if (e.newState !== "open") return;
    // under its button (the visible one: the phone opens Theme from the ⋮ menu), right edges lined up
    const button = [...document.querySelectorAll(`[popovertarget="${menu.id}"]`)].find((b) => b.offsetParent)
      ?? $(".more-button");
    const r = button.getBoundingClientRect();
    menu.style.top = `${r.bottom + 6}px`;
    if (menu.classList.contains("docs-menu")) menu.style.left = "8px"; // the phone's documents list: from the left edge
    else menu.style.right = `${Math.max(8, innerWidth - r.right)}px`;
  });
  menu.addEventListener("click", (e) => { if (e.target.closest(".menu-item")) menu.hidePopover(); });
}
createThemeMenu($("#theme-menu"));
$("#to-word").onclick = exportWord;
$("#sign").onclick = signDocument;
$("#redact").onclick = () => (redactor.active ? redactor.stop() : startRedacting());
$("#form-design").onclick = () => (formDesigner.active ? formDesigner.stop() : startFormDesign());
$("#form-done").onclick = () => formDesigner.stop();
for (const b of document.querySelectorAll("[data-field-type]")) b.onclick = () => formDesigner.setType(b.dataset.fieldType);
$("#edit-text").onclick = () => (textEditor.active ? textEditor.stop() : startTextEditing());
$("#find-replace").onclick = openReplacer;
$("#text-find-replace").onclick = openReplacer;
$("#redact-apply").onclick = applyRedaction;
$("#redact-cancel").onclick = () => redactor.stop();
const imageInput = $("#image-input");
$("#add-image").onclick = () => active && imageInput.click();
imageInput.onchange = () => {
  const [file] = imageInput.files;
  imageInput.value = "";
  if (file) serial(() => viewer.addImage(file));
};
$("#undo").onclick = () => stepHistory(true);
$("#home").onclick = goHome;
$("#redo").onclick = () => stepHistory(false);
$("#zoom-in").onclick = () => viewer.zoomIn();
$("#zoom-out").onclick = () => viewer.zoomOut();
$("#zoom-label").onclick = () => viewer.fitWidth();
for (const b of document.querySelectorAll("[data-tool]")) b.onclick = () => setTool(Tool[b.dataset.tool]);

pageInput.onchange = () => {
  const n = Number(pageInput.value);
  if (Number.isInteger(n) && n >= 1 && n <= viewer.pageCount) viewer.goToPage(n);
};
searchInput.oninput = () => viewer.find(searchInput.value);
searchInput.onkeydown = (e) => {
  if (e.key === "Enter") viewer.find(searchInput.value, { again: true, previous: e.shiftKey });
  if (e.key === "Escape") { searchInput.value = ""; viewer.find(""); searchInput.blur(); }
};

document.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const typing = e.target.matches?.("input, textarea") || e.target.isContentEditable;
  const key = e.key.toLowerCase();
  if (mod && !typing && (key === "z" || key === "y")) {
    e.preventDefault();
    e.stopPropagation(); // ours alone: pdf.js's own Ctrl+Z on window would undo twice
    stepHistory(key === "z" && !e.shiftKey);
    return;
  }
  if (mod && e.key === "o") { e.preventDefault(); chooseFiles(); }
  else if (mod && e.key === "s") { e.preventDefault(); saveActive(); }
  else if (mod && e.key === "p") { e.preventDefault(); printActive(); }
  else if (mod && e.key === "f") { e.preventDefault(); searchInput.focus(); searchInput.select(); }
  else if (mod && key === "h") { e.preventDefault(); openReplacer(); }
  else if (mod && (e.key === "=" || e.key === "+")) { e.preventDefault(); viewer.zoomIn(); }
  else if (mod && e.key === "-") { e.preventDefault(); viewer.zoomOut(); }
  else if (e.key === "Escape" && document.activeElement === document.body) setTool(Tool.SELECT);
  // pdf.js editor shortcuts listen on window and would eat Backspace/arrows typed into our inputs.
  if (e.target.matches?.("input, textarea, .text-edit-box, .text-edit-bar *")) e.stopPropagation();
});

// Ctrl+wheel and touchpad pinch zoom the document, never the whole app.
const ZOOM_SPEED = 0.002; // ~20% per mouse-wheel notch (deltaY 100); pinch sends small deltas
document.addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  if (active && e.target.closest?.("#viewer")) viewer.zoomBy(Math.exp(-e.deltaY * ZOOM_SPEED), [e.clientX, e.clientY]);
}, { passive: false });

// Two-finger pinch on a touch screen zooms the document around the fingers.
let pinch = null; // the fingers' distance at the last move
const fingers = (t) => ({
  gap: Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY),
  mid: [(t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2],
});
const viewerBox = $("#viewer");
viewerBox.addEventListener("touchstart", (e) => { pinch = e.touches.length === 2 ? fingers(e.touches).gap : null; }, { passive: true });
viewerBox.addEventListener("touchmove", (e) => {
  if (pinch == null || e.touches.length !== 2 || !active) return;
  e.preventDefault();
  const { gap, mid } = fingers(e.touches);
  viewer.zoomBy(gap / pinch, mid);
  pinch = gap;
}, { passive: false });
viewerBox.addEventListener("touchend", (e) => { if (e.touches.length < 2) pinch = null; });

// Drop PDFs anywhere: opens them as new tabs.
window.addEventListener("dragover", (e) => {
  if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); app.classList.add("dropping"); }
});
window.addEventListener("dragleave", (e) => { if (!e.relatedTarget) app.classList.remove("dropping"); });
window.addEventListener("drop", (e) => {
  app.classList.remove("dropping");
  if (!e.dataTransfer.files.length) return;
  e.preventDefault();
  openFiles(e.dataTransfer.files);
});

window.addEventListener("beforeunload", (e) => {
  if (tabs.some((t) => t.dirty) || viewer.isModified()) e.preventDefault();
});

renderTabs();

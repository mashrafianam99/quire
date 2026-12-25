// The Find & replace panel: what will change, match by match, with a tick to leave any out. The PDF work
// happens in findreplace.js, reached through the hooks.

const SEARCH_DELAY_MS = 250;
const SHOW_SEARCHING_MS = 400;
const MAX_ROWS = 300; // rows shown; more matches are counted and replaced too

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "es"}`;

/**
 * @param {HTMLElement} workspace where the panel goes (gets the class `replacing`)
 * @param {{find: (query: string, options: object) => Promise<{matches: object[], hidden: number}|null>,
 *   replace: (edit: {query: string, options: object, ids: Set<string>, seen: string, replacement: string},
 *     onProgress: (done: number, total: number) => void) => Promise<void>,
 *   goTo: (pageIndex: number) => void, onChange: () => void, onResize: () => void}} hooks
 */
export function createReplacer(workspace, hooks) {
  const panel = el("aside", { className: "form-panel replace-panel", hidden: true });
  panel.setAttribute("aria-label", "Find and replace");
  panel.innerHTML = `
    <div class="replace-head"><h2>Find &amp; replace</h2><button type="button" class="btn icon" data-close aria-label="Close" title="Close (Esc)">×</button></div>
    <label class="form-prop"><span>Find</span><input type="text" data-query autocomplete="off" /></label>
    <label class="form-prop"><span>Replace with</span><input type="text" data-replacement autocomplete="off" /></label>
    <label class="form-prop"><input type="checkbox" data-case /><span>Match case</span></label>
    <label class="form-prop"><input type="checkbox" data-words /><span>Whole words only</span></label>
    <div class="replace-count"><label><input type="checkbox" data-all checked aria-label="All matches" /></label><span data-count role="status"></span></div>
    <ol class="replace-list"></ol>
    <button type="button" class="btn primary" data-replace disabled>Replace</button>`;
  workspace.append(panel);
  const $ = (selector) => panel.querySelector(selector);
  const [query, replacement, all, count, list, button] = ["[data-query]", "[data-replacement]", "[data-all]", "[data-count]", ".replace-list", "[data-replace]"].map($);

  let matches = [];
  let hidden = 0; // how many more there are in pictures, where they can't be replaced
  let skipped = new Set(); // ids of the matches not to replace
  let busy = false;
  let timer = null;
  let searches = 0;
  const options = () => ({ matchCase: $("[data-case]").checked, wholeWords: $("[data-words]").checked });

  function showCount() {
    const n = matches.length - skipped.size;
    all.parentElement.hidden = !matches.length;
    all.checked = n > 0;
    all.indeterminate = n > 0 && skipped.size > 0;
    const inPictures = hidden ? `${matches.length ? `${hidden} more` : plural(hidden, "match")} in scanned pages or pictures can't be replaced.` : "";
    const shown = matches.length ? `${plural(matches.length, "match")}${skipped.size ? `, ${n} chosen` : ""}${inPictures && ". "}` : "";
    if (!busy) count.textContent = !query.value.trim() ? "" : shown + inPictures || "No matches";
    button.textContent = n ? `Replace ${n}` : "Replace";
    button.disabled = busy || !n;
  }

  function showList() {
    let page = -1;
    const rows = matches.slice(0, MAX_ROWS).flatMap((m) => {
      const tick = el("input", { type: "checkbox", checked: !skipped.has(m.id) });
      tick.setAttribute("aria-label", `Replace “${m.match}” on page ${m.pageIndex + 1}`);
      tick.onchange = () => { skipped = new Set(skipped); if (tick.checked) skipped.delete(m.id); else skipped.add(m.id); showCount(); };
      const text = el("button", { type: "button", className: "replace-hit", title: `Go to page ${m.pageIndex + 1}` },
        m.before, el("del", { textContent: m.match }), el("ins", { textContent: replacement.value }), m.after);
      text.onclick = () => hooks.goTo(m.pageIndex);
      const row = el("li", {}, tick, text);
      if (m.pageIndex === page) return [row];
      page = m.pageIndex;
      return [el("li", { className: "replace-page", textContent: `Page ${page + 1}` }), row];
    });
    if (matches.length > MAX_ROWS) rows.push(el("li", { className: "replace-page", textContent: `…and ${matches.length - MAX_ROWS} more, which are replaced too` }));
    list.replaceChildren(...rows);
    showCount();
  }

  async function search() {
    clearTimeout(timer);
    const mine = ++searches;
    const slow = setTimeout(() => { if (mine === searches) count.textContent = "Searching…"; }, SHOW_SEARCHING_MS);
    const found = query.value.trim() ? await hooks.find(query.value, options()) : null;
    clearTimeout(slow);
    if (mine !== searches || panel.hidden) return; // a newer search is on its way
    ({ matches, hidden } = found ?? { matches: [], hidden: 0 });
    skipped = new Set();
    showList();
  }
  const searchSoon = () => { clearTimeout(timer); timer = setTimeout(search, SEARCH_DELAY_MS); };

  async function replace() {
    if (busy || button.disabled) return;
    busy = true;
    showCount();
    const ids = new Set(matches.filter((m) => !skipped.has(m.id)).map((m) => m.id));
    try {
      await hooks.replace({ query: query.value, options: options(), ids, seen: signature(matches), replacement: replacement.value },
        (done, total) => { count.textContent = `Replacing ${done} of ${total}…`; });
    } finally {
      busy = false;
      await search();
    }
  }

  function close() {
    if (panel.hidden) return;
    panel.hidden = true;
    workspace.classList.remove("replacing");
    hooks.onChange();
    hooks.onResize();
  }

  query.oninput = searchSoon;
  replacement.oninput = () => { for (const ins of list.querySelectorAll("ins")) ins.textContent = replacement.value; };
  $("[data-case]").onchange = search;
  $("[data-words]").onchange = search;
  all.onchange = () => { skipped = all.checked ? new Set() : new Set(matches.map((m) => m.id)); showList(); };
  button.onclick = replace;
  $("[data-close]").onclick = close;
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
    else if (e.key === "Enter" && e.target === query) search();
  });

  return {
    get active() { return !panel.hidden; },
    open() {
      if (panel.hidden) {
        panel.hidden = false;
        workspace.classList.add("replacing");
        hooks.onChange();
        hooks.onResize();
      }
      query.focus();
      query.select();
      search();
    },
    close,
    /** The document changed: look again. */
    refresh() { if (!panel.hidden && !busy) search(); },
  };
}

/** What a list of matches showed, to tell whether the document still has the same ones. */
export const signature = (matches) => matches.map((m) => `${m.id}${m.match}`).join("|");

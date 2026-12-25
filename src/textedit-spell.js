// Spell check in the text edit box: misspelled words get a red wavy line, and with the caret in one the bar offers what was
// probably meant. The lines are painted with the CSS Custom Highlight API, so the box's own text isn't touched.
// (The browser's own spell check stays off: some browsers send what's typed to a server.)
import { loadShard } from "./dictionary.js";
import { createSpelling } from "./spelling.js";
import { blocksOf, positionIn } from "./textedit-box.js";
import { selectionIn } from "./textedit-history.js";

const NAME = "quire-spelling"; // as in styles.css
const ADDED = "quire-words"; // localStorage: the words the user added
const PAUSE = 300; // ms

let spelling = null; // a promise, once needed
export function loadSpelling() {
  spelling ??= loadShard("words").then((list) => {
    const made = createSpelling(list);
    for (const word of added()) made.accept(word);
    return made;
  });
  spelling.catch(() => { spelling = null; }); // tried again next time
  return spelling;
}
function added() {
  try { return JSON.parse(localStorage.getItem(ADDED) ?? "[]"); } catch { return []; } // storage refused: only for now, then
}
function remember(word) {
  try { localStorage.setItem(ADDED, JSON.stringify([...new Set([...added(), word.toLowerCase()])])); } catch { /* as above */ }
}

function rangeOf({ block, start, end }) {
  const range = document.createRange();
  const [node, offset] = positionIn(block, start + 1); // the place in the word's own text, not at the end of what's before it
  range.setStart(node, offset - 1);
  range.setEnd(...positionIn(block, end));
  return range;
}

/**
 * Check `box` as it's typed in. `onWord({word, suggestions, replace, ignore, add})` is called with the misspelled word the caret is put
 * in, and with null when it leaves it.
 */
export function watchSpelling(box, onWord) {
  const highlights = globalThis.CSS?.highlights;
  if (!highlights) return { check() {}, stop() {} }; // shortcut: an old browser shows no spell check
  let [marks, timer, shown, isTyping] = [[], 0, "", false]; // shown: which mark the bar is about

  const caret = () => {
    const ends = selectionIn(box);
    return ends && String(ends[0]) === String(ends[1]) ? ends[0] : null;
  };

  async function run() {
    let checker;
    try { checker = await loadSpelling(); } catch { return; } // the words can't be reached: no lines, and editing goes on
    if (!box.isConnected) return;
    const at = caret();
    marks = blocksOf(box).flatMap((block, index) => checker.check(block.textContent).map((m) => ({ ...m, index, block })))
      .filter((m) => !(isTyping && at?.[0] === m.index && at[1] === m.end)); // it may not be finished
    highlights.set(NAME, new Highlight(...marks.map(rangeOf)));
    if (shown) shown = null; // these may be other marks, or the same ones in new blocks
    show(checker);
  }

  function show(checker) {
    const at = caret();
    const mark = at && marks.find((m) => m.index === at[0] && at[1] >= m.start && at[1] <= m.end);
    const key = mark ? `${mark.index}|${mark.start}|${mark.word}` : "";
    if (key === shown) return;
    shown = key;
    if (!mark) { onWord(null); return; }
    const accept = () => { checker.accept(mark.word); run(); };
    onWord({
      word: mark.word,
      suggestions: checker.suggest(mark.word),
      replace(text) {
        if (!mark.block.isConnected) return; // the box was put back to another moment since
        const { startContainer, startOffset, endContainer, endOffset } = rangeOf(mark);
        getSelection().setBaseAndExtent(startContainer, startOffset, endContainer, endOffset);
        document.execCommand("insertText", false, text);
      },
      ignore: accept,
      add() { remember(mark.word); accept(); },
    });
  }

  const check = () => { clearTimeout(timer); timer = setTimeout(run, PAUSE); };
  const moved = (e) => {
    if (e.type === "keydown" && !/^(Arrow|Home|End|Page)/.test(e.key)) return;
    isTyping = false;
    check();
  };
  const selected = () => { if (!isTyping) loadSpelling().then((checker) => { if (box.isConnected) show(checker); }, () => {}); };
  box.addEventListener("input", () => { isTyping = true; check(); });
  box.addEventListener("pointerdown", moved);
  box.addEventListener("keydown", moved);
  document.addEventListener("selectionchange", selected);
  return {
    check,
    stop() {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", selected);
      highlights.delete(NAME);
    },
  };
}

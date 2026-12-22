// The text edit box's own Ctrl+Z and Ctrl+Y. The browser's knows only what was typed; this has every change: fonts, sizes,
// spacing, links and list numbers too.
import { blockAt, blocksOf, offsetIn, positionIn } from "./textedit-box.js";

const MAX_STEPS = 200;
const PAUSE = 1000; // ms; typing without a longer pause is one step

/** Where the selection is: [block, offset] of its two ends, or null when it's elsewhere. */
export function selectionIn(box) {
  const { anchorNode, anchorOffset, focusNode, focusOffset } = getSelection();
  const ends = [[anchorNode, anchorOffset], [focusNode, focusOffset]].map(([node, offset]) => {
    const block = node && blockAt(box, node);
    return block ? [blocksOf(box).indexOf(block), offsetIn(block, node, offset)] : null;
  });
  return ends.every(Boolean) ? ends : null;
}

export function selectAgain(box, ends) {
  if (!ends) return;
  const [from, to] = ends.map(([i, offset]) => positionIn(blocksOf(box)[i] ?? box, offset));
  getSelection().setBaseAndExtent(...from, ...to);
}

/** @param {() => void} onStep the box was put back to another moment */
export function createHistory(box, onStep) {
  const now = () => ({ html: box.innerHTML, selection: selectionIn(box) });
  let [steps, at] = [[now()], 0];
  let typed = { kind: "", time: 0 };
  const go = (to) => {
    if (!steps[to]) return;
    at = to;
    typed = { kind: "", time: 0 };
    box.innerHTML = steps[at].html; // (made by this box itself, and by the browser from plain text)
    selectAgain(box, steps[at].selection);
    onStep();
  };
  return {
    /** Remember the box as it is now. `kind` is the input event's type: typing on without a pause stays one step. */
    add(kind = "") {
      const step = now();
      if (step.html === steps[at].html) { steps[at] = step; return; }
      const time = performance.now();
      const isSame = at > 0 && /^(insertText|deleteContent)/.test(kind) && kind === typed.kind && time - typed.time < PAUSE;
      typed = { kind, time };
      steps = [...steps.slice(isSame ? 0 : Math.max(0, at + 2 - MAX_STEPS), isSame ? at : at + 1), step];
      at = steps.length - 1;
    },
    undo: () => go(at - 1),
    redo: () => go(at + 1),
  };
}

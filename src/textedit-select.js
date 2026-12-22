// Dragging over a page's paragraphs in Edit text mode: which letter is under the pointer, and what's chosen so far.
import { between } from "./textedit-group.js";

/** A point of PDF user space in the paragraph's page space. */
function toPage([a, b, c, d, e, f], [x, y]) {
  const det = a * d - b * c;
  return [((x - e) * d - (y - f) * c) / det, ((y - f) * a - (x - e) * b) / det];
}

const spanOf = (boxes, i) => { // a line's letters' box
  const own = boxes.filter(Boolean);
  return own.length ? [Math.min(...own.map((q) => q[0])), Math.min(...own.map((q) => q[1])), Math.max(...own.map((q) => q[2])), Math.max(...own.map((q) => q[3])), i] : null;
};
const linesOf = ({ original: { lines, boxes } }) => lines.map((l, i) => spanOf(boxes.slice(l.start, l.end), i)).filter(Boolean);
const outside = (v, low, high) => Math.max(low - v, 0, v - high);

/** The place in `para`'s text nearest to `point` (PDF user space). */
export function caretAt(para, point) {
  const [x, y] = toPage(para.toUser, point);
  const { lines, boxes } = para.original;
  const [nearest] = linesOf(para).sort((a, b) => outside(y, a[1], a[3]) - outside(y, b[1], b[3]));
  if (!nearest) return 0;
  const { start, end } = lines[nearest[4]];
  const before = boxes.slice(start, end).filter((q) => q && (q[0] + q[2]) / 2 < x).length;
  return start + before;
}

/** Which of a page's paragraphs is nearest to `point`: an index, -1 when there are none. */
function nearestTo(paras, point) {
  let [best, least] = [-1, Infinity];
  paras.forEach((para, i) => {
    const [x, y] = toPage(para.toUser, point);
    for (const [x0, y0, x1, y1] of linesOf(para)) {
      const away = Math.hypot(outside(x, x0, x1), outside(y, y0, y1));
      if (away < least) [best, least] = [i, away];
    }
  });
  return best;
}

/**
 * The words between two points of a page: {paras, from: [index into paras, offset], to}, in reading order; null when
 * the page has no text.
 */
export function selectionBetween(all, start, end) {
  const [a, b] = [nearestTo(all, start), nearestTo(all, end)];
  if (a === -1) return null;
  const paras = between(all, a, b);
  const placeOf = (i, point) => { // (one beside the others is left out)
    const index = paras.indexOf(all[i]);
    return index === -1 ? [paras.length - 1, paras.at(-1).text.length] : [index, caretAt(all[i], point)];
  };
  const [first, last] = [placeOf(a, start), placeOf(b, end)];
  const inOrder = first[0] < last[0] || (first[0] === last[0] && first[1] <= last[1]);
  return { paras, from: inOrder ? first : last, to: inOrder ? last : first };
}

/** Shows what's being chosen on a page: `show(pageDiv, pageNumber, selection)`, `clear()`. */
export function createSelection(viewer) {
  let marks = [];
  const clear = () => { for (const mark of marks) mark.remove(); marks = []; };
  return {
    clear,
    show(pageDiv, pageNumber, { paras, from, to }) {
      clear();
      paras.forEach((para, i) => {
        const [start, end] = [i === from[0] ? from[1] : 0, i === to[0] ? to[1] : para.text.length];
        const { lines, boxes } = para.original;
        const [a, b, c, d, e, f] = para.toUser;
        const toUser = (x, y) => [a * x + c * y + e, b * x + d * y + f];
        for (const line of lines) {
          const box = spanOf(boxes.slice(Math.max(start, line.start), Math.max(line.start, Math.min(end, line.end))));
          if (!box) continue;
          const [p, q] = [toUser(box[0], box[3]), toUser(box[2], box[1])];
          const mark = document.createElement("div");
          mark.className = "text-chosen";
          viewer.placeOnPage(mark, pageNumber, [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[0], q[0]), Math.max(p[1], q[1])]);
          pageDiv.append(mark);
          marks.push(mark);
        }
      });
    },
  };
}

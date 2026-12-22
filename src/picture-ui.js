// The frame around a picture picked in Edit text mode: drag it to move it, a corner to resize it, or use the arrow
// keys (Shift for bigger steps) and Enter; the bar replaces or deletes it. Esc lets go of it.
// The PDF work happens in pdf-pictures.js, reached through `commit`.
const icon = (name) => `<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const MIN_SIDE = 8; // px
const BAR_GAP = 4; // px between the bar and the corner handles
const PICTURES = "image/*,.heic,.heif,.svg";

const clamp = (v, low, high) => Math.min(Math.max(v, low), Math.max(low, high));

/** @param {(picture: object, change: {box?: number[], file?: File, remove?: boolean}) => Promise<void>} commit */
export function createPictureEditor(viewer, { commit }) {
  let selected = null; // { picture, pageNumber, frame, bar, rect: its place now in PDF points }

  const pageOf = () => viewer.pageView(selected.pageNumber);
  /** The picture's place in pixels on its page ([x0, y0, x1, y1]), whichever way the page is turned. */
  function onScreen(rect) {
    const { viewport } = pageOf();
    const [a, b] = [viewport.convertToViewportPoint(rect[0], rect[1]), viewport.convertToViewportPoint(rect[2], rect[3])];
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
  }
  function toPage([x0, y0, x1, y1]) {
    const { viewport } = pageOf();
    const [a, b] = [viewport.convertToPdfPoint(x0, y0), viewport.convertToPdfPoint(x1, y1)];
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
  }
  const isChanged = () => selected.rect.some((v, i) => Math.abs(v - selected.picture.box[i]) > 0.01);

  function show(rect = selected.rect) {
    const { frame, bar, pageNumber } = selected;
    selected.rect = rect;
    viewer.placeOnPage(frame, pageNumber, rect);
    viewer.placeOnPage(bar, pageNumber, rect);
    bar.style.height = "";
    const gap = frame.querySelector(".picture-corner").offsetHeight / 2 + BAR_GAP;
    const [, y0, , y1] = onScreen(rect);
    const above = bar.offsetHeight + gap;
    Object.assign(bar.style, { width: "", marginTop: `${y0 < above ? y1 - y0 + gap : -above}px` }); // above it, or below without room
    frame.classList.toggle("changed", isChanged());
  }

  function place() {
    const { frame, bar } = selected;
    if (!pageOf()) return; // the document was just opened again: placed when its page is drawn
    pageOf().div.append(frame, bar);
    show();
    const canvas = pageOf().div.querySelector("canvas"); // what it looks like, to show where it's going
    const [x0, y0, x1, y1] = onScreen(selected.picture.box);
    const ghost = frame.querySelector("canvas");
    if (!canvas || !ghost) return;
    const k = canvas.width / pageOf().viewport.width;
    [ghost.width, ghost.height] = [Math.max(1, Math.round((x1 - x0) * k)), Math.max(1, Math.round((y1 - y0) * k))];
    ghost.getContext("2d").drawImage(canvas, x0 * k, y0 * k, ghost.width, ghost.height, 0, 0, ghost.width, ghost.height);
  }

  function close() {
    if (!selected) return;
    const { frame, bar } = selected;
    selected = null;
    frame.remove();
    bar.remove();
  }

  async function apply(change) {
    const { picture } = selected;
    close();
    await commit(picture, change);
  }
  /** Let go of the picture; a move made with the keys is applied first. */
  const finish = () => (selected && isChanged() ? apply({ box: selected.rect }) : close());

  function drag(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    const { frame } = selected;
    frame.focus({ preventScroll: true });
    const { div, viewport } = pageOf();
    const pointer = (ev) => viewport.convertToViewportPoint(...viewer.pdfPoint(div, ev));
    const from = pointer(e);
    const before = selected.rect;
    const [x0, y0, x1, y1] = onScreen(before);
    const corner = e.target.closest("[data-corner]")?.dataset.corner;
    const move = (ev) => {
      if (selected?.frame !== frame) return;
      const to = pointer(ev);
      const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
      if (!corner) {
        const [mx, my] = [clamp(dx, -x0, viewport.width - x1), clamp(dy, -y0, viewport.height - y1)];
        show(toPage([x0 + mx, y0 + my, x1 + mx, y1 + my]));
        return;
      }
      const [left, top] = [corner.includes("w"), corner.includes("n")];
      const [w, h] = [x1 - x0, y1 - y0];
      const [roomX, roomY] = [left ? x1 : viewport.width - x0, top ? y1 : viewport.height - y0];
      let [newW, newH] = [clamp(left ? w - dx : w + dx, MIN_SIDE, roomX), clamp(top ? h - dy : h + dy, MIN_SIDE, roomY)];
      if (!ev.shiftKey) { // its own proportions, unless Shift is held
        const s = Math.min(Math.max(newW / w, newH / h), roomX / w, roomY / h);
        [newW, newH] = [w * s, h * s];
      }
      show(toPage([left ? x1 - newW : x0, top ? y1 - newH : y0, left ? x1 : x0 + newW, top ? y1 : y0 + newH]));
    };
    const drop = (ev) => {
      frame.removeEventListener("pointermove", move);
      frame.removeEventListener("pointerup", drop);
      frame.removeEventListener("pointercancel", drop);
      if (selected?.frame !== frame) return;
      if (ev.type === "pointercancel") show(before);
      else if (isChanged()) apply({ box: selected.rect });
    };
    frame.setPointerCapture(e.pointerId);
    frame.addEventListener("pointermove", move);
    frame.addEventListener("pointerup", drop);
    frame.addEventListener("pointercancel", drop);
  }

  function onKey(e) {
    const arrow = ARROWS[e.key];
    if (e.key === "Escape") close();
    else if (e.key === "Enter") finish();
    else if (e.key === "Delete" || e.key === "Backspace") apply({ remove: true });
    else if (arrow) {
      const { viewport } = pageOf();
      const step = viewport.scale * (e.shiftKey ? 10 : 1); // 1 or 10 points
      const [x0, y0, x1, y1] = onScreen(selected.rect);
      const [mx, my] = [clamp(arrow[0] * step, -x0, viewport.width - x1), clamp(arrow[1] * step, -y0, viewport.height - y1)];
      show(toPage([x0 + mx, y0 + my, x1 + mx, y1 + my]));
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }

  function chooseFile() {
    const input = Object.assign(document.createElement("input"), { type: "file", accept: PICTURES });
    input.onchange = () => { if (selected && input.files[0]) apply({ file: input.files[0] }); };
    input.click();
  }

  function open(picture) {
    close();
    const frame = document.createElement("div");
    frame.className = "picture-box";
    frame.tabIndex = 0;
    frame.setAttribute("role", "group");
    frame.setAttribute("aria-label", "Picture. Arrow keys move it, Enter applies, Delete removes it, Escape lets go.");
    frame.innerHTML = `<canvas aria-hidden="true"></canvas>${["nw", "ne", "sw", "se"].map((c) => `<span class="picture-corner" data-corner="${c}"></span>`).join("")}`;
    const bar = document.createElement("div");
    bar.className = "text-edit-bar picture-bar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Picture");
    bar.innerHTML = `<button type="button" data-do="replace">${icon("image")}<span>Replace</span></button>
      <button type="button" data-do="delete">${icon("trash")}<span>Delete</span></button>`;
    bar.querySelector('[data-do="replace"]').onclick = chooseFile;
    bar.querySelector('[data-do="delete"]').onclick = () => apply({ remove: true });
    frame.addEventListener("pointerdown", drag);
    for (const el of [frame, bar]) el.addEventListener("keydown", (e) => { if (el === frame || e.key === "Escape") onKey(e); });
    selected = { picture, pageNumber: picture.pageIndex + 1, frame, bar, rect: picture.box };
    place();
    frame.focus({ preventScroll: true });
  }

  // pdf.js removes unknown children of a page when it re-renders it (e.g. on zoom)
  viewer.eventBus.on("pagerendered", ({ pageNumber }) => {
    if (selected?.pageNumber === pageNumber) { place(); selected.frame.focus({ preventScroll: true }); }
  });

  return { open, close, finish, get isOpen() { return selected !== null; } };
}

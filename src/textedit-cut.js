// Cutting pages into pieces that can be drawn again elsewhere as real, searchable content.
import * as mupdf from "mupdf";
import { PDFName } from "pdf-lib";
import { openPdf } from "./textedit-read.js";

const { ColorSpace, Matrix, PDFPage } = mupdf;

/** A new page at `index` showing the same area as `page`, so page space maps the same way on both. */
export function insertPageLike(doc, page, index) {
  const { width, height } = page.getMediaBox();
  const added = doc.insertPage(index, [width, height]);
  for (const key of ["MediaBox", "CropBox"]) {
    const box = page.node[key]();
    if (box) added.node.set(PDFName.of(key), box.clone(doc.context));
  }
  return added;
}

// Remove the drawings the rects fully cover, and (unless lineArtOnly) text and image pixels too.
export function redact(bytes, pageIndex, rects, { lineArtOnly = false } = {}) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(pageIndex);
    for (const r of rects) if (r[2] > r[0] && r[3] > r[1]) page.createAnnotation("Redact").setRect(r);
    page.applyRedactions(false, lineArtOnly ? PDFPage.REDACT_IMAGE_NONE : PDFPage.REDACT_IMAGE_PIXELS,
      PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, lineArtOnly ? PDFPage.REDACT_TEXT_NONE : PDFPage.REDACT_TEXT_REMOVE);
    return pdf.saveToBuffer("garbage=compact").asUint8Array().slice();
  } finally {
    pdf.destroy();
  }
}

/** The page with only what's inside `rect` (so clipped-away parts, e.g. the footer, aren't copied as hidden text). */
export function onlyInside(bytes, pageIndex, [x0, y0, x1, y1]) {
  const pdf = openPdf(bytes);
  let bounds;
  try { bounds = pdf.loadPage(pageIndex).getBounds(); } finally { pdf.destroy(); }
  const [px0, py0, px1, py1] = bounds;
  return redact(bytes, pageIndex, [[px0, py0, px1, y0], [px0, y0, x0, py1], [x1, y0, px1, py1], [x0, y1, x1, py1]]);
}

/** The colour behind `rect` (page space) as [r, g, b] 0–1: the most common one there. */
export function paperColor(bytes, pageIndex, rect) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(pageIndex);
    const pixmap = page.toPixmap(Matrix.identity, ColorSpace.DeviceRGB, false);
    const [pixels, stride, left, top] = [pixmap.getPixels(), pixmap.getStride(), pixmap.getX(), pixmap.getY()];
    const counts = new Map();
    for (let y = Math.max(0, Math.floor(rect[1] - top)); y < Math.min(pixmap.getHeight(), rect[3] - top); y++) {
      for (let x = Math.max(0, Math.floor(rect[0] - left)); x < Math.min(pixmap.getWidth(), rect[2] - left); x++) {
        const key = pixels.subarray(y * stride + x * 3, y * stride + x * 3 + 3).join();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const [color] = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a), ["255,255,255", 0]);
    return color.split(",").map((v) => v / 255);
  } finally {
    pdf.destroy();
  }
}

/**
 * Split a page: `kept` without the block `rect`, `block` with only what's inside it. With a
 * decoration `deco` around the paragraph, its part above the cut becomes `top` and leaves `kept`,
 * along with the decoration's drawings, so the box can be drawn again taller or shorter.
 */
export function splitBlock(bytes, pageIndex, rect, deco) {
  let kept = redact(bytes, pageIndex, [rect]);
  const block = onlyInside(bytes, pageIndex, rect);
  if (!deco) return { kept, block };
  const topRect = [deco[0], deco[1], deco[2], rect[1]];
  kept = redact(redact(kept, pageIndex, [topRect]), pageIndex, [deco], { lineArtOnly: true });
  return { kept, block, top: onlyInside(bytes, pageIndex, topRect), topRect };
}

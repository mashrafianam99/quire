// MuPDF's memory never shrinks while Quire is open, and by itself MuPDF.js frees an object only when JavaScript cleans up, which can't tell
// how much memory it holds. So what's read from a PDF is freed as soon as it has been used, with these.
import * as mupdf from "mupdf";

/** What `use` makes of `object`, which is freed after it. */
export function once(object, use) {
  try { return use(object); } finally { object.destroy(); }
}

/** The bytes in a MuPDF buffer, which is freed. */
export const bytesOf = (buffer) => once(buffer, (b) => b.asUint8Array().slice());

/** What `use` makes of `data` (bytes or text) in a MuPDF buffer, for writing it into a PDF: given the data itself, MuPDF.js makes one and leaves it. */
export const inBuffer = (data, use) => once(new mupdf.Buffer(data), use);

/** The document in `bytes`. A page holds on to its document, so they are freed together. */
export function openDocument(bytes, type = "application/pdf") {
  const doc = mupdf.Document.openDocument(bytes, type);
  const { loadPage, destroy } = doc;
  const pages = [];
  return Object.assign(doc, {
    loadPage(index) { const page = loadPage.call(doc, index); pages.push(page); return page; },
    destroy() { for (const page of pages.splice(0)) page.destroy(); destroy.call(doc); },
  });
}

function free(value) {
  // mupdf.js 1.28 hands out a Shade it holds no reference to: freeing it, or cleaning it up, would free the page's a second time and corrupt the heap
  if (value instanceof mupdf.Shade) mupdf.Shade._finalizer?.unregister(value);
  else value?.destroy?.();
}

/** `callbacks` for a walk through text, with what MuPDF.js makes for each call (a font for every letter) freed after it. */
export const freeing = (callbacks) => Object.fromEntries(Object.entries(callbacks).map(([name, call]) => [name, (...args) => {
  try { return call(...args); } finally { args.forEach(free); }
}]));

/** Have `run` draw on a device that tells `callbacks` about everything it gets. */
export function listen(callbacks, run) {
  once(new mupdf.Device(freeing(callbacks)), (device) => {
    try { run(device); } finally { device.close(); }
  });
}

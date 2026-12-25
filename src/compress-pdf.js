// Make a PDF smaller with MuPDF, on the device.
// 1. Images larger than MAX_SIDE pixels are drawn again smaller (MuPDF's own smooth scaler);
//    photos (JPEG/JPEG 2000) are re-encoded as JPEG, other images stay lossless.
// 2. Saving drops unused and duplicate objects, compresses every stream and packs objects
//    into object streams.
import * as mupdf from "mupdf";
import { bytesOf, inBuffer, once, openDocument } from "./mupdf-memory.js";

const { ColorSpace, DrawDevice, Matrix, Pixmap } = mupdf;

export const MAX_SIDE = 2000; // px; about 180 dpi across a full A4/Letter page
const JPEG_QUALITY = 75;
const WORTH_IT = 0.9; // re-encode a photo only if it gets at least 10% smaller
const PHOTO_FILTERS = ["DCTDecode", "JPXDecode"];
const SAVE_OPTIONS = "garbage=deduplicate,compress,compress-fonts,compress-images,objstms,compression-effort=100";

const filtersOf = (dict) => {
  const f = dict.get("Filter");
  if (f.isName()) return [f.asName()];
  const out = [];
  if (f.isArray()) f.forEach((v) => out.push(v.asName()));
  return out;
};
/** Whether a picture of a PDF is stored as a photo. */
export const isPhoto = (image) => filtersOf(image).some((f) => PHOTO_FILTERS.includes(f));

/** Image XObjects worth rewriting, as {obj, photo}; masks and images with masks are left alone. */
function imagesToShrink(pdf) {
  const images = [];
  const masks = new Set();
  for (let num = 1; num < pdf.countObjects(); num++) {
    const obj = pdf.newIndirect(num);
    // (never obj.resolve(): MuPDF.js then saves a picture without its data)
    if (!obj.isStream() || !obj.get("Subtype").isName() || obj.get("Subtype").asName() !== "Image") continue;
    for (const key of ["SMask", "Mask"]) {
      const m = obj.get(key);
      if (m.isIndirect()) masks.add(m.asIndirect());
    }
    images.push({ num, obj });
  }
  // shortcut: masked images (logos with transparency) and the masks themselves are kept as they
  // are, since redrawing would need the mask resampled too; handle them if users have big ones
  return images.filter(({ num, obj }) => !masks.has(num)
    && !obj.get("SMask").isIndirect() && !obj.get("Mask").isIndirect()
    && !(obj.get("ImageMask").isBoolean() && obj.get("ImageMask").asBoolean())
    && obj.get("BitsPerComponent").isNumber() && obj.get("BitsPerComponent").asNumber() >= 8)
    .map(({ obj }) => ({ obj, photo: isPhoto(obj) }));
}

/** `image` drawn at w×h pixels, in gray or RGB: as a JPEG when it's a photo, else its pixels. */
function redraw(image, photo, w, h) {
  const gray = image.getColorSpace()?.getNumberOfComponents() === 1;
  const data = once(new Pixmap(gray ? ColorSpace.DeviceGray : ColorSpace.DeviceRGB, [0, 0, w, h], false), (pixmap) => {
    pixmap.clear(255);
    once(new DrawDevice(Matrix.identity, pixmap), (device) => {
      device.fillImage(image, [w, 0, 0, h, 0, 0], 1);
      device.close();
    });
    return photo ? pixmap.asJPEG(JPEG_QUALITY) : Uint8Array.from(pixmap.getPixels()); // (a MuPDF buffer wants a Uint8Array)
  });
  return { data, gray, w, h };
}

/** Rewrite one image smaller; returns whether it changed. */
function shrinkImage(pdf, { obj, photo }) {
  const drawn = once(pdf.loadImage(obj), (image) => {
    const [w, h] = [image.getWidth(), image.getHeight()];
    const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
    if (scale === 1 && !photo) return null; // already small and lossless: saving compresses it
    const small = redraw(image, photo, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
    return photo && scale === 1 && small.data.length >= once(obj.readRawStream(), (b) => b.getLength()) * WORTH_IT ? null : small;
  });
  if (!drawn) return false;
  const { data, gray, w, h } = drawn;
  // stored raw here when it isn't a photo; the save compresses it losslessly
  inBuffer(data, (b) => (photo ? obj.writeRawStream(b) : obj.writeStream(b)));
  obj.put("Width", w);
  obj.put("Height", h);
  obj.put("BitsPerComponent", 8);
  obj.put("ColorSpace", pdf.newName(gray ? "DeviceGray" : "DeviceRGB"));
  for (const key of ["DecodeParms", "Decode", "Filter"]) obj.delete(key);
  if (photo) obj.put("Filter", pdf.newName("DCTDecode"));
  return true;
}

/**
 * @param {Uint8Array} bytes
 * @returns {{bytes: Uint8Array|null, before: number, after: number, images: number}}
 *   bytes is null when the file couldn't be made smaller.
 */
export function compressPdf(bytes) {
  const doc = openDocument(bytes);
  try {
    const pdf = doc.asPDF();
    if (!pdf) throw new Error("Only PDF files can be compressed.");
    if (pdf.needsPassword()) throw new Error("Quire can't compress password-protected PDFs yet.");
    let images = 0;
    for (const img of imagesToShrink(pdf)) {
      try {
        if (shrinkImage(pdf, img)) images++;
      } catch {
        // an image MuPDF can't decode is left exactly as it was
      }
    }
    const out = bytesOf(pdf.saveToBuffer(SAVE_OPTIONS));
    const smaller = out.length < bytes.length;
    return { bytes: smaller ? out : null, before: bytes.length, after: smaller ? out.length : bytes.length, images };
  } finally {
    doc.destroy();
  }
}

// Getting a page ready for MuPDF to remove something from it: it writes the page's instructions again, and some of what it should
// leave alone gets lost on the way.
import { isPhoto } from "./compress-pdf.js";
import { bytesOf, inBuffer, once } from "./mupdf-memory.js";
import { latin1, operators, toBytes } from "./pdf-pictures.js";

/** Call this before a page's applyRedactions. */
export function prepareRemoval(pdf, page) {
  const object = page.getObject();
  const resources = object.getInheritable("Resources");
  if (!resources.isDictionary()) return;
  lendResources(pdf, resources);
  const contents = object.get("Contents");
  const streams = contents.isArray() ? Array.from({ length: contents.length }, (_, i) => contents.get(i)) : [contents];
  const kept = safeFor(pdf, resources, streams.filter((s) => s.isStream()));
  if (kept) object.put("Contents", inBuffer(kept, (b) => pdf.addStream(b, {})));
  prepareForms(pdf, resources, new Set());
}

const textOf = (stream) => latin1(bytesOf(stream.readStream()));

/** The instructions in `streams`, changed so that MuPDF keeps what they show; null when it does that anyway. */
function safeFor(pdf, resources, streams) {
  const text = streams.map(textOf).join("\n");
  const kept = keepOutlines(pdf, resources, shutIn(resources, text));
  return kept === text ? null : toBytes(kept);
}

function prepareForms(pdf, resources, seen) {
  for (const form of formsIn(resources)) {
    if (seen.has(form.asIndirect())) continue;
    seen.add(form.asIndirect());
    const own = form.get("Resources");
    if (!own.isDictionary()) continue;
    const kept = safeFor(pdf, own, [form]);
    if (kept) inBuffer(kept, (b) => form.writeStream(b));
    prepareForms(pdf, own, seen);
  }
}

const objectsIn = (resources, kind) => {
  const objects = [];
  if (resources.get("XObject").isDictionary()) resources.get("XObject").forEach((o) => { if (o.isStream() && o.get("Subtype").asName() === kind) objects.push(o); });
  return objects;
};
const formsIn = (resources) => objectsIn(resources, "Form");

/** The pictures drawn with these resources, and in forms. */
function picturesIn(resources, seen = new Set()) {
  if (!resources.isDictionary()) return [];
  const forms = formsIn(resources).filter((form) => !seen.has(form.asIndirect()) && seen.add(form.asIndirect()));
  return [...objectsIn(resources, "Image"), ...forms.flatMap((form) => picturesIn(form.get("Resources"), seen))];
}

const PHOTO_QUALITY = 90; // (a part of a photo is blanked, the rest should look the same)

/**
 * Call this before a page's applyRedactions if they blank parts of pictures, and what it returns after them. MuPDF writes such a picture
 * without compressing it, which makes a scanned page 26 MB: this makes what was a photo one again. (Saving compresses the others.)
 */
export function keepPhotos(pdf, page) {
  const pictures = () => picturesIn(page.getObject().getInheritable("Resources"));
  const sizeOf = (picture) => `${picture.get("Width")} ${picture.get("Height")}`;
  const photos = new Set(pictures().filter(isPhoto).map(sizeOf));
  return () => {
    for (const picture of pictures().filter((o) => o.get("Filter").isNull() && photos.has(sizeOf(o)))) {
      once(once(pdf.loadImage(picture), (image) => image.toPixmap()), (pixmap) => {
        if (![1, 3].includes(pixmap.getNumberOfComponents())) return; // grey or RGB, not CMYK
        inBuffer(pixmap.asJPEG(PHOTO_QUALITY), (b) => picture.writeRawStream(b));
        picture.put("Filter", pdf.newName("DCTDecode"));
      });
    }
  };
}

/**
 * Give the page's forms without resources of their own (an old way; some barcodes are drawn so) a copy of the page's, which they use:
 * MuPDF drops what the page's own instructions don't use.
 */
function lendResources(pdf, resources) {
  const borrowers = formsIn(resources).filter((form) => !form.get("Resources").isDictionary());
  if (!borrowers.length) return;
  const copy = pdf.addObject(pdf.newDictionary());
  resources.forEach((list, kind) => {
    if (!list.isDictionary()) return;
    const entries = pdf.newDictionary();
    list.forEach((value, key) => entries.put(key, value));
    copy.put(kind, entries);
  });
  for (const form of borrowers) form.put("Resources", copy);
}

const OUTLINED = /\b[1256]\s+Tr\b/; // letters with a line around them, as some have to look bold
const LINE_STATES = { w: "LW", J: "LC", j: "LJ", M: "ML", d: "D" }; // instructions for how lines are drawn, and their names in a graphics state

/**
 * The instructions with how lines are drawn (how thick, their ends, corners and dashes) set by a graphics state too, if letters have a line
 * around them. MuPDF keeps those, and forgets the plain instructions when they're only for letters.
 */
function keepOutlines(pdf, resources, text) {
  if (!OUTLINED.test(text)) return text;
  const pieces = [];
  let from = 0;
  for (const { name, args, end } of operators(text)) {
    if (!Object.hasOwn(LINE_STATES, name)) continue;
    const values = args.filter((a) => !/[[\]]/.test(a)).map(Number);
    if (!values.length || !values.every(Number.isFinite)) continue;
    // (named after what it sets: an earlier edit may have left some)
    const state = `QuireLine_${name}_${values.join("_")}`;
    if (!resources.get("ExtGState").isDictionary()) resources.put("ExtGState", pdf.newDictionary());
    resources.get("ExtGState").put(state, pdf.addObject({ [LINE_STATES[name]]: name === "d" ? [values.slice(0, -1), values.at(-1)] : values[0] }));
    pieces.push(text.slice(from, end), ` /${state} gs`);
    from = end;
  }
  return [...pieces, text.slice(from)].join("");
}

const CLIPS = /\b[4-7]\s+Tr\b/; // letters that clip what's drawn after them
const LASTING = new Set("g G rg RG k K cs CS sc SC scn SCN gs w J j M d i ri Tc Tw Tz TL Tf Tr Ts".split(" ")); // what's set in text and holds after it
/** What an instruction in text leaves set. */
function leftBy({ name, args }) {
  if (name === "TD") return [`${-Number(args[1])} TL`];
  if (name === '"') return [`${args[0]} Tw ${args[1]} Tc`];
  return LASTING.has(name) ? [`${args.join(" ")} ${name}`] : [];
}

/**
 * The instructions with each piece of text between q and Q, and what it leaves set, set again after it, if forms with text of their own are
 * drawn too. MuPDF takes it that a form starts as if nothing was set: a header after a scan's invisible text would be invisible as well.
 */
function shutIn(resources, text) {
  if (!/\bBT\b/.test(text) || CLIPS.test(text) || !formsIn(resources).some((form) => /\bBT\b/.test(textOf(form)))) return text;
  const pieces = [];
  let from = 0;
  let begun = null; // {start, left}
  for (const op of operators(text)) {
    if (op.name === "BT") begun = { start: op.start, left: [] };
    else if (begun && op.name === "ET") {
      pieces.push(text.slice(from, begun.start), "q ", text.slice(begun.start, op.end), ` Q ${begun.left.join(" ")}`);
      from = op.end;
      begun = null;
    } else begun?.left.push(...leftBy(op));
  }
  return [...pieces, text.slice(from)].join("");
}

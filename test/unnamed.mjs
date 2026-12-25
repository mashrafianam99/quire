// Pages whose font's list of letters is broken, for the tests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib";

export const FONT = readFileSync(new URL("../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf", import.meta.url));
export const TEXT = "The other half of it is here, and that is enough.";

/** A page with `text` in a font whose list gives each letter of `listed` other text (hex; "0000": none). */
export async function page(listed = {}, text = TEXT, draw = () => {}) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(FONT, { subset: true });
  const p = doc.addPage([500, 200]);
  p.drawText(text, { x: 40, y: 120, size: 16, font });
  await draw(p, doc);
  const made = await PDFDocument.load(await doc.save());
  for (const [ref, object] of made.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream) || object.dict.get(PDFName.of("Type"))) continue;
    const list = Buffer.from(decodePDFRawStream(object).decode()).toString("latin1");
    if (!list.includes("beginbfchar")) continue;
    const broken = Object.entries(listed).reduce((all, [letter, hex]) => {
      const own = `<${letter.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}>`;
      assert.ok(all.includes(` ${own}`), `the list has ${letter}`);
      return all.replaceAll(` ${own}`, ` <${hex}>`);
    }, list);
    made.context.assign(ref, made.context.flateStream(broken));
  }
  return made.save();
}

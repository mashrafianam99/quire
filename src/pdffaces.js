// The PDF's own fonts for the text edit box. pdf.js turns every embedded font (Type 1, CFF, TrueType) into one
// a browser can use, but may map a letter to a ligature that starts with it ("t" drawn as "ti"). The page's
// drawing says which glyph is which letter, so each font gets a letter map made from that.
import { withLetterMap } from "./fontmap.js";
import { BANGLA_LETTER } from "./fontnames.js";
import { pdfjsLib } from "./pdfjs-global.js";
import { loadPdf } from "./viewer.js";

const { OPS } = pdfjsLib;

/** Which glyph of which font each letter on the page is drawn with: font -> letter -> pdf.js's private code for it. */
function lettersDrawn({ fnArray, argsArray }) {
  const fonts = new Map();
  let font = null;
  const saved = [];
  fnArray.forEach((fn, i) => {
    if (fn === OPS.save) saved.push(font);
    else if (fn === OPS.restore) font = saved.pop() ?? font;
    else if (fn === OPS.setFont) [font] = argsArray[i];
    else if (fn === OPS.showText && font) {
      if (!fonts.has(font)) fonts.set(font, new Map());
      const letters = fonts.get(font);
      for (const glyph of argsArray[i][0]) {
        if (glyph?.isInFont !== false && glyph?.fontChar && [...(glyph.unicode ?? "")].length === 1
          && !BANGLA_LETTER.test(glyph.unicode)) letters.set(glyph.unicode.codePointAt(0), glyph.fontChar.codePointAt(0));
      }
    }
  });
  return fonts;
}

let made = 0;

/**
 * Load the fonts page `pageIndex` is drawn with into the browser: raw PDF font name -> CSS family names (several
 * fonts may share a name, each with other letters). `drop()` unloads them.
 * @returns {Promise<{families: Map<string, string[]>, drop: () => void}>}
 */
export async function loadPageFaces(bytes, pageIndex) {
  const { default: fontkit } = await import("@pdf-lib/fontkit");
  const task = loadPdf(bytes, { fontExtraProperties: true }); // so fonts come with their name and file
  const families = new Map();
  const faces = [];
  try {
    const page = await (await task.promise).getPage(pageIndex + 1);
    for (const [id, letters] of lettersDrawn(await page.getOperatorList())) {
      const font = await new Promise((resolve) => page.commonObjs.get(id, resolve));
      if (!font?.data || font.isType3Font || !letters.size) continue;
      try {
        const parsed = fontkit.create(font.data);
        const face = new FontFace(`quire-page-font-${++made}`, withLetterMap(font.data,
          [...letters].map(([code, own]) => [code, parsed.glyphForCodePoint(own).id])));
        await face.load();
        document.fonts.add(face);
        faces.push(face);
        families.set(font.name, [...(families.get(font.name) ?? []), face.family]);
      } catch { /* a font the browser refuses: the box shows a similar one, as for fonts that aren't embedded */ }
    }
  } finally {
    await task.destroy();
  }
  return { families, drop: () => { for (const face of faces) document.fonts.delete(face); } };
}

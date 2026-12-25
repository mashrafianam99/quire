// What a PDF font's name says about it, and which of a page's fonts is another's bold or italic. Shared by
// the edit box and the PDF code, so it must not import MuPDF.

// The font's name decides its look; MuPDF's serif flag is unreliable (Word marks Lexend, a sans, as serif).
const SERIF = /times|georgia|garamond|cambria|book ?antiqua|palatino|minion|baskerville|serif/i;
const MONO = /mono|courier|consol|menlo/i;
const ODD_WEIGHT = /thin|light|medium|semi|demi|extra|ultra|black|heavy/i;

export function describeFont(rawName, bold = false, italic = false, mono = false) {
  const name = rawName.replace(/^[A-Z]{6}\+/, ""); // drop the subset tag, e.g. "BAAAAA+"
  return {
    rawName,
    name,
    bold: bold || /bold|black|heavy|semibold/i.test(name),
    italic: italic || /italic|oblique/i.test(name),
    family: mono || MONO.test(name) ? "mono" : SERIF.test(name) && !/sans/i.test(name) ? "serif" : "sans",
  };
}

/** The family a font belongs to: "Carlito-Bold" -> "Carlito", "TimesNewRomanPS-BoldMT" -> "TimesNewRoman". */
export const familyOf = (name) => name.replace(/[-,].*$/, "").replace(/(PSMT|PS|MT)$/, "");

/** What Bangla is written with, whatever the font around it (bangla.js). */
export const BANGLA_FAMILY = "NotoSansBengali";
export const BANGLA_LETTER = /[\u0980-\u09ff]/;

/** A letter the PDF has no text for is read as the private-use character that's its code in its font further on, so it can be shown and written as it was. */
export const UNNAMED = 0xf0000;
export const UNNAMED_LETTER = /[\u{f0000}-\u{fffff}]/u;

/** Families every PDF reader has, offered beside the document's own. */
export const STANDARD_FAMILIES = ["Helvetica", "Times", "Courier"];

/** The families text on a page can be set in: those of its own fonts (by raw name), then the standard ones. */
export function familiesOf(rawNames) {
  const own = rawNames.filter((n) => !n.startsWith("Type3 (")).map((n) => familyOf(describeFont(n).name));
  return [...new Set([...own, ...STANDARD_FAMILIES])];
}

/** The font of `family` with this weight and slant: one of the page's, else a standard one, else null. */
export function fontIn(rawNames, family, { bold, italic }) {
  const [found] = rawNames.map((n) => describeFont(n))
    .filter((f) => familyOf(f.name) === family && f.bold === bold && f.italic === italic)
    .sort((a, b) => ODD_WEIGHT.test(a.name) - ODD_WEIGHT.test(b.name)); // plain Bold rather than SemiBold
  if (found) return found;
  return STANDARD_FAMILIES.includes(family) ? { ...describeFont(family), rawName: null, bold, italic } : null;
}

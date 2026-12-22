// Noto Sans Bengali (OFL), for the PDF (bangla.js) and the text edit box.
import { BANGLA_FAMILY } from "./fontnames.js";

export const BANGLA_FILES = { // (written out, so the build finds them)
  Regular: new URL("../node_modules/@expo-google-fonts/noto-sans-bengali/400Regular/NotoSansBengali_400Regular.ttf", import.meta.url),
  Bold: new URL("../node_modules/@expo-google-fonts/noto-sans-bengali/700Bold/NotoSansBengali_700Bold.ttf", import.meta.url),
};

/** Offer it to the edit box as a CSS font, fetched by the browser only when Bangla shows up in it. */
export function showBangla() {
  for (const [weight, url] of Object.entries(BANGLA_FILES)) {
    document.fonts.add(new FontFace(BANGLA_FAMILY, `url("${url}")`, { weight: weight === "Bold" ? "700" : "400", unicodeRange: "U+980-9FF, U+964-965, U+200C-200D" }));
  }
}

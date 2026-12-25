# Quire

A free, open-source PDF editor. Everything runs on your device — no account, no uploads, no telemetry.

Licensed under the **GNU AGPL v3 or later** (see `LICENSE`).

## Run it

```sh
npm install
npm run dev      # http://localhost:5173
npm test         # unit tests for page operations
npm run build    # static build in dist/
```

### Desktop app (Windows)

```sh
npm run desktop        # build, then run Quire as a desktop app (Electron)
npm run desktop:build  # build the installer: release/Quire Setup <version>.exe
```

The desktop app needs no server and works offline. It opens PDFs you double-click (the installer
offers Quire as a PDF app), and Save asks where to save, starting at the file you opened. The page has no
access to your disk: it can only write to a file you choose in a Save dialog
(`electron/main.mjs`, `electron/preload.cjs`).

### Android app

Needs the Android SDK and a JDK 17–21 (Gradle 8 doesn't run on newer Java).

```sh
npm run android                        # build, then copy it into android/ (Capacitor)
cd android && gradlew assembleDebug    # → android/app/build/outputs/apk/debug/app-debug.apk
cd android && gradlew assembleRelease  # → app/build/outputs/apk/release/app-release.apk
```

Release builds are signed when `android/keystore.properties` exists (it is never committed):
`storeFile=…/quire-release.jks`, `storePassword=…`, `keyAlias=…`, `keyPassword=…`.
Make your own key with `keytool -genkeypair -keystore quire-release.jks -alias quire -keyalg RSA -keysize 4096 -validity 10000`.

On the phone: Save writes into Documents/Quire, Tools → Share sends a copy to another app, and PDFs or
Word files opened from Files, Gmail or WhatsApp ("Open with Quire", "Share → Quire") open in Quire
(`src/mobile.js`, `android/app/src/main/java/org/quire/editor/QuireIntentPlugin.java`).

## What works today (phase 1)

- Open many PDFs in tabs (button, Ctrl+O, or drag-and-drop); password-protected files prompt for the password
- Fast rendering with selectable text, links and fillable forms (pdf.js)
- Search with match count (Ctrl+F, Enter / Shift+Enter)
- Annotate: highlight, freehand draw, text boxes, images — with color and size controls
- Sign: draw your signature once (kept on this device only), then place it as a movable, resizable image
- Undo / redo (buttons, or Ctrl+Z / Ctrl+Y while editing)
- Print (Ctrl+P) — pages are rendered to images, so it works the same on every platform
- Pages sidebar: rotate, delete, extract to a new tab, drag to reorder
- Combine files: append other PDFs to the current one
- Recognize text (OCR): makes scanned pages searchable, fully offline (Tesseract). The scan stays the picture it is: Edit text and Find & replace leave its words alone (you can type on top of it), and To Word turns them into text you can edit
- Word → PDF: open (or combine) a .docx and it is converted on the device, with real selectable text: styles, lists, pictures, tables (borders, shading, merged cells), page breaks, and the header/footer with page numbers
- Pictures → PDF: open (or combine) JPEG, PNG, WebP, GIF, BMP, HEIC (iPhone) or SVG files and each becomes a page its own shape; pictures picked together make one PDF. JPEG/PNG are embedded untouched, phone photos stored sideways are turned upright, HEIC is decoded on the device (libheif) and SVG is drawn sharp at 300 dpi
- PDF → Word (To Word): an editable .docx with paragraphs, headings, bold/italic/colours, bullets, real Word tables (grid and row-striped, merged cells, borders, shading), pictures, diagrams as pictures, cover artwork behind the text, page size/margins, and the running header/footer with live page numbers
- Compress: drops unused/duplicate objects and recompresses streams; images over 2000 px are reduced (photos as JPEG, others stay lossless). Undoable; never makes the file bigger
- Find & replace (Ctrl+H, or Tools): every match in the document in a list with a preview and a tick to leave any out; one Undo brings them all back
- Edit text: click any text and its whole paragraph opens in place; edits re-wrap inside the paragraph's column, in the document's own font, reusing the very letters, kerning and letter spacing already in the PDF (a similar standard font only for letters it lacks). Left, centred, right-aligned and justified text stays that way, lines you don't change stay exactly where they were, and paragraphs with drawn icons can be edited. Bold and italic words keep their style, and Ctrl+B / Ctrl+I change it (using the page's own bold/italic font when it has one); Ctrl+U or the style bar above the box underlines, and the bar also sets the font, size, colour and alignment. The box shows the PDF's own fonts while you type. Click an empty spot to add new text; drag the bar's handle (or use the arrow keys on it) to move a paragraph, or delete it with the bin. When a paragraph grows, the content below it in its column moves down to make room (other columns stay put); when it shrinks, that content moves back up to close the gap. A callout box or accent bar around the paragraph grows and shrinks with it, and whatever no longer fits runs on into the next page's text, under its header (or onto a new page, where the next one can't take it). Links, highlights and form fields move with the text they belong to
- Tables: type in any cell, also an empty one, and its row grows or shrinks with the text: borders and shading stretch, the rows below move, and what no longer fits goes on in the table on the next page, under its repeated header. The bar also adds a row below, looking like the one beside it, or deletes the row
- Several paragraphs at once: drag over them (or Shift+click, or the bar's “next paragraph” button on a phone) and restyle, copy, type over or delete them together
- Lists: Enter starts the next bullet or number and Enter on an empty item ends the list; the numbers after it follow, on the next page too
- Underline, strikethrough and line spacing (the PDF's own underlines are recognised); links on words can be added, changed and removed; “Copy this style” gives one paragraph's look to others
- Spell check while editing (English): misspelled words get a red wavy line, and clicking one offers corrections. It uses the dictionary in the app, so nothing you type is sent anywhere; names, code and text in other languages are left alone
- Bangla: type it anywhere, on its own or among English; letters join properly, and it can be searched and copied. It's written in Noto Sans Bengali, also where an edited paragraph had another Bangla font
- Pictures: in Edit text, click one to move, resize, replace or delete it; it keeps its place among what lies over and under it, and a deleted picture is gone from the file
- Form designer (Form): add fillable fields (text, multi-line text, checkbox, radio buttons in groups, dropdown, list) by dragging or clicking on the page; click a field to rename it, make it required, set its font size, options and default value; drag it to move it, drag its corner to resize it, Delete removes it. Fields already in the PDF can be changed the same way, and every change can be undone. They are real PDF form fields, so they fill in in any PDF reader
- Compare: pick an earlier version (another open tab, or a file) and a report opens in a new tab: a summary of what changed, then the two versions side by side with removed words boxed in red, added words in green, and other changes (pictures, drawings, colours) in orange. Words are compared across the whole document, so text that only moved to another page is not a change
- Dictionary: double-click any word while reading and a panel at the side (the page narrows, so it never covers the text) shows its meanings by part of speech, synonyms and examples, from WordNet 3.1 packed into the app, so nothing is looked up online. The whole dictionary is stored on the device in the background the first time Quire opens (about 13 MB), so it keeps working with no network or server. It also knows small words (the, of, is), irregular forms (went → go), contractions, ligatures (ﬁ), joined words (find_max, getInstance), compounds (checkbox) and common abbreviations; synonyms are links, and close spellings are offered when nothing matches
- Redact: drag boxes, Apply — the text, images and drawings under them are permanently deleted from the file (MuPDF)
- Zoom with Ctrl+wheel or touchpad pinch
- Save keeps annotations and form input (Ctrl+S); warns before closing with unsaved changes

## Architecture

| File | Role |
|---|---|
| `src/viewer.js` | Wraps the pdf.js viewer components (render, text layer, search, forms, annotation editor) |
| `src/pageops.js` | Page operations on raw bytes with pdf-lib — pure functions, unit-tested |
| `src/thumbs.js` | Lazy thumbnail sidebar with page actions and drag reorder |
| `src/ocr.js` | Offline OCR: Tesseract words laid back as invisible text |
| `src/redact.js`, `src/redact-pdf.js` | Redaction marks UI; MuPDF removal — unit-tested |
| `src/compress-pdf.js` | MuPDF compression: image downsampling + compact save — unit-tested |
| `src/docx.js`, `src/convert.js` | Word (.docx) → XHTML (own zip + XML reader, no dependencies); MuPDF lays it out, pdf-lib stamps header/footer — unit-tested |
| `src/pdf-layout.js`, `src/pdf-to-docx.js` | PDF → Word: MuPDF reads lines, pictures and drawings (tables rebuilt from cell borders/shading, diagrams pictured); docx writes the Word file — unit-tested |
| `src/image-to-pdf.js` | Pictures → PDF: one page per picture, EXIF orientation honoured; HEIC via libheif, SVG via the browser — unit-tested |
| `src/forms.js`, `src/formdesign.js` | Form designer: list / add / change / remove AcroForm fields with pdf-lib (only changed fields get new appearances); the Form mode with outlines, drag to add / move / resize and the properties panel — unit-tested |
| `src/compare.js`, `src/diff.js` | Compare two PDFs: word diff over the whole document (exact LCS, patience anchors for big inputs), pages paired by shared words, pixel changes away from text, the side-by-side report — unit-tested |
| `src/dictionary.js`, `src/define.js`, `scripts/build-dictionary.mjs` | Offline dictionary: WordNet packed into per-letter JSON at build time; lookup with base forms; the card on a double-clicked word — unit-tested |
| `src/textedit-bar.js`, `src/pdffaces.js`, `src/fontmap.js`, `src/fontnames.js` | The style bar over the edit box, and the PDF's own fonts for typing in it |
| `src/findreplace.js`, `src/findreplace-ui.js` | Find & replace across the document, and its panel — unit-tested |
| `src/textedit-flow.js`, `src/textedit-cut.js`, `src/textedit-annots.js` | Text running on into the next pages, cutting pages into pieces that stay real text, and links and form fields that move along — unit-tested |
| `src/bangla.js`, `src/bangla-font.js` | Bangla shaped with HarfBuzz and written as a font with one glyph per syllable — unit-tested |
| `src/pdf-pictures.js`, `src/picture-ui.js` | Finding and changing pictures in a page's drawing instructions, and the frame around the chosen one — unit-tested |
| `src/textedit-box.js`, `src/textedit-select.js`, `src/textedit-group.js`, `src/textedit-history.js` | What's in the edit box (a block per paragraph), dragging over several, and the box's own undo |
| `src/textedit-several.js`, `src/lists.js`, `src/textedit-marks.js`, `src/links.js` | Writing several paragraphs, list markers and renumbering, underlines and strikethroughs already in the PDF, which links are allowed — unit-tested |
| `src/spelling.js`, `src/textedit-spell.js` | Offline spell check on WordNet's words, and its red lines and suggestions in the edit box — unit-tested |
| `src/textedit.js`, `src/textedit-read.js`, `src/textedit-pdf.js`, `src/textedit-fonts.js` | In-place paragraph editor; MuPDF paragraph lookup/removal + pdf-lib rewrite; finding which of the PDF's own font codes draws which letter — unit-tested |
| `src/textedit-lines.js`, `src/textedit-page.js`, `src/textedit-below.js` | Reading a page's lines; its header, footer and body; what moves when a paragraph grows or shrinks — unit-tested |
| `src/textedit-table.js`, `src/textedit-tablerows.js` | Tables in the text editor: which cell text is in, how its row grows with it, and adding and deleting rows — unit-tested |
| `src/textedit-shift.js`, `src/textedit-break.js` | Moving part of a page in place by rewriting its drawing instructions, checked afterwards; a table row that no longer fits its page — unit-tested |
| `src/lettershapes.js`, `src/tounicode.js` | Letters a PDF gives no text for: guessing them from their shapes for the user to confirm, and a font's list of which code is which letter — unit-tested |
| `src/pdf-removal.js`, `src/mupdf-memory.js` | What MuPDF needs before and after it removes something from a page; freeing its memory — unit-tested |
| `scripts/edit-score.mjs` | How invisible edits are: rewrites paragraphs unchanged and compares the page's pixels (`node scripts/edit-score.mjs file.pdf`) |
| `src/main.js` | Tabs, files, toolbar and keyboard wiring |

## Built on

| Library | License | Used for |
|---|---|---|
| [pdf.js](https://github.com/mozilla/pdf.js) | Apache-2.0 | Rendering, text, search, forms, annotations |
| [pdf-lib](https://github.com/Hopding/pdf-lib) + [fontkit](https://github.com/Hopding/fontkit) | MIT | Page operations, merging, writing text in embedded fonts |
| [MuPDF.js](https://github.com/ArtifexSoftware/mupdf.js) | AGPL-3.0 | Redaction, text lookup for editing, compression |
| [tesseract.js](https://github.com/naptha/tesseract.js) | Apache-2.0 | OCR |
| [docx](https://github.com/dolanmiu/docx) | MIT | Writing Word files (PDF → Word) |
| [libheif-js](https://github.com/catdad-experiments/libheif-js) | LGPL-3.0 | Decoding HEIC (iPhone) photos, loaded only when one is opened |
| [HarfBuzz](https://harfbuzz.github.io/) via [harfbuzzjs](https://github.com/harfbuzz/harfbuzzjs) | MIT | Shaping Bangla text |
| [Noto Sans Bengali](https://fonts.google.com/noto/specimen/Noto+Sans+Bengali) | OFL 1.1 | Bangla letters |
| [WordNet 3.1](https://wordnet.princeton.edu/) via [wordnet-db](https://github.com/moos/wordnet-db) | WordNet licence (permissive) / MIT | The offline dictionary (build time only; the licence ships beside the data) |

## Roadmap

1. **Desktop shell** — Tauri 2 (needs Rust + MSVC Build Tools) for native open/save and a small installer
2. **Text editing, next** — more scripts (Hindi, Arabic, CJK) with bundled Noto fonts
3. **OCR** — more languages, rotated scans
4. **Conversion** — Excel/PowerPoint → PDF, PDF → Markdown, PostScript
5. **Signatures & compliance** — pyHanko (PAdES), veraPDF (PDF/A, PDF/UA)
6. **Our own** — in-place text editing, accessibility auto-tagging, form designer, compare

// Which text each code of a PDF font stands for: reading and writing its ToUnicode list.

const hexToText = (short) => {
  const hex = short.padStart(4, "0"); // (some lists have only one byte for a letter)
  let out = "";
  for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  return out;
};
const textToHex = (text) => Array.from({ length: text.length }, (_, i) => text.charCodeAt(i).toString(16).padStart(4, "0")).join("");
const MAX_CODES = 0x20000; // a list is read this far: a broken or hostile one can have ranges without end
const CODES_PER_LETTER = 4; // enough for one that's still in a subset font

/** Whether a glyph's text is wanted: one of the letters, or a ligature of them ("fi"). */
export const isWanted = (text, wanted) => wanted.has(text) || (text.length > 1 && [...text].every((c) => wanted.has(c)));

/** The codes (hex) a ToUnicode list gives for the wanted letters, or all of them without `wanted`: [[code, letter or ligature]]. */
export function codesInCMap(cmap, wanted = null) {
  const out = [];
  const counts = new Map();
  let left = MAX_CODES;
  const add = (code, text) => {
    const count = counts.get(text) ?? 0;
    if (wanted && (count >= CODES_PER_LETTER || !isWanted(text, wanted))) return;
    counts.set(text, count + 1);
    out.push([code, text]);
  };
  for (const [, body] of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const [, code, to] of body.matchAll(/<\s*([0-9a-f]+)\s*>\s*<\s*([0-9a-f]+)\s*>/gi)) add(code, hexToText(to));
  }
  for (const [, body] of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const [, lo, hi, first, list] of body.matchAll(/<\s*([0-9a-f]+)\s*>\s*<\s*([0-9a-f]+)\s*>\s*(?:<\s*([0-9a-f]+)\s*>|\[([^\]]*)\])/gi)) {
      const start = parseInt(lo, 16);
      const count = Math.min(parseInt(hi, 16) - start, left);
      left -= Math.max(0, count) + 1;
      if (left <= 0) return out;
      const each = list?.match(/[0-9a-f]+/gi);
      for (let i = 0; i <= count; i++) {
        const to = each ? each[i] : (parseInt(first, 16) + i).toString(16).padStart(first.length, "0");
        if (to) add((start + i).toString(16).padStart(lo.length, "0"), hexToText(to));
      }
    }
  }
  return out;
}

const ENTRIES_PER_BLOCK = 100; // the most a list may have at once

/** A ToUnicode list from [[code, text]], the codes in hex and all of one length. */
export function toUnicode(entries) {
  const lines = entries.map(([code, text]) => `<${code}> <${textToHex(text)}>`);
  const digits = entries[0][0].length;
  const blocks = [];
  for (let i = 0; i < lines.length; i += ENTRIES_PER_BLOCK) {
    const block = lines.slice(i, i + ENTRIES_PER_BLOCK);
    blocks.push(`${block.length} beginbfchar\n${block.join("\n")}\nendbfchar`);
  }
  return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<${"0".repeat(digits)}> <${"F".repeat(digits)}>
endcodespacerange
${blocks.join("\n")}
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
}

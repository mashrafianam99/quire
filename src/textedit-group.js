// Several paragraphs edited together. Shared by the edit box and the PDF code, so it must not import MuPDF.
import { diffWords } from "./diff.js";
import { UNNAMED } from "./fontnames.js";

/**
 * `paras` with one list of styles between them, so words can move from one to another: every run's `style`
 * points into the shared list, of which `ownStyles` [from, to) are the paragraph's own.
 */
export function withSharedStyles(paras) {
  const plain = paras.map((p) => p.plain ?? p);
  const styles = plain.flatMap((p) => p.styles);
  let first = 0;
  return plain.map((p) => {
    const from = first;
    first += p.styles.length;
    return { ...p, plain: p, styles, ownStyles: [from, first], runs: p.runs.map((r) => ({ ...r, style: r.style + from })) };
  });
}

/** Edits of `before` for the paragraphs `after`, which has more of them: null for the new ones. Both share styles. */
export function forMore(edits, before, after) {
  const now = (para) => after.find((p) => p.plain === para.plain);
  const styleNow = (style) => {
    const owner = before.find(({ ownStyles: [from, to] }) => style >= from && style < to);
    return now(owner).ownStyles[0] + style - owner.ownStyles[0];
  };
  return after.map((para) => {
    const blocks = edits[before.findIndex((p) => p.plain === para.plain)];
    return blocks?.map((b) => ({ ...b, runs: b.runs.map((r) => ({ ...r, style: styleNow(r.style) })) })) ?? null;
  });
}

/** Whether a paragraph still has the lines it had: letters that got names can make list items of one text. */
export const hasSameLines = (before, after) => String(before.starts) === String(after?.starts);

const wordsIn = (text) => text.match(/\s+|\S+/g) ?? [];

/** Which characters (as numbers) of `now`, an edited `was`, were there before: those of the words that stayed, and the ends of changed ones when half of the old word is still in them. */
// shortcut: a word typed over one much like it counts as that word changed. Track what's typed if that matters
function keptIn(was, now) {
  const [before, after] = [was, now].map(wordsIn);
  const kept = new Set();
  let [at, old, fresh] = [0, [], []];
  const endChange = () => {
    const most = Math.min(old.length, fresh.length);
    let [start, end] = [0, 0];
    while (start < most && old[start] === fresh[start]) start++;
    while (end < most - start && old.at(-end - 1) === fresh.at(-end - 1)) end++;
    if ((start + end) * 2 >= old.length) fresh.forEach((_, i) => { if (i < start || i >= fresh.length - end) kept.add(at + i); });
    [at, old, fresh] = [at + fresh.length, [], []];
  };
  for (const { op, a, b } of diffWords(before, after)) {
    if (op === "-") old.push(...before[a]);
    else if (op === "+") fresh.push(...after[b]);
    else {
      endChange();
      for (const _ of after[b]) kept.add(at++);
    }
  }
  endChange();
  return kept;
}

/** Edits of `paras`, which share styles, with the text that letters in them got: `names` as from suggestLetters. What was typed stays as it is. */
export function withNames(edits, paras, names) {
  const [{ styles }] = paras;
  const textOf = (blocks) => blocks.flatMap((b) => b.runs.map((r) => r.text)).join("");
  const kept = keptIn(textOf(paras.filter((_, i) => edits[i])), textOf(edits.flatMap((blocks) => blocks ?? [])));
  let at = 0;
  const named = ({ text, style }) => {
    const own = names.filter(({ rawName }) => rawName === styles[style].font.rawName);
    return [...text].map((c) => {
      const isKept = kept.has(at++);
      return own.find(({ given, glyph }) => (given ? isKept && c === given : c === String.fromCodePoint(UNNAMED + glyph)))?.is ?? c;
    }).join("");
  };
  return edits.map((blocks) => blocks?.map((b) => ({ ...b, runs: b.runs.map((r) => ({ ...r, text: named(r) })) })) ?? null);
}

const topOf = (p) => p.layout.firstPage[1];
const bottomOf = (p) => topOf(p) + p.layout.baselines.at(-1);
const shared = ({ rect: a }, { rect: b }) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
const SAME_LINE = 0.5; // paragraphs this few font sizes apart are side by side

/**
 * The paragraphs between two of them (indexes into `paras`, a page's): the ones in between that share their column.
 * shortcut: of paragraphs side by side only the one most in line with the first is taken: one column at a time
 */
export function between(paras, a, b) {
  const [from, to] = [Math.min(a, b), Math.max(a, b)].map((i) => paras[i]);
  const bottom = Math.max(bottomOf(to), bottomOf(from));
  const out = [];
  for (const p of paras.filter((q) => topOf(q) >= topOf(from) && bottomOf(q) <= bottom)) {
    if (p !== to && shared(p, from) <= 0) continue;
    const last = out.at(-1);
    const isBeside = last && topOf(p) - bottomOf(last) < Math.min(p.size, last.size) * SAME_LINE;
    if (!isBeside) out.push(p);
    else if ((p === to && last !== from) || (last !== from && last !== to && shared(p, from) > shared(last, from))) out[out.length - 1] = p;
  }
  return out;
}

// List markers at the start of a paragraph ("•", "3.", "b)", "(iv)"): reading them and counting on. Shared by
// the edit box and the PDF code, so it must not import MuPDF.

// (\uf000-\uf0ff: the bullets Word writes in Symbol and Wingdings)
const BULLET = "[•●○▪◦‣■□–\\-*➢✓✔❖\\uf000-\\uf0ff]|§(?=\\s+\\D)"; // (a "§" that isn't followed by a number is a square of Wingdings, as PowerPoint writes it)
const COUNT = "\\d{1,3}|[a-zA-Z]|[ivx]{2,5}|[IVX]{2,5}";
export const LIST_MARKER = new RegExp(`^\\s*(${BULLET}|(?:${COUNT})[.)]|\\((?:${COUNT})\\))\\s`);
/** A bullet or number standing on its own (a "-" or "*" may be a table cell's "nothing"). */
export const LONE_MARKER = /^\s*([•●○▪◦‣■□➢✓✔❖§\uf000-\uf0ff]|\d{1,3}[.)])\s*$/;

const ROMAN = [["x", 10], ["ix", 9], ["v", 5], ["iv", 4], ["i", 1]];
const toRoman = (n) => ROMAN.reduce(([out, left], [sign, value]) => [out + sign.repeat(Math.floor(left / value)), left % value], ["", n])[0];
const fromRoman = (s) => [...s].reduce((sum, c, i) => {
  const value = (ch) => ({ i: 1, v: 5, x: 10 })[ch] ?? 0;
  return sum + (value(c) < value(s[i + 1]) ? -value(c) : value(c));
}, 0);

/**
 * The marker `text` starts with: {length: its units with the spaces after it, kind: "bullet" | "number" | "letter" |
 * "roman", value: which item it is (null for a bullet)}, or null.
 * shortcut: a lone i, v or x counts as Roman, so in a list by letters the item after "i." is "ii."
 */
export function markerOf(text) {
  const found = text.match(LIST_MARKER);
  if (!found) return null;
  const label = found[1];
  const body = label.replace(/[().]/g, "");
  const length = text.length - text.slice(found[0].length).trimStart().length;
  if (label.length === 1) return { length, label, kind: "bullet", value: null };
  if (/^\d/.test(body)) return { length, label, kind: "number", value: Number(body) };
  if (/^[ivx]+$/i.test(body)) return { length, label, kind: "roman", value: fromRoman(body.toLowerCase()) };
  return { length, label, kind: "letter", value: body.toLowerCase().charCodeAt(0) - 96 };
}

/** The label of item number `value` of the list `marker` is from; past "z." it can't count on, so it stays. */
export function labelFor({ label, kind }, value) {
  if (kind === "bullet" || value < 1 || (kind === "letter" && value > 26)) return label;
  const body = kind === "number" ? String(value) : kind === "roman" ? toRoman(value) : String.fromCharCode(96 + value);
  return label.replace(/[^().]+/, () => (/[A-Z]/.test(label) ? body.toUpperCase() : body));
}

/** Runs of a list item with the marker's label replaced; its look stays. */
export function relabel(runs, label) {
  const old = markerOf(runs.map((r) => r.text).join(""));
  if (!old) return runs;
  let [skip, left] = [runs.map((r) => r.text).join("").indexOf(old.label), old.label.length];
  let written = false;
  return runs.map((run) => {
    const from = Math.min(skip, run.text.length);
    skip -= from;
    const cut = Math.min(left, run.text.length - from);
    left -= cut;
    const put = cut && !written ? label : "";
    written ||= Boolean(cut);
    return cut ? { ...run, text: run.text.slice(0, from) + put + run.text.slice(from + cut) } : run;
  }).filter((run) => run.text);
}

// Underlines and strikethroughs. A PDF has no underlined letters, only thin lines drawn near them; here such
// lines are matched with the letters they belong to, so an edit can take them along.

const THIN = 0.15;             // a line through or under text is at most this thick (font sizes)
const UNDER = [0.02, 0.35];    // an underline's middle is this far below the baseline (font sizes)...
const THROUGH = [-0.45, -0.15]; // ...and a strikethrough's this far (above it)
const EDGE = 0.2;              // it starts and ends where letters do, within this many font sizes
const TOUCH = 0.5;             // pt; pieces of one line end to end

/** Lines drawn in pieces (one per word or run), joined: [{rect, color, parts}]. */
function joined(rules) {
  const out = [];
  for (const rule of [...rules].sort((a, b) => a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0])) {
    const { rect: r, color } = rule;
    const last = out.findLast(({ rect: o, color: c }) => Math.abs(o[1] - r[1]) < 0.1 && Math.abs(o[3] - r[3]) < 0.1
      && r[0] <= o[2] + TOUCH && r[0] >= o[0] && String(c) === String(color));
    if (last) {
      last.rect = [last.rect[0], last.rect[1], Math.max(last.rect[2], r[2]), last.rect[3]];
      last.parts.push(r);
    } else {
      out.push({ rect: r, color, parts: [r] });
    }
  }
  return out;
}

/**
 * Tell the letters of `lines` which of `rules` ({rect, color}: thin horizontal drawings, page space) underline them or strike
 * them through: `ch.underline` / `ch.strike` = {drop: how far below the baseline, thickness (both font sizes), color,
 * parts: the drawings}. A line longer than the words above it is a border or a separator, and isn't theirs.
 */
export function markLetters(lines, rules) {
  if (!rules.length) return lines;
  const all = joined(rules);
  return lines.map((line) => {
    if (!line.horizontal || !line.text.trim()) return line;
    const { size, baseline, chars } = line;
    const inked = chars.filter((ch) => ch.c.trim());
    const near = all.flatMap(({ rect: [x0, y0, x1, y1], color, parts }) => {
      const [drop, thickness] = [((y0 + y1) / 2 - baseline) / size, (y1 - y0) / size];
      const key = drop >= UNDER[0] && drop <= UNDER[1] ? "underline" : drop >= THROUGH[0] && drop <= THROUGH[1] ? "strike" : null;
      if (!key || thickness > THIN) return [];
      const over = inked.filter(({ quad: q }) => (q[0] + q[2]) / 2 > x0 && (q[0] + q[2]) / 2 < x1);
      if (!over.length || over[0].quad[0] - x0 > size * EDGE || x1 - over.at(-1).quad[2] > size * EDGE * 2) return []; // (a space at its end may be underlined)
      return [{ key, x0, x1, mark: { drop, thickness, color, parts } }];
    });
    if (!near.length) return line;
    return { ...line, chars: chars.map((ch) => {
      const x = (ch.quad[0] + ch.quad[2]) / 2;
      const marks = near.filter((n) => x > n.x0 && x < n.x1);
      return marks.length ? { ...ch, ...Object.fromEntries(marks.map(({ key, mark }) => [key, mark])) } : ch;
    }) };
  });
}

/** What tells one mark from another in a style. */
export const markKey = (mark) => (mark ? `${mark.drop.toFixed(2)},${mark.thickness.toFixed(3)},${mark.color}` : "");

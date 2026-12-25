// Tables in the text editor: which cell each line of text is in, how it's set there, and how a row changes with its text.
// A PDF doesn't store tables, only lines, fills and text, so they're found as for Word (pdf-layout.js), and a table is
// only used when its text sits in its cells. Where it doesn't, its text is edited like any other.
import { markerOf } from "./lists.js";
import { DOUBLE, tablesOn } from "./pdf-layout.js";
import { SPACE_GAP, boxAround, measured } from "./textedit-lines.js";

const OVER = 1;          // pt; a letter may reach this far over its cell's side
const CELL_GAP = 0.5;    // font sizes; text goes on in another cell after a gap wider than this, a space is narrower
const STRAYS = 0.2;      // when more than this share of its text runs over the lines, it isn't a table
const LETTER_TOP = 0.6;  // font sizes above the baseline: about where small letters end
const SAME_EDGE = 0.5;   // pt; edges set flush agree this closely
const SAME_MIDDLE = 0.15; // font sizes; middles of centred lines agree this closely
const EVEN = 0.6;        // font sizes; what's left and right of a centred line differs by at most this
const MIN_INDENT = 1.5;  // font sizes; text this far from its cell's side isn't just kept clear of it
const MOST = 2 / 3;      // texts side by side are in rows when at least this share of the heights where they're level looks like one

const EXTRA_ROOM = 0.8;  // line spacings; a row with this much more room than the table's tightest one has some to spare
const KNOWN_ROOM = 0.5;  // line spacings; with less room than this it doesn't show where in its cell text is set
const TOO_LITTLE = 1.5;  // pt; a row doesn't grow by less than this when a cell had room for the rest
const CUT_ABOVE = [0.5, 2]; // pt; how far above the line under a row what's above it is told from what's below
const TALL = [0.9, 0.25]; // font sizes above and below the baseline: how high a line of text is

const EDGE = [0.5, 2];   // pt; what's drawn this close to a cell's top or bottom, or to its sides, is the cell's own

const near = (a, b, slack) => Math.abs(a - b) <= slack;
const mid = (l) => (l.left + l.right) / 2;
/** Left and right edge of a letter. */
const sidesOf = ({ quad: q }) => [Math.min(q[0], q[4]), Math.max(q[2], q[6])];

/** A line of text as tablesOn takes it. */
const asRead = ({ bbox, wmode, chars }) => ({ bbox, vertical: wmode === 1,
  chars: chars.map((ch) => { const [x0, x1] = sidesOf(ch); return { c: ch.c, size: ch.size, baseline: ch.origin[1], x0, x1 }; }) });

/** The cell of `table` that text at x, on a line at `baseline`, is in. */
const cellAt = (table, x, { baseline, size }) => table.cells.find(({ rect: [x0, y0, x1, y1] }) => {
  const y = baseline - size * LETTER_TOP / 2;
  return x >= x0 && x <= x1 && y >= y0 && y <= y1;
});

/** The pieces of a line that are in different cells of `table`, each {cell, chars, isStray}: a stray one runs out of the cell it starts in. */
export function piecesOf(table, line) {
  const pieces = [];
  let end = -Infinity; // where the letter before ended
  for (const ch of line.chars) {
    const last = pieces.at(-1);
    if (!ch.c.trim()) { last?.chars.push(ch); continue; }
    const [x0, x1] = sidesOf(ch);
    const cell = cellAt(table, (x0 + x1) / 2, line);
    if (!last || (cell && cell !== last.cell && x0 - end > ch.size * CELL_GAP)) pieces.push({ cell, chars: [ch] });
    else last.chars.push(ch);
    end = x1;
  }
  return pieces.map(({ cell, chars }) => {
    const shown = chars.slice(0, chars.findLastIndex((ch) => ch.c.trim()) + 1);
    const [x0, x1] = [sidesOf(shown[0])[0], sidesOf(shown.at(-1))[1]];
    const isStray = !cell || x0 < cell.rect[0] - OVER || x1 > cell.rect[2] + OVER
      || line.baseline - line.size * LETTER_TOP < cell.rect[1] - OVER || line.baseline > cell.rect[3] + OVER;
    return { cell, chars: shown, isStray };
  });
}

/** How far text keeps from the sides of the cells in a column: what's usual there, else in the whole table, if that's at most a font size. */
function paddingOf(table, { col, colSpan }) {
  const gapsIn = (cells) => cells.flatMap(({ rect, lines }) => lines.filter((l) => !l.isStray).map((l) => Math.min(l.left - rect[0], rect[2] - l.right)));
  const most = Math.max(0, ...table.cells.flatMap(({ lines }) => lines.map((l) => l.size)));
  const own = Math.min(...gapsIn(table.cells.filter((c) => c.col === col && c.colSpan === colSpan)));
  return Math.max(0, [own, Math.min(...gapsIn(table.cells))].find((gap) => gap <= most) ?? most / 2); // (short texts in the middle of their cells don't tell)
}

/** Whether these lines, side by side, are items of lists; not when they count on from one to the next, like steps in a grid. */
function areItems(lines) {
  const items = [...lines].sort((a, b) => a.left - b.left).map((l) => markerOf(l.text)).filter(Boolean);
  return items.length > 1 && !items.every(({ value }, i) => !i || (value !== null && value === items[i - 1].value + 1));
}
/** Which of `level`, texts side by side each, are rows: every text starts there, and they aren't items of lists. None when too many aren't. */
export function rowsAmong(level, isStart) {
  const rows = level.filter((side) => !areItems(side) && side.every(isStart));
  return rows.length >= level.length * MOST ? rows : [];
}
/** Whether all lines of a cell look the same, unlike a title and the text under it. */
const isPlain = ({ lines }) => lines.every((l) => l.font.bold === lines[0].font.bold && near(l.size, lines[0].size, SAME_EDGE));

/** Whether a line of a cell looks like the text of the line above it going on. */
function goesOn({ cell, baseline, text, size, left, firstWordEnd }) {
  const above = cell.lines.filter((l) => l.baseline < baseline - OVER).reduce((a, b) => (!a || b.baseline > a.baseline ? b : a), null);
  return above !== null && /\S\s+\S/.test(above.text) && /^\s*\p{Ll}/u.test(text)
    && above.right - above.left + size * SPACE_GAP + firstWordEnd - left > cell.right - cell.left - 1;
}

/**
 * Give the lines a table's rows start with `startsRow` where nothing is drawn between those rows: several texts are level there, and
 * none just goes on. Without that, names as wide as their column would be read as one text. Cells with one or two lines, such as a
 * title beside several rows, don't count.
 */
function markRows(cells) {
  for (const row of Map.groupBy(cells, ({ rect }) => `${rect[1]} ${rect[3]}`).values()) {
    const lines = row.filter((c) => c.lines.length > 2).flatMap((c) => c.lines).sort((a, b) => a.baseline - b.baseline);
    const heights = lines.map((l) => l.baseline).filter((y, i, all) => !i || y - all[i - 1] > OVER);
    const level = heights.map((y) => lines.filter((l) => near(l.baseline, y, OVER))).filter((side) => side.length > 1).slice(1);
    const rows = rowsAmong(level, (l) => !goesOn(l));
    if (rows.length > 1) for (const line of rows.flat()) line.startsRow = true;
  }
}

/**
 * A page's `lines`, with those in its tables split where another cell starts. Those have a `cell`: {row, col, rowSpan, colSpan,
 * rect, left, right: between which its text is set, lines, table: {bbox, xs, ys, cells, segments, isPart}}, and may have `startsRow`. `known`: rows
 * that are there (see rowsFrom), also when they don't look like a table by themselves; `isPart`: whether a table is (among) those, so not just a box around a text.
 */
export function withCells(page, lines, known = null) {
  let out = lines;
  for (const found of [...tablesOn(page, lines.map(asRead)), ...(known ? [known] : [])]) {
    const [x0, y0, x1, y1] = found.bbox;
    const isIn = (l) => l.horizontal && l.text.trim() && !l.cell && l.left > x0 - OVER && l.left < x1 && l.baseline > y0 && l.baseline - l.size * LETTER_TOP / 2 < y1;
    const split = new Map(out.filter(isIn).map((l) => [l, piecesOf(found, l)]));
    const pieces = [...split.values()].flat();
    // (text that's too long for its cell runs over the line beside it, but starts where its column's other texts do)
    const startOf = ({ chars }) => sidesOf(chars[0])[0];
    const isTooLong = (p) => found.segments.some((s) => s.dir === "v" && near(s.at, p.cell.rect[2], OVER) && s.from < p.cell.rect[1] + OVER && s.to > p.cell.rect[3] - OVER)
      && pieces.some((o) => !o.isStray && o.cell.col === p.cell.col && near(startOf(o), startOf(p), OVER));
    if (!pieces.every((p) => p.cell) || pieces.filter((p) => p.isStray && !isTooLong(p)).length > pieces.length * STRAYS) continue;
    // what looks like a column, but has only text that runs out of it, is the space beside a box's text
    const columns = Map.groupBy(pieces, (p) => p.cell.col);
    if ([...columns.values()].some((column) => column.every((p) => p.isStray))) continue;
    const table = { isPart: known !== null && y0 < known.bbox[3] && y1 > known.bbox[1], bbox: found.bbox, xs: found.xs, ys: found.ys, segments: found.segments, cells: [] };
    const cells = new Map(found.cells.map(({ row, col, rowSpan, colSpan, rect }) => [`${row}:${col}`, { row, col, rowSpan, colSpan, rect, lines: [], table }]));
    table.cells.push(...cells.values());
    out = out.flatMap((line) => split.get(line)?.map(({ cell: { row, col }, chars, isStray }, _, all) => {
      const cell = cells.get(`${row}:${col}`);
      const own = { ...(all.length > 1 ? measured({ ...line, chars, bbox: boxAround(chars) }) : line), cell, isStray };
      cell.lines.push(own);
      return own;
    }) ?? [line]);
    const isOpen = !found.segments.some((s) => s.dir === "v"); // nothing but a gap between its columns
    for (const cell of table.cells) {
      const padding = paddingOf(table, cell);
      const gap = isOpen && cell.col + cell.colSpan < found.xs.length - 1 ? CELL_GAP * Math.max(0, ...cell.lines.map((l) => l.size)) : 0;
      Object.assign(cell, { left: cell.rect[0] + padding, right: cell.rect[2] - Math.max(padding, gap) });
    }
    markRows(table.cells);
  }
  return out;
}

/** How a line that's a paragraph by itself is set in its cell: by the room beside it, or like most lines of its column. */
export function alignmentInCell(line) {
  const { cell, size } = line;
  const [before, after] = [line.left - cell.rect[0], cell.rect[2] - line.right];
  const isEven = near(before, after, size * EVEN);
  if (isEven && before > size * MIN_INDENT) return "center";
  const others = cell.table.cells.filter((c) => c.col === cell.col && c.colSpan === cell.colSpan).flatMap((c) => c.lines).filter((l) => l !== line);
  const apart = (a, b) => Math.abs(a - b) > 1;
  // (lines of one width agree on everything, and so tell nothing)
  const votes = {
    left: others.filter((l) => near(l.left, line.left, SAME_EDGE) && apart(l.right, line.right)).length,
    center: others.filter((l) => near(mid(l), mid(line), size * SAME_MIDDLE) && apart(l.left, line.left)).length,
    right: others.filter((l) => near(l.right, line.right, SAME_EDGE) && apart(l.left, line.left)).length,
  };
  const [align, count] = Object.entries(votes).reduce((a, b) => (b[1] > a[1] ? b : a));
  if (count) return align;
  if (line.left - cell.left < 1) return "left";
  if (isEven) return "center";
  return cell.right - line.right < 1 ? "right" : "left";
}

/** How far right a line of a cell could have gone on. */
export function reachInCell(line) {
  const { cell: { left, right } } = line;
  return alignmentInCell(line) === "left" ? right : line.right + right - left - (line.right - line.left);
}

/** Between which edges a paragraph of a cell is set, for how it's aligned; undefined when that's from its own left on. */
export function columnInCell(align, para) {
  const { left, right } = para[0].cell;
  if (align === "right") return [Math.min(left, ...para.map((l) => l.left)), para[0].right];
  if (align !== "center") return undefined;
  const middle = mid(para[0]);
  const half = Math.max(Math.min(middle - left, right - middle), ...para.map((l) => (l.right - l.left) / 2));
  return [middle - half, middle + half];
}

// ---------- a row and its text ----------

/** Whether a shape is in a cell, maybe up to its top or bottom edge. Its borders, a bar beside its text and the shade behind all of it aren't: they're the cell's own, and get longer with it. */
export const isInCell = ([x0, y0, x1, y1], [a, b, c, d]) => a >= x0 - EDGE[0] && c <= x1 + EDGE[0] && b >= y0 - EDGE[0] && d <= y1 + EDGE[0]
  && c > x0 + EDGE[1] && a < x1 - EDGE[1] && d > y0 + EDGE[1] && b < y1 - EDGE[1] && !(b < y0 + EDGE[1] && d > y1 - EDGE[1]);
/** Whether height `y` is that of a cell's top or bottom edge. */
export const isAtEdge = ([, y0, , y1], y) => near(y, y0, EDGE[0]) || near(y, y1, EDGE[0]);

/** The place of a line of text, as high for all fonts (a maths font may say that its letters are several lines high). */
function placeOf({ bbox: [x0, , x1], baseline, chars }) {
  const size = Math.max(...chars.map((ch) => ch.size));
  return [x0, baseline - size * TALL[0], x1, baseline + size * TALL[1]];
}

/** Whether a picture, a link or a form field has its place in a cell or a row. */
export const isPlacedIn = ([x0, y0, x1, y1], [a, b, c, d]) => a > x0 - CUT_ABOVE[1] && c < x1 + CUT_ABOVE[1] && (b + d) / 2 > y0 && (b + d) / 2 < y1 && d - b < y1 - y0 + 2 * CUT_ABOVE[1];

/** Whether a table has a line above its first row: nothing else tells how tall that is. */
const hasTopLine = (table) => linesAt(table, table.ys[0]).length > 0;

const total = ({ above, below }) => above + below;
const least = (gaps) => gaps.reduce((a, b) => (total(b) < total(a) ? b : a));

/** The most common of `values`, or undefined without any. */
function mostCommon(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].reduce((a, b) => (b[1] > a[1] ? b : a), [undefined, 0])[0];
}

/**
 * Without a line between its rows (as most LaTeX tables are), one cell here is several of the table's. The next of those rows starts
 * below `para` where several cells `row` of it, without titles or lists, have a new paragraph on one line, and none has one that goes on: {cut: how far
 * down the page that is, spare: how much lower than the other cells `para`'s ends above it (negative: how much higher)}, or null.
 */
function openRowUnder(para, row, isStart) {
  const last = para.at(-1).baseline;
  const isLevel = (l, y) => near(l.baseline, y, OVER);
  const firstFrom = ({ lines }, y) => lines.filter((l) => l.baseline > y - OVER).reduce((a, b) => (!a || b.baseline < a.baseline ? b : a), null);
  const heights = [...new Set(row.flatMap((c) => c.lines).filter((l) => placeOf(l)[1] > last - OVER).map((l) => l.baseline))].sort((a, b) => a - b);
  const y = heights.find((at) => {
    const firsts = row.map((c) => firstFrom(c, at)).filter(Boolean);
    const level = firsts.filter((l) => isLevel(l, at));
    if (level.length < 2 || !firsts.every(isStart)) return false;
    return level.every((l) => l.startsRow) || (!areItems(level) && level.every((l) => isPlain(l.cell)));
  });
  if (y === undefined) return null;
  const lowest = (cells) => Math.max(...cells.flatMap((c) => c.lines).filter((l) => l.baseline < y - OVER).map((l) => placeOf(l)[3]), -Infinity);
  const top = Math.min(...row.flatMap((c) => c.lines).filter((l) => isLevel(l, y)).map((l) => placeOf(l)[1]));
  return { cut: (lowest(row) + top) / 2, spare: lowest([para[0].cell]) - lowest(row.filter((c) => c !== para[0].cell)) };
}

/**
 * The room that the cells of `table` have around what's in them: {contentOf: (cell) => the boxes of that, reaching: (y) => the cells that end at
 * height y or go on below, paddingAt: (y) => what a cell that fills the row ending there keeps free, {above, below}, freeIn: (cell, padding) => how much taller
 * its text can get in it, valignOf: (cell) => where its text is: 0 at the top, 0.5 in the middle, 1 at the bottom, usual: what the fullest cell keeps
 * free}. `boxes` are the page's pictures and whatever else has its place in a cell, `drawings` its shapes.
 */
function roomIn(table, boxes, drawings, leading) {
  const isBehind = ([a, b, c, d], [x0, y0, x1, y1]) => a < x1 && c > x0 && b < y1 && d > y0;
  /** What's drawn in a cell beside its text, like a symbol. */
  const drawnIn = ({ rect, lines }) => drawings.filter((box) => isInCell(rect, box) && !isAtEdge(rect, box[1]) && !isAtEdge(rect, box[3]) && !lines.some((l) => isBehind(box, placeOf(l))));
  const contentOf = ({ rect, lines }) => [...lines.map(placeOf), ...drawnIn({ rect, lines }), ...boxes.filter((box) => isPlacedIn(rect, box))];
  const gaps = new Map(); // cell -> the room above and below what's in it
  for (const c of table.cells) {
    const content = contentOf(c);
    if (content.length) gaps.set(c, { above: Math.min(...content.map((b) => b[1])) - c.rect[1], below: c.rect[3] - Math.max(...content.map((b) => b[3])) });
  }
  const reaching = (y) => table.cells.filter(({ rect }) => rect[1] < y - OVER && rect[3] > y - OVER);
  const tightest = (y) => { const known = reaching(y).flatMap((c) => gaps.get(c) ?? []); return known.length ? [least(known)] : []; };
  const sure = table.ys.slice(hasTopLine(table) ? 0 : 2).flatMap(tightest);
  const usual = least(sure.length ? sure : table.ys.flatMap(tightest));
  const paddingAt = (y) => { const [own] = tightest(y); return !own || total(own) - total(usual) >= leading * EXTRA_ROOM ? usual : own; };
  const freeIn = (c, padding) => (gaps.has(c) ? Math.max(0, total(gaps.get(c)) - total(padding)) : Infinity);
  const shownValign = (c) => {
    const padding = paddingAt(c.rect[3]);
    const free = freeIn(c, padding);
    if (!Number.isFinite(free) || free < leading * KNOWN_ROOM) return [];
    const share = (gaps.get(c).above - padding.above) / free;
    return [[0, 0.5, 1].reduce((a, b) => (Math.abs(b - share) < Math.abs(a - share) ? b : a))];
  };
  // (a symbol in the middle of its cell doesn't tell that the text of others is)
  const valignOf = (c) => [[c], table.cells.filter((o) => o.col === c.col), table.cells.filter((o) => o.lines.length), table.cells]
    .map((cells) => mostCommon(cells.flatMap(shownValign))).find((valign) => valign !== undefined) ?? 0;
  return { contentOf, reaching, paddingAt, freeIn, valignOf, usual };
}

/**
 * How `para` shares its row, for growCell: {rect: of its cell, para: its box, free: how much taller its text can get in it as it is,
 * valign: see roomIn, next: the top of what's under it in the cell or null, beside:
 * [{rect, free, valign}] for the other cells that end with it or go on below, open: see openRowUnder, cells: the places of all the
 * table's, end: how far down its row, with those joined to it by a merged cell, reaches, add: see newRowUnder, remove: see rowToDelete; both null when the table is just
 * a box around a text}. `boxes`, `drawings`: see roomIn.
 * `isStart` tells whether a line starts a paragraph.
 */
export function rowAround(para, boxes, drawings, leading, isStart = () => false) {
  const { cell } = para[0];
  const { table } = cell;
  const { contentOf, reaching, paddingAt, freeIn, valignOf, usual } = roomIn(table, boxes, drawings, leading);
  const [, , , bottom] = cell.rect;
  const padding = paddingAt(bottom);
  const describe = (c) => ({ rect: c.rect, free: freeIn(c, padding), valign: valignOf(c) });
  const places = para.map(placeOf);
  const own = [0, 1, 2, 3].map((i) => (i < 2 ? Math.min : Math.max)(...places.map((b) => b[i])));
  const under = contentOf(cell).map(([, y]) => y).filter((y) => y > (own[1] + own[3]) / 2);
  const row = reaching(bottom);
  const isWhole = row.every(({ rect }) => near(rect[1], cell.rect[1], OVER) && near(rect[3], bottom, OVER));
  const open = isWhole ? openRowUnder(para, row, isStart) : null;
  const all = rowsOf(table, isStart);
  const isBox = !table.isPart && table.cells.filter((c) => c.lines.length).length < 2;
  return { ...describe(cell), para: own, next: under.length ? Math.min(...under) : null, open,
    beside: row.filter((c) => c !== cell).map(describe), cells: table.cells.map((c) => c.rect), end: open?.cut ?? all.edges.find(({ at }) => at > bottom - OVER).at,
    ...(isBox ? { add: null, remove: null } : { add: newRowUnder(cell, usual, all), remove: rowToDelete(cell, all) }) };
}

/**
 * A line without letters in the empty cell at [x, y] of a table with some of these `lines`, where text typed there would be: like the nearest text in its
 * column, a header's last. {line, align, column: between which edges it's set}, or null where there's no such cell or something else is in it. `boxes`,
 * `drawings`: see roomIn; `leadingOf` gives a line's spacing.
 */
export function emptyLineAt(lines, [x, y], boxes, drawings, leadingOf) {
  const tables = new Set(lines.map((l) => l.cell?.table).filter(Boolean));
  const cell = [...tables].flatMap((t) => t.cells).find(({ rect: [x0, y0, x1, y1] }) => x > x0 && x < x1 && y > y0 && y < y1);
  if (!cell || cell.lines.length) return null;
  const { table, rect: [, top, , bottom] } = cell;
  const isInColumn = (c) => c.col === cell.col && c.colSpan === cell.colSpan;
  /** How little a text tells about this cell's: less in another column, least in the first row. */
  const unlike = ({ cell: c }) => Math.abs(c.row - cell.row) + (isInColumn(c) ? 0 : table.ys.length) + (c.row ? 0 : 2 * table.ys.length);
  const nearest = (texts) => texts.reduce((a, b) => (!a || unlike(b) < unlike(a) ? b : a), null);
  const texts = table.cells.flatMap((c) => c.lines.filter((l) => !l.isStray).toSorted((a, b) => a.baseline - b.baseline).slice(0, 1));
  const like = nearest(texts) ?? nearest(table.cells.flatMap((c) => c.lines));
  const { size } = like;
  const { contentOf, paddingAt, valignOf } = roomIn(table, boxes, drawings, leadingOf(like));
  if (bottom - top < size || contentOf(cell).length) return null; // (a gap between two cards, or a picture)
  const { above, below } = paddingAt(bottom);
  const free = Math.max(0, bottom - top - above - below - size * (TALL[0] + TALL[1]));
  const baseline = top + above + free * valignOf(cell) + size * TALL[0];
  const over = nearest(texts.filter((l) => isInColumn(l.cell)));
  const align = over ? alignmentInCell(over) : "left";
  const column = (over && columnInCell(align, [over])) ?? [over?.left ?? cell.left, cell.right];
  const [left] = column;
  const line = { ...like, cell, text: "", left, right: left, baseline, bbox: [left, baseline - size * TALL[0], left, baseline + size * TALL[1]],
    chars: [{ ...like.chars[0], c: "", size, origin: [left, baseline] }], startsRow: false };
  cell.lines.push(line);
  return { line, align, column };
}

/** The lines that make up the edge of a row at height `at`: a double line is one edge. */
const linesAt = ({ segments }, at) => segments.filter((s) => s.dir === "h" && near(s.at, at, DOUBLE));

/** The edge of a row at height `at`, with how high and low the line there reaches. */
function edgeAt(table, at) {
  const lines = linesAt(table, at);
  return { at, top: Math.min(at, ...lines.map((s) => s.at - s.width / 2)), bottom: Math.max(at, ...lines.map((s) => s.at + s.width / 2)) };
}

/** The edges between a table's rows, its own top and bottom too, but not where a merged cell goes on: [{at, top, bottom}]. */
export const rowEdges = (table) => table.ys.filter((y) => table.cells.every(({ rect: [, top, , bottom] }) => top > y - OVER || bottom < y + OVER))
  .map((y) => edgeAt(table, y));

/** The rows of a table from height `at` on, `by` points further down: as tablesOn finds a table. */
export function rowsFrom({ bbox: [x0, y0, x1, y1], xs, ys, cells, segments }, at, by) {
  const first = ys.findIndex((y) => y > at - OVER);
  const lower = ([a, b, c, d]) => [a, b + by, c, d + by];
  return {
    bbox: lower([x0, Math.max(y0, at), x1, y1]), xs, ys: ys.slice(first).map((y) => y + by),
    cells: cells.filter((c) => c.row >= first).map(({ row, col, rowSpan, colSpan, rect }) => ({ row: row - first, col, rowSpan, colSpan, rect: lower(rect) })),
    segments: segments.flatMap((s) => (s.dir === "h" ? (s.at > at - OVER ? { ...s, at: s.at + by } : [])
      : s.to > at + OVER ? { ...s, from: Math.max(s.from, at) + by, to: s.to + by } : [])),
  };
}

/** How far from a line a page is cut, in the `room` between that and the text beside it. */
const awayFrom = (room) => Math.min(CUT_ABOVE[1], Math.max(CUT_ABOVE[0], room / 2));
/** Where a page is cut to make the row that `cell` ends in taller: just above the line under it, in the room below its text. */
export function cutUnder({ rect: [, , , bottom], table }) {
  const texts = table.cells.filter(({ rect }) => near(rect[3], bottom, OVER)).flatMap((c) => c.lines.map((l) => l.bbox[3]));
  const { top: edge } = edgeAt(table, bottom);
  return edge - awayFrom(edge - Math.max(...texts, -Infinity));
}

const textsIn = ({ cells }) => cells.flatMap((c) => c.lines).filter((l) => l.text.trim());

/**
 * The rows of a table, those joined by a merged cell as one: {edges: between them (see rowEdges), rows: [{top, bottom, cells}], lowest: how high the lowest with
 * text is, isUnlined: whether nothing tells where the row that's asked about starts or ends}. `isStart`: see rowAround.
 */
function rowsOf(table, isStart) {
  const edges = rowEdges(table);
  const rows = edges.slice(1).map(({ at: bottom }, r) => ({ top: edges[r].at, bottom, cells: table.cells.filter(({ rect }) => rect[1] > edges[r].at - OVER && rect[3] < bottom + OVER) }));
  const withText = rows.filter((r) => textsIn(r).length);
  const lowest = Math.min(...withText.filter((r, _, { length }) => r !== rows[0] || length === 1 || hasTopLine(table)).map((r) => r.bottom - r.top));
  const sides = table.segments.filter((s) => s.dir === "v");
  /** The outer sides of a row: [the left one, the right one]. */
  const around = (row) => { const at = sides.filter((s) => s.from < row.bottom - OVER && s.to > row.top + OVER).map((s) => s.at); return [Math.min(...at), Math.max(...at)]; };
  const [left, right] = [Math.max(...withText.map((r) => around(r)[0])), Math.min(...withText.map((r) => around(r)[1]))];
  // (the gap between boxes has no sides like theirs, only lines that join them, and where no row has any it's lower than those with text)
  const isGap = (row) => !textsIn(row).length && (sides.length ? around(row)[0] > left + OVER || around(row)[1] < right - OVER : row.bottom - row.top < lowest - OVER);
  const hasGaps = rows.some(isGap);
  /** Whether a row is several, see openRowUnder; where others have lines between them it may just have cells with several paragraphs. */
  const isSeveral = (row) => {
    const [first] = textsIn(row).sort((a, b) => a.baseline - b.baseline);
    return textsIn(row).some((l) => l.startsRow) || (rows.length < 3 && Boolean(first) && openRowUnder([first], row.cells, isStart) !== null);
  };
  return { edges, rows, lowest, isUnlined: (row) => hasGaps || isSeveral(row) };
}

/**
 * What it takes to add a row under the one that `cell` ends in: {cut: where what's below starts, which goes down by `height`, lines: the pieces of the line
 * that then divides the two rows there ([{at, from, to, width, color, dash}]), place: of its first cell}. The new row gets the look of the one that gets taller by this:
 * the one above it, but under the first row, which may be a header, the next one. `usual`: see roomIn; the last argument is from rowsOf. {problem} where it can't be done: a cell is
 * "joined" across there, or the rows are "unlined": there's nothing between them, or they're boxes with gaps.
 */
function newRowUnder(cell, usual, { edges, rows, lowest, isUnlined }) {
  const { table } = cell;
  const under = edges.findIndex(({ at }) => near(at, cell.rect[3], OVER));
  if (under === -1) return { problem: "joined" };
  const isFirst = under === 1 && edges.length > 2;
  const like = rows[isFirst ? under : under - 1];
  // its line looks like the nearest one between two rows, like the header's only without another
  const away = (i) => Math.abs(i - (isFirst ? 2 : under)) + (i === 1 ? edges.length : 0);
  const [found] = edges.map(({ at }, i) => ({ at, i, lines: linesAt(table, at) }))
    .filter(({ i, lines }) => lines.length && (edges.length === 2 || (i > 0 && i < edges.length - 1))).sort((a, b) => away(a.i) - away(b.i));
  if (!found || isUnlined(rows[under - 1]) || isUnlined(like)) return { problem: "unlined" };
  const size = mostCommon(textsIn(like).map((l) => l.size)) ?? cell.lines[0].size;
  const height = Math.max(total(usual) + size * (TALL[0] + TALL[1]), lowest);
  const { at, bottom } = edges[under];
  const [x0, , x1] = like.cells.reduce((a, b) => (b.rect[0] < a.rect[0] ? b : a)).rect;
  return {
    cut: isFirst ? bottom + awayFrom(Math.min(...textsIn(like).map((l) => l.bbox[1])) - bottom) : cutUnder(cell),
    height, place: [x0, at, x1, at + height],
    lines: found.lines.map((s) => ({ ...s, at: s.at - found.at + at + (isFirst ? height : 0) })),
  };
}

/**
 * What it takes to delete the row of `cell`: {cells: the places of its cells, box: around it with the lines above and under it, line: the place of the one of those two that
 * stays: the upper one, or under the last row the lower one, which the table ends in; none (null) with the only row, by: how far down what's below goes (up, so negative),
 * cuts: where that starts, and where it does for what the row's upper line is the top of}. {problem}: see newRowUnder.
 */
function rowToDelete(cell, { edges, rows, isUnlined }) {
  const r = rows.findIndex(({ cells }) => cells.includes(cell));
  const { top, bottom, cells } = rows[r];
  if (cells.some(({ rect }) => !near(rect[1], top, OVER) || !near(rect[3], bottom, OVER))) return { problem: "joined" };
  if (isUnlined(rows[r])) return { problem: "unlined" };
  const [above, under] = edges.slice(r, r + 2);
  // (its sides are lines too, and what's drawn from one to the other may start at their outside)
  const [x0, x1] = [Math.min(...cells.map(({ rect }) => rect[0])) - EDGE[1], Math.max(...cells.map(({ rect }) => rect[2])) + EDGE[1]];
  const between = (upper, lower) => [x0, upper.top, x1, lower.bottom];
  const by = above.at - under.at;
  const line = r === rows.length - 1 ? under : above;
  return { cells: cells.map(({ rect }) => rect), box: between(above, under), line: rows.length > 1 ? between(line, line) : null, by,
    cuts: [under.top - OVER, Math.max(under.bottom, above.bottom - by) + OVER] };
}

/**
 * What happens to a table when a paragraph in it gets `change` points taller (or shorter): {by: how much taller its row gets,
 * shift: how far down the paragraph itself goes, areas: for shiftPage}. `row` is from rowAround; `under(by, cut)` gives the areas under it, see underRow.
 */
export function growCell(row, under, change) {
  const { rect, para, free, valign, beside, open } = row;
  const indexOf = (r) => row.cells.findIndex((c) => String(c) === String(r));
  if (open) {
    const { cut, spare } = open;
    const by = change > 0 ? Math.max(0, change + Math.min(0, spare)) : Math.max(change, -Math.max(0, spare));
    const areas = under(by, cut);
    if (row.next < cut) areas.push({ cell: indexOf(rect), rect: [rect[0], para[3], rect[2], cut], para, by: change }, { cell: indexOf(rect), rect: [rect[0], cut, rect[2], rect[3]], by });
    return { by, shift: 0, areas };
  }
  const wanted = change > 0 ? change - free : free < OVER ? Math.max(change, -Math.min(...beside.map((c) => c.free))) : 0;
  const by = change > 0 && wanted < (free > OVER ? TOO_LITTLE : 0) ? 0 : wanted;
  const shift = valign * (by - change);
  const areas = [...under(by),
    { cell: indexOf(rect), rect, by: shift }, { cell: indexOf(rect), rect: [rect[0], para[3], rect[2], rect[3]], para, by: change },
    ...beside.map((c) => ({ cell: indexOf(c.rect), rect: c.rect, by: c.valign * by }))];
  return { by, shift, areas };
}

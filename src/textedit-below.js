// What's below a paragraph on its page, which moves when the paragraph gets longer or shorter: how wide that block is, and how low it may go.
import { BACKDROP_SHARE, LEVEL, areaOf, isVisible } from "./textedit-lines.js";
import { blockItems, contentTop, isPagesOwn, lowestOf, lowestText } from "./textedit-page.js";
import { cutUnder, rowsAmong } from "./textedit-table.js";

const EDGE_SLACK = 0.5; // pt
const NEAR = 2;         // pt
const near = (a, b, slack = EDGE_SLACK) => Math.abs(a - b) <= slack;

const DECORATION_SIDE = 2;    // a bar or box edge this many font sizes beside the paragraph belongs to it
const RUNS_OVER = 2;          // font sizes; a line of text that starts and ends this far from a side is on both sides of it
export const STRETCH = 1;     // pt; the slice of a decoration stretched to fill the space a paragraph grows by...
const SLICE_MARGIN = 1;       // ...which drawings must cross with this much to spare above and below

/** Whether text runs across a side of a shape: that's artwork behind it, an arrow or a marked word, not a box around it. */
const isRunOver = ([x0, y0, x1, y1], lines) => lines.some(({ bbox: [a, b, c, d], size }) => (b + d) / 2 > y0 && (b + d) / 2 < y1
  && [x0, x1].some((x) => a < x - size * RUNS_OVER && c > x + size * RUNS_OVER));

/**
 * The drawings around a paragraph that should grow or shrink with it (a callout's box and accent
 * bar, a table cell's sides): they start at or above its top and reach below its bottom, behind it, or
 * beside it when they're bars (a wider one is something else, a button or the next card, and so are its sides). {boxes: each of them,
 * rect: around them all}, or null. `lines`: the page's text.
 */
function decorationsAround(drawings, para, bounds, lines) {
  const size = para[0].size;
  const [top, bottom] = [Math.min(...para.map((l) => l.bbox[1])), Math.max(...para.map((l) => l.bbox[3]))];
  const [left, right] = [Math.min(...para.map((l) => l.bbox[0])), Math.max(...para.map((l) => l.bbox[2]))];
  const isBar = ([a, , c]) => c - a <= Math.max(BAR, size);
  const isBeside = (box) => box[2] <= left || box[0] >= right;
  const along = drawings.filter((box) => box[1] <= top + size && box[3] > bottom + 0.5 && areaOf(box) < areaOf(bounds) * BACKDROP_SHARE && !isRunOver(box, lines));
  const others = along.filter((box) => isBeside(box) && !isBar(box));
  const bars = along.filter((box) => isBeside(box) && isBar(box) && box[2] > left - size * DECORATION_SIDE && box[0] < right + size * DECORATION_SIDE
    && !others.some(([a, , c]) => box[2] > a - NEAR && box[0] < c + NEAR));
  // the nearest on each side; one further out is of what's beside it
  const sides = [...bars, ...along.filter(([a, , c]) => a <= left && c >= right)];
  const [first, last] = [Math.max(...sides.map(([a]) => a).filter((x) => x <= left)), Math.min(...sides.map(([, , c]) => c).filter((x) => x >= right))];
  const boxes = along.filter((box) => !isBeside(box) || (bars.includes(box) && box[2] > first - NEAR && box[0] < last + NEAR));
  // the cut must stay inside all of them
  return boxes.length ? { boxes, rect: around(boxes), innerBottom: Math.min(...boxes.map((r) => r[3])) } : null;
}

const CLEAR = 0.5; // pt; a letter a cut only touches would be lost
const TIGHT = 0.3; // tightly set lines overlap by at most this many font sizes
const BAR = 6;     // pt; something upright and narrower is a line or a bar beside text
const STICKS_OUT = 3; // pt; a shape or picture that reaches this far past the text above it is under more than that

const middleOf = ([a, , c]) => (a + c) / 2;
const isBetween = (box, [x0, x1]) => middleOf(box) > x0 && middleOf(box) < x1;
const isWithin = ([a, b, c, d], [x0, y0, x1, y1]) => a > x0 - NEAR && b > y0 - NEAR && c < x1 + NEAR && d < y1 + NEAR;
const around = (boxes) => [0, 1, 2, 3].map((i) => (i < 2 ? Math.min : Math.max)(...boxes.map((box) => box[i])));

/**
 * The sides [x0, x1] of the block under a paragraph, moved out until no line in it crosses them, and no shape or picture under its text
 * does (a wide line or a table would be cut in two). `was`: what they were.
 */
function widened(sides, lines, { column, solid, bounds: [px0, , px1] }, was = sides) {
  const boxes = lines.map((l) => l.bbox);
  let [x0, x1] = sides;
  for (;;) {
    const [left, , right] = around([column, ...boxes.filter(([a, , c]) => a >= x0 && c <= x1)]);
    const under = solid.filter(([a, , c]) => a < right - STICKS_OUT && c > left + STICKS_OUT && (a < x0 - STICKS_OUT || c > x1 + STICKS_OUT));
    const crossing = [...boxes, ...under].filter(([a, , c]) => (a < x0 && c > x0 && x0 > px0) || (a < x1 && c > x1 && x1 < px1));
    if (!crossing.length) break;
    x0 = Math.max(px0, Math.min(x0, ...crossing.filter(([a]) => a < x0).map(([a]) => a - 1)));
    x1 = Math.min(px1, Math.max(x1, ...crossing.filter(([, , c]) => c > x1).map(([, , c]) => c + 1)));
  }
  // the block goes on halfway to the text beyond a side, or to the page's edge without any: what's drawn behind its text, or before it, goes along
  const [ends, starts] = [boxes.map((box) => box[2]).filter((x) => x <= x0), boxes.map((box) => box[0]).filter((x) => x >= x1)];
  if (x0 !== was[0]) x0 = ends.length ? (Math.max(...ends) + x0) / 2 : px0;
  if (x1 !== was[1]) x1 = starts.length ? (Math.min(...starts) + x1) / 2 : px1;
  return [x0, x1];
}

/** The `tables` that a block with these sides has a part of, and the `rows` of texts level with each other: the box of each. What's beside the box the paragraph is in isn't in a row with it. */
function rowsIn(sides, { under, found, groupOf }) {
  const shown = under.filter((l) => l.horizontal && (!found || l.bbox[1] > found.rect[3] || (l.bbox[0] > found.rect[0] - 1 && l.bbox[2] < found.rect[2] + 1)));
  const [inside, beside] = [true, false].map((isIn) => shown.filter((l) => isBetween(l.bbox, sides) === isIn));
  const level = inside.map((l) => [l, ...beside.filter((o) => near(o.baseline, l.baseline, l.size * LEVEL))]).filter((side) => side.length > 1);
  return { tables: inside.filter((l) => l.cell).map((l) => l.cell.table.bbox), rows: rowsAmong(level, (l) => groupOf(l)[0] === l).map((row) => around(row.map((l) => l.bbox))) };
}

/** Cards or pictures beside the block that are level with one in it and as large, where no text stands above them beside the paragraph: they're in a row with it. */
function cardsBeside(sides, { para, lines, solid }) {
  const large = solid.filter(([a, b, c, d]) => c - a > BAR && d - b > BAR);
  const inside = large.filter((box) => isBetween(box, sides));
  const isLike = (box, own) => [1, 3].every((i) => near(own[i], box[i], NEAR)) && near(own[2] - own[0], box[2] - box[0], NEAR);
  const isUnderText = ([x0, y0, x1]) => lines.some((l) => !para.includes(l) && isVisible(l) && l.bbox[0] < x1 && l.bbox[2] > x0 && l.bbox[3] > para[0].bbox[1] && l.bbox[1] < y0);
  return large.filter((box) => !inside.includes(box) && inside.some((own) => isLike(box, own)) && !isUnderText(box));
}

/** Whether a line under the paragraph is of a text that starts further up, beside it. */
const isTorn = (line, { under, groupOf }) => !groupOf(line).every((l) => under.includes(l));

/** The sides moved out for tables, the rows of a form and those of cards, which move whole; not for rows that text beside the paragraph would be torn by, unless it `mayTear`. */
function withRows(sides, on, mayTear) {
  const { under, bounds: [px0, , px1] } = on;
  const { tables, rows } = rowsIn(sides, on);
  const boxes = [...tables, ...rows, ...cardsBeside(sides, on)];
  const next = [Math.max(px0, Math.min(sides[0], ...boxes.map((box) => box[0] - 1))), Math.min(px1, Math.max(sides[1], ...boxes.map((box) => box[2] + 1)))];
  if (String(next) === String(sides)) return sides;
  if (!mayTear && under.some((l) => !isBetween(l.bbox, sides) && l.bbox[0] < next[1] && l.bbox[2] > next[0] && isTorn(l, on))) return sides;
  return withRows(widened(next, under, on, sides), on, mayTear);
}

/** Shapes that touch, side by side at one height, as one: a table's row drawn cell by cell. */
function joined(boxes) {
  const out = [];
  for (const level of Map.groupBy(boxes, (box) => Math.round(box[1])).values()) {
    let last = null;
    for (const box of level.sort((a, b) => a[0] - b[0])) {
      if (last && box[0] <= last[2] + NEAR) out[out.length - 1] = last = around([last, box]);
      else out.push(last = box);
    }
  }
  return out;
}

/** The sides of the block under the paragraph: everything between them goes down with it. */
function sidesUnder(on) {
  const { under, found, column: [left, , right], bounds: [px0, , px1] } = on;
  const [before, after] = [under.map((l) => l.bbox[2]).filter((x) => x <= left), under.map((l) => l.bbox[0]).filter((x) => x >= right)];
  const sides = widened([before.length ? (Math.max(...before) + left) / 2 : px0, after.length ? (Math.min(...after) + right) / 2 : px1], under, on);
  if (!found) return sides;
  // a box or bar around the paragraph grows with it, if the block holds it whole across: it may be wider than its text
  const isFree = (from, to) => !under.some(({ bbox: [a, b, c] }) => a < to && c > from && b < found.rect[3]);
  const [x0, x1] = [Math.max(px0, found.rect[0] - 1), Math.min(px1, found.rect[2] + 1)];
  return widened([x0 < sides[0] && isFree(x0, sides[0]) ? x0 : sides[0], x1 > sides[1] && isFree(sides[1], x1) ? x1 : sides[1]], under, on);
}

const HEADING = 3.5;    // a heading has at most this many times the height of its last line...
const MUCH_NEARER = 1.5; // ...and is so many times further from what's above it than from what it's over

/** Where what starts at `at` begins with its heading, the few lines over it that are nearer to it than to what they're under. `boxes`: of what's above it, too; the paragraph's `own` one isn't part of a heading. */
function headOf(at, own, boxes) {
  const above = [own, ...boxes].filter((box) => box[1] < at - CLEAR).sort((a, b) => b[3] - a[3]);
  if (!above.length) return at;
  const [, start, , end] = above[0];
  let top = start;
  for (const box of above) {
    const [, y0, , y1] = box;
    if (top - y1 > Math.max(end - start, (at - end) * MUCH_NEARER)) return top;
    if (box === own) return at;
    top = Math.min(top, y0);
    if (end - top > (end - start) * HEADING) break;
  }
  return at;
}

/**
 * Where text, a picture or a box beside the paragraph goes on below it: {sides: of the paragraph's own column, at: a gap right across both
 * columns, above the first thing that's under both (none without such a thing; then isFigure: whether what's beside a table is only a picture, with its labels), all: the sides of what's under both,
 * own, beside: how low each reaches above that}. Null when nothing goes on beside it, or where the two can't be told apart.
 */
function columnsUnder(sides, on) {
  const { lines, images, drawings, under, solid, para, column, floor, bounds, table } = on;
  const isRow = table !== undefined;
  const [, rowTop, , top] = para.at(-1).bbox;
  const from = isRow ? rowTop : top; // (what's beside a table's row may cross the line under it, and be in the way when the row goes)
  const isBeside = (box) => box[0] < sides[1] && box[2] > sides[0] && (box[2] <= column[0] || box[0] >= column[2]);
  const isUpright = ([a, b, c, d]) => c - a <= BAR && d - b >= BAR; // (a bar beside text gets longer)
  const isFlat = ([, b, , d]) => d - b <= BAR;
  // the paragraph's own bar isn't a card beside it, and neither is artwork that's partly behind its box
  const isOwnOrBehind = (box) => on.found?.boxes.some((own) => own === box || ([0, 1].every((i) => Math.min(own[i + 2], box[i + 2]) - Math.max(own[i], box[i]) > STICKS_OUT)
    && [0, 1].some((i) => box[i] < own[i] - STICKS_OUT || box[i + 2] > own[i + 2] + STICKS_OUT)));
  const boxes = [...images, ...drawings.filter((box) => !isUpright(box) && !isFlat(box))]
    .filter((box) => box[1] < top && box[3] > from && !isPagesOwn(box, floor, bounds) && isBeside(box) && !isOwnOrBehind(box));
  // (a label beside the paragraph's box, right where that gets longer)
  const labels = on.found ? lines.filter((l) => l.bbox[1] < top && l.bbox[3] > (top + on.found.innerBottom) / 2 && !isBetween(l.bbox, [on.found.rect[0], on.found.rect[2]]))
    : isRow ? lines.filter((l) => isVisible(l) && l.bbox[1] < top && l.bbox[3] > from) : [];
  const texts = [...under.filter((l) => isTorn(l, on)), ...labels].map((l) => l.bbox).filter(isBeside);
  const goingOn = [...texts, ...boxes];
  if (!goingOn.length) return null;
  const left = Math.max(...goingOn.filter((box) => box[2] <= column[0]).map((box) => box[2])); // (-Infinity: nothing there)
  const right = Math.min(...goingOn.filter((box) => box[0] >= column[2]).map((box) => box[0]));
  // halfway between the two, or right beside the column where an arrow joins them, which stays
  const joins = (x0, x1) => drawings.some(([a, , c]) => near(a, x0, NEAR) && near(c, x1, NEAR));
  const sidesFor = ([own0, , own1]) => [left === -Infinity ? sides[0] : joins(left, own0) ? own0 - CLEAR : (left + own0) / 2,
    right === Infinity ? sides[1] : joins(own1, right) ? own1 + CLEAR : (own1 + right) / 2];
  // from top to bottom: the column gets as wide as what's in it, down to the first thing that's under what's beside it too
  let own = column;
  const fits = ([a, , c]) => a >= left - EDGE_SLACK && c <= right + EDGE_SLACK;
  const isNearer = (box) => fits(box) && own[0] - box[2] <= box[0] - left && box[0] - own[2] <= right - box[2]; // (what's between belongs to the nearest)
  const box = decorationsAround(drawings.filter(isNearer), para, bounds, lines)?.rect;
  if (box) own = around([own, box]);
  const foot = own[3];
  const isAtSide = ([a, b, c]) => box && b < foot && ((a < box[0] - STICKS_OUT && c > box[0] - NEAR) || (a < box[2] + NEAR && c > box[2] + STICKS_OUT)); // the head of an arrow to the box
  const isOwn = (one) => isNearer(one) && !isAtSide(one);
  const isAcross = (box) => box[0] < own[2] - STICKS_OUT && box[2] > own[0] + STICKS_OUT && !fits(box);
  const isUnderBoth = (box) => isAcross(box) && (box[1] + box[3]) / 2 > foot; // (an arrow to its box is beside it)
  const { tables, rows } = rowsIn(sidesFor(own), on);
  const next = [...under.map((l) => l.bbox), ...joined(solid), ...tables, ...(rows.length > 1 ? rows : [])].sort((a, b) => a[1] - b[1]); // (one row may just be a caption under each)
  // boxes like the one beside the paragraph are those of a form's next rows, or of the next cards: they go with what's beside them
  const fields = joined(boxes);
  const isNextBox = ([a, b, , d]) => fields.some(([x0, y0, , y1]) => near(a, x0, NEAR) && near(d - b, y1 - y0, (y1 - y0) / 2));
  const both = next.find((one) => { if (isOwn(one)) own = around([own, one]); return isUnderBoth(one) || (isBeside(one) && isNextBox(one)); });
  const narrow = sidesFor(own);
  if (!both) return { sides: narrow, isFigure: isRow && texts.every((text) => boxes.some((box) => isWithin(text, box))) };
  const all = widened([Math.min(sides[0], both[0] - 1), Math.max(sides[1], both[2] + 1)], under, on, sides); // (a next box may be outside)
  // (tightly set lines overlap a little)
  const shapes = drawings.filter((box) => !isUpright(box) && !isPagesOwn(box, floor, bounds));
  const frames = shapes.filter((box) => box[1] < top && box[3] > top && isAcross(box)); // around both: they close under them
  const columns = [...lines.filter((l) => !para.includes(l) && isVisible(l)).map((l) => ({ box: l.bbox, slack: l.size * TIGHT })),
    ...[...images.filter((box) => !isPagesOwn(box, floor, bounds)), ...shapes.filter((box) => !frames.includes(box))].map((box) => ({ box, slack: CLEAR }))]
    .filter(({ box }) => isBetween(box, all));
  const clearOf = (y) => { const [first] = columns.filter(({ box, slack }) => box[1] < y - CLEAR && box[3] > y + slack); return first ? clearOf(first.box[1]) : y; };
  const whole = isRow ? around([column, table]) : column;
  const at = clearOf(headOf(clearOf(Math.min(both[1], ...frames.map((box) => box[3]))), whole, columns.map(({ box }) => box).filter((box) => !isFlat(box) && !isWithin(box, whole))));
  if (at <= top) return null;
  const lowest = (isInside) => columns.filter(({ box }) => box[1] < at - CLEAR && isBetween(box, narrow) === isInside).map(({ box }) => box[3]);
  const ends = { own: Math.max(top, ...lowest(true)), beside: Math.max(from, ...lowest(false)) };
  return { sides: narrow, all, at: Math.min(at, (Math.max(ends.own, ends.beside) + at) / 2), ...ends };
}

/** What's drawn under the paragraph between these sides, but not the artwork at the page's edges. */
function drawnUnder(sides, { solid, images, bounds: [px0, , px1, py1] }) {
  const isArtwork = ([a, , c, d]) => a < px0 + NEAR || c > px1 - NEAR || d > py1 - NEAR;
  return solid.filter((box) => isBetween(box, sides) && !images.includes(box) && !isArtwork(box));
}

/** The block between these sides, see blockBelow. `isOwn`: it's the paragraph's own column, which has something under it that moves too. */
function blockBetween(sides, on, { cutAt, table, isOwn = false } = {}) {
  const { lines, images, drawings, para, column, under, floor, bounds } = on;
  // (one around the text beside it too isn't its own)
  const found = isOwn && on.found ? decorationsAround(drawings.filter(([a, , c]) => a >= sides[0] - 1 && c <= sides[1] + 1), para, bounds, lines) : on.found;
  const [, py0, , py1] = bounds;
  const top = para.at(-1).bbox[3];
  let [x0, x1] = sides;
  const isIn = (box) => box[1] < floor && box[0] < x1 && box[2] > x0;
  const deco = found && found.rect[0] >= x0 - 1 && found.rect[2] <= x1 + 1 && found.rect[3] <= floor ? found : null;
  // (the box around the paragraph starts above it; everything else counts only if it starts below)
  const contentNow = () => {
    const found = [...under.map((l) => l.bbox), ...(table ? [table] : []), ...(deco ? [deco.rect] : []),
      ...images.filter((box) => box[1] >= top && !isPagesOwn(box, floor, bounds) && isBetween(box, [x0, x1]))].filter(isIn);
    return found.length ? found : drawnUnder([x0, x1], on).filter(isIn); // (a line to sign on moves by itself too)
  };
  let content = contentNow();
  if (!content.length && !isOwn) return null;
  // cut mid-gap, not along the text's edge: decorations reaching just past the paragraph (an accent
  // bar, an underline) stay whole above the cut instead of a sliver of them moving down; a box
  // around it is cut inside, so its bottom moves with what's below
  // ...but above any line beside the paragraph that reaches across it, so that line moves whole
  // (repeat: raising the cut can make it cross another line)
  const nextTop = Math.min(floor, ...content.map((b) => (b === deco?.rect ? Infinity : b[1])));
  let cut = cutAt ?? Math.min((top + nextTop) / 2, deco ? (top + deco.innerBottom) / 2 : Infinity);
  let clear = 0; // how much of the block's top is empty for sure
  for (let raised = cutAt === undefined; raised;) {
    raised = false;
    for (const l of lines) {
      const [a, b, c, d] = l.bbox;
      if (!para.includes(l) && b < cut && d > cut && a < x1 && c > x0) {
        cut = b - CLEAR;
        clear = CLEAR;
        raised = true;
      }
    }
    // (lines beside the paragraph that move now too)
    if (raised && !isOwn) [x0, x1] = widened([x0, x1], lines.filter((l) => !para.includes(l) && l.bbox[1] >= cut && l.bbox[1] < floor), on);
    if (raised) content = contentNow();
  }
  // a slice of the box can only be stretched when it's plain: everything crossing it runs straight through (a
  // box's sides, a bar, a fill), not a divider or an arrowhead that starts or ends there
  const [sx0, , sx1] = deco?.rect ?? [];
  const isPlain = Boolean(deco) && drawings.every(([a, b, c, d]) => !(a < sx1 && c > sx0 && b < cut && d > cut - STRETCH)
    || (b < cut - STRETCH - SLICE_MARGIN && d > cut + SLICE_MARGIN));
  // how high the block may rise when the paragraph shrinks: not into anything above the cut
  // that isn't the paragraph (a figure or a column beside it)
  const above = [...lines.filter((l) => !para.includes(l)).map((l) => l.bbox), ...images]
    .filter(([a, b, c]) => b < cut && a < x1 && c > x0);
  const last = [para.at(-1), ...under.filter((l) => isIn(l.bbox))].reduce((a, b) => (b.bbox[3] > a.bbox[3] ? b : a));
  const lowest = lowestOf([...content, ...drawnUnder([x0, x1], on)], last);
  const { size } = para.at(-1);
  const limit = floor === py1 ? lowestText(lowest, contentTop(lines, images, bounds), bounds) : floor - size; // keep a line's space above the footer
  return {
    rect: [x0, cut, x1, floor],
    para: [column[0], Math.min(...para.map((l) => l.bbox[1])), column[2], top],
    reach: limit + size, // the bottom of a table is at most this far below its last line
    bottom: lowest, limit,
    ceiling: Math.max(py0, ...above.map((b) => b[3])) - Math.min(TIGHT * size, Math.max(0, top - nextTop)) - clear, // (tightly set lines may overlap as they did)
    deco: deco?.rect ?? null, isPlain, // the box around the paragraph (page space)
    items: blockItems(under.filter((l) => l.bbox[1] >= cut && isIn(l.bbox)), [...content, ...drawings.filter((box) => box[3] <= floor && isIn(box))].filter(([, b]) => b >= cut)),
  };
}

/**
 * The block that has to move down when the paragraph grows: from the paragraph's bottom to the
 * running footer (or the page's bottom), as wide as the gap to any column beside it. Null when
 * nothing is below. `bottom` is the lowest thing in it; `limit` is how low it may go.
 * With `rect`, `para` and `reach` it's an Area for shiftPage. `groupOf` gives the paragraph a line is in. `cutAt`: where it starts, if
 * that's known; `table`: the box of what a table has there. `apart`: see growBeside.
 */
export function blockBelow(lines, images, drawings, para, bounds, footer, groupOf, { withBox = true, cutAt, table } = {}) {
  const { bbox: [, , , top], baseline, size } = para.at(-1);
  const floor = footer !== null && footer > top ? footer : bounds[3];
  // (tightly set lines overlap a little, so a line is below when most of it is; empty ones, as Word writes them, take no room)
  const under = lines.filter((l) => !para.includes(l) && (l.bbox[1] + l.bbox[3]) / 2 >= top && l.bbox[1] < floor && isVisible(l));
  const solid = [...images, ...drawings].filter((box) => box[1] >= top - CLEAR && !isPagesOwn(box, floor, bounds));
  const on = { lines, images, drawings, para, table, column: around(para.map((l) => l.bbox)), under, solid, groupOf, floor, bounds, found: withBox ? decorationsAround(drawings, para, bounds, lines) : null };
  const sides = sidesUnder(on);
  let block = blockBetween(withRows(sides, on, false), on, { cutAt, table });
  // a cut in the box that takes along what's beside the paragraph (a title after its number) isn't one below it
  if (block?.deco && block.rect[1] < baseline - size / 2) block = blockBelow(lines, images, drawings, para, bounds, footer, groupOf, { withBox: false });
  const columns = block && columnsUnder(withRows(sides, on, true), on);
  if (!columns) return block;
  if (!columns.at) {
    const own = blockBetween(columns.sides, on, { cutAt, table, isOwn: true });
    return own.items.length || own.deco ? { ...own, isBesideFigure: columns.isFigure } : null;
  }
  return { ...block, apart: { ...columns, block: blockBetween(columns.sides, { ...on, floor: columns.at }, { cutAt, table, isOwn: true }), lower: blockBetween(columns.all, on, { cutAt: columns.at }) } };
}

/** How far what's under both a paragraph's column and the text beside it moves when the paragraph gets `by` longer: as far as the longer of the two gets longer. */
export const downUnder = ({ own, beside }, by) => Math.max(own + by, beside) - Math.max(own, beside);

/**
 * How the page changes when a paragraph gets `by` points longer (or shorter) and text beside it goes on below it, and stays: what's under it in its
 * own column moves with it, and what's under both as downUnder says; on a full page that stays, if the column still ends above it. {by, areas: for
 * shiftPage}, or null where nothing goes on beside it, or it doesn't fit this way.
 */
export function growBeside(below, by) {
  if (!below?.apart) return null;
  const { block, lower, own, at } = below.apart;
  const wanted = downUnder(below.apart, by);
  const fits = lower.bottom + wanted <= below.limit;
  if ((!fits && own + by >= at) || (by < 0 && block.rect[1] + by < block.ceiling)) return null;
  const down = fits ? wanted : 0;
  return { by, areas: [{ ...block, by }, { ...lower, para: undefined, by: down }] };
}

/** Whether there's room on the page for the row above `below` to get `by` taller. */
export const hasRoom = (below, by) => below.bottom + by <= below.limit || growBeside(below, by) !== null;

/** What moves when the row above `below` gets `by` taller (or lower), as areas for shiftPage; the first is what's right under it, from `cut` on. */
export function underRow(below, by, cut = below.rect[1]) {
  const [first, ...rest] = growBeside(below, by)?.areas ?? [{ ...below, by }];
  return [{ ...first, rect: first.rect.with(1, cut) }, ...rest];
}

/** The block below for a paragraph in a table: what's under its row, from the line there on. It comes up as far as the row gets lower. */
export function blockUnderRow(lines, images, drawings, para, bounds, footer, groupOf) {
  const { cell, size, baseline } = para[0];
  const [{ bbox: [x0, , x1, end], cells }, [, top, , bottom]] = [cell.table, cell.rect];
  // the text of a cell that goes on below stays in it
  const inRow = new Set(cells.filter(({ rect }) => rect[1] < bottom - 1 && rect[3] > bottom - 1));
  // a table beside this one has rows of its own: it's one thing, like a picture
  const beside = new Set(lines.flatMap((l) => l.cell?.table ?? []).filter(({ bbox: [a, b, c, d] }) => b < bottom && d > top && (a > x1 - 1 || c < x0 + 1)));
  const boxes = [...beside].map((t) => t.bbox);
  const below = blockBelow(lines.filter((l) => !inRow.has(l.cell) && !beside.has(l.cell?.table)), [...images, ...boxes], drawings.filter((box) => !boxes.some((t) => isWithin(box, t))),
    [{ bbox: [x0, top, x1, bottom], size, baseline }], bounds, footer, groupOf, { withBox: false, cutAt: cutUnder(cell), table: [x0, bottom, x1, end + 1] });
  const ofRow = (block) => ({ ...block, para: undefined, ceiling: -Infinity });
  return below && ofRow({ ...below, apart: below.apart && { ...below.apart, block: ofRow(below.apart.block) } });
}

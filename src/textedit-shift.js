// Moving what's on a page by rewriting its drawing instructions: what's below a cut goes down (or up), and the lines,
// boxes and fills that reach across it get longer (or shorter). Nothing is copied, so a page stays as small as it was
// however often it's edited. What can't be moved this way (things that go different ways under one soft mask) makes it give up,
// and the page is read back and compared with what was meant before it's used.
import * as mupdf from "mupdf";
import { bytesOf, freeing, inBuffer, listen } from "./mupdf-memory.js";
import { decodeName, latin1, operators, toBytes } from "./pdf-pictures.js";
import { apply, boxAround, coversPage, openPdf, readPage, saved } from "./textedit-lines.js";
import { isAtEdge, isInCell, isPlacedIn, piecesOf } from "./textedit-table.js";

const { Matrix, Rect } = mupdf;
const SLACK = 0.5;       // pt; rounding between a drawing and the area it's in
const SAME = 0.1;        // pt; places this close are the same
const HAIR = 0.05;       // pt; what ends less far than this past a cut ends right at it (a cut that's to take an edge along is 0.1 above it)
const NEAR = 2;          // pt; a drawing this close to the page's bottom reaches it
const UPRIGHT = 0.02;    // a side that's off upright by at most this share of its height can be stretched like one that's upright
const PADDING = 5;       // pt; the shade behind a word reaches at most this far past it
const BAR = 6;           // pt; something upright and narrower is a line or a bar beside text
const MAX_FORMS = 300;   // forms rewritten for one move: files edited by older versions can nest thousands
const MAX_DEPTH = 40;    // of forms drawn inside forms
const LEAST = 0.01;      // of its height: what a soft mask is squeezed to at most
const CLIPPING = 4;      // text render modes from this one on clip what's drawn after the letters
const IDENTITY = [1, 0, 0, 1, 0, 0];

const giveUp = (why) => { throw new Error(`can't be moved in place: ${why}`); };

const boxOf = (points) => [0, 1].map((i) => Math.min(...points.map((p) => p[i]))).concat([0, 1].map((i) => Math.max(...points.map((p) => p[i]))));
const around = (boxes) => boxOf(boxes.flatMap(([x0, y0, x1, y1]) => [[x0, y0], [x1, y1]]));
const overlap = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const isEmpty = ([x0, y0, x1, y1], slack = 0) => x1 < x0 - slack || y1 < y0 - slack;
const contains = (a, b) => a[0] <= b[0] + SLACK && a[1] <= b[1] + SLACK && a[2] >= b[2] - SLACK && a[3] >= b[3] - SLACK;
const grown = ([x0, y0, x1, y1], by) => [x0 - by, y0 - by, x1 + by, y1 + by];
const lower = ([x0, y0, x1, y1], by) => [x0, y0 + by, x1, y1 + by];
/** Whether a clip lets nothing of a box show, or no more than its edge. */
const isHidden = (box, clip) => {
  const seen = overlap(box, clip);
  return isEmpty(seen) || [0, 1].some((i) => seen[i + 2] - seen[i] < SAME && box[i + 2] - box[i] > SLACK);
};

const sum = (values) => values.reduce((a, b) => a + b, 0);

// ---------- where things go ----------

/** Where on the page `line`'s letters start: [{y, x0, x1}], one for each height they're at (raised letters have their own). */
function spotsOf({ horizontal, chars }) {
  if (!horizontal) return chars.map(({ origin: [x, y] }) => ({ y, x0: x, x1: x }));
  const spots = new Map();
  for (const { origin: [x, y] } of chars) {
    const spot = spots.get(y.toFixed(1)) ?? { y, x0: x, x1: x };
    spots.set(y.toFixed(1), { y, x0: Math.min(spot.x0, x), x1: Math.max(spot.x1, x) });
  }
  return [...spots.values()];
}

/**
 * An area: what's in `rect` ([x0, y0, x1, y1] in page space) goes `by` points down the page (up when negative), and what
 * reaches into it from above gets longer or shorter. `para` is the box of the text that grew or shrank just above it: what's
 * drawn below that goes too, and what's behind only some of its words stays, or goes with the lines that went. What reaches
 * lower than `reach` is the page's own (a background, a frame around everything), so it stays. A line that's drawn right above `rect` starts at
 * `from`: it stays, but what starts in it and reaches into the area is in that.
 * With a `cell` (an index in a table's cells) it only counts for what's in that cell, and that isn't moved by others.
 * What's in several areas goes as far as all of them take it.
 * @typedef {{rect: number[], by: number, para?: number[], reach?: number, from?: number, cell?: number}} Area
 */

const across = ([x0, , x1], { rect }) => (x0 + x1) / 2 > rect[0] && (x0 + x1) / 2 < rect[2];
const down = ([, y0, , y1], { rect }) => (y0 + y1) / 2 > rect[1] && (y0 + y1) / 2 < rect[3];
/** The areas that count for what's in cell number `cell` (-1: in none). */
const areasFor = (areas, cell) => { const own = areas.filter((a) => a.cell === cell); return own.length ? own : areas.filter((a) => a.cell === undefined); };
const cellHolding = (box, cells) => cells.findIndex((cell) => contains(cell, box));

/** How far down the page `areas` (with a table's `cells`) take something that goes whole, like a note or a form field. */
export const downOf = (box, areas, cells = []) => sum(areasFor(areas, cellHolding(box, cells)).filter((a) => across(box, a) && down(box, a)).map((a) => a.by));
/** A box for the letter that starts at a place {x, y: its baseline}: a point in it. */
export const boxAt = ({ x, y }) => [x, y - 1, x, y - 1];
/** What shiftPage does to page `pageIndex`, as a step for readAgain. */
export const stepOf = (pageIndex, { areas, cells = [] }) => (at) => (at.pageIndex === pageIndex ? { ...at, y: at.y + downOf(boxAt(at), areas, cells) } : at);

/** The cell that a shape is in. */
const cellAround = (box, cells) => cells.findIndex((cell) => isInCell(cell, box));

/** `lines` with each cell's text by itself, as {…line, cell: its number, -1 for text in none}. */
function inCells(lines, cells) {
  if (!cells.length) return lines.map((l) => ({ ...l, cell: -1 }));
  const table = { cells: cells.map((rect, cell) => ({ rect, cell })) };
  return lines.flatMap((l) => (l.horizontal && l.text.trim()
    ? piecesOf(table, l).map(({ cell, chars }) => ({ ...l, chars, bbox: boxAround(chars), cell: cell?.cell ?? -1 }))
    : [{ ...l, cell: cellHolding(l.bbox, cells) }]));
}

/**
 * How the `areas` move what's on a page with these `lines` of text. Pictures and lines of text go whole.
 * @param {Area[]} areas
 */
function movesOf(areas, pageLines, [pageLeft, , pageRight, pageBottom], cells) {
  const goesPast = ([, , , y1], { rect }, slack = SLACK) => y1 > rect[3] + slack || y1 > pageBottom - NEAR;
  const lines = inCells(pageLines, cells);
  const shown = lines.filter((l) => l.text.trim());
  const [left, right] = [Math.min(...shown.map((l) => l.bbox[0])), Math.max(...shown.map((l) => l.bbox[2]))];
  const isPagesOwn = (box, area, slack = SLACK) => goesPast(box, area, slack)
    || (box[3] > (area.reach ?? Infinity) + slack && (box[1] < area.rect[1] || (box[0] <= left && box[2] >= right)));
  /** The room an area is about: what's in it, and what's behind the text just above it. */
  const roomOf = ({ rect, para }) => [rect[0], Math.min(rect[1], para?.[3] ?? Infinity), rect[2], rect[3]];
  const holds = (box, isWanted) => shown.some(({ bbox: [x0, y0, x1, y1] }) => contains(box, [x0, (y0 + y1) / 2, x1, (y0 + y1) / 2]) && isWanted([x0, y0, x1, y1]));
  /** Whether it's (the side of) a table or a box that goes on past the page's end: it starts in the area, around text that moves. */
  const goesOn = (box, area) => goesPast(box, area) && box[1] > area.rect[1] - SAME
    && (box[2] - box[0] < BAR || holds(box, (line) => across(line, area) && down(line, area)));
  /** Whether it's around text beside the area too. */
  const isShared = (box, area) => holds(box, (line) => !across(line, area) && (line[1] + line[3]) / 2 > area.rect[1]);
  const reaches = (box, { rect }) => box[0] < rect[2] - BAR && box[2] > rect[0] + BAR; // (the edge of the next card doesn't count)
  /** Whether one of the page's sides cuts it off. */
  const isCutOff = ([x0, , x1]) => (x0 < pageLeft - BAR) !== (x1 > pageRight + BAR);

  const spots = new Map(); // height -> the spots there, and how far each goes
  for (const line of lines) {
    // (a word running up the page, or across it like a watermark, isn't split: it stays if any of it is above the cut)
    const by = sum(areasFor(areas, line.cell).filter((area) => (line.horizontal ? across(line.bbox, area) && down(line.bbox, area) : contains(area.rect, line.bbox))).map((a) => a.by));
    for (const spot of spotsOf(line)) {
      const at = Math.round(spot.y);
      spots.set(at, [...(spots.get(at) ?? []), { ...spot, by }]);
    }
  }
  return {
    touches: (box) => areas.some((area) => !isEmpty(overlap(roomOf(area), box))),
    /** For a form: how far down all that it draws goes, undefined when that isn't the same for all of it. */
    form(box) {
      const cell = cellHolding(box, cells);
      const own = areasFor(areas, cell);
      if (areas.some((a) => !own.includes(a) && a.cell !== undefined && !isEmpty(overlap(cells[a.cell], box)))) return undefined;
      const each = own.map((area) => (contains(area.rect, box) && !goesPast(box, area) ? area.by : isEmpty(overlap(roomOf(area), box)) ? 0 : undefined));
      return each.includes(undefined) ? undefined : sum(each);
    },
    /** For a picture: one that starts above the cut is beside the text or behind it, and stays. */
    picture: (box) => sum(areasFor(areas, cellHolding(box, cells)).filter((area) => across(box, area) && down(box, area)
      && box[1] > area.rect[1] - NEAR && !goesPast(box, area)).map((a) => a.by)),
    /** For text drawn from (x, y) on: that of the line it's in. */
    text([x, y]) {
      const near = [-1, 0, 1].flatMap((d) => spots.get(Math.round(y) + d) ?? []).filter((s) => Math.abs(s.y - y) < SLACK);
      const away = (s) => Math.max(s.x0 - x, 0, x - s.x1);
      return near.length ? near.reduce((a, b) => (away(b) < away(a) ? b : a)).by : downOf(boxAt({ x, y }), areas, cells);
    },
    /** For a shape drawn inside `clip`, or one that's a clip itself: how far down its points at each height go; null when it goes altogether. */
    shape(segments, closes, clip, isClip) {
      const isClosed = closes && (segments.length > 3 || new Set(segments.flat().map(String)).size > 2); // (browsers fill a single line as well as draw it)
      const all = boxOf(segments.flat());
      const isUnseen = isHidden(all, clip);
      const box = isUnseen ? all : [Math.max(all[0], clip[0]), all[1], Math.min(all[2], clip[2]), all[3]]; // as wide as it shows
      const moveIn = (cell) => {
        const each = areasFor(areas, cell).filter((area) => across(box, area) || ((isClip || isUnseen) && reaches(box, area))).map((area) => {
          if (!area.by) return () => 0;
          if (isUnseen) return () => (box[1] > area.rect[1] - SAME ? area.by : 0); // it stays under the edge that hides it
          const slack = isClip ? NEAR : SLACK; // (a shape's own clip may be a bit larger than it)
          if (isPagesOwn(box, area, slack) && !goesOn(box, area)) return () => 0;
          return shapeMove(area, box, segments, isClosed, { shared: !across(box, area) || isShared(box, area), isArtwork: isCutOff(all), slack });
        });
        return !isClip && each.includes(null) ? null : (y) => each.reduce((sum, move) => sum + (move?.(y) ?? 0), 0);
      };
      const cell = cellAround(box, cells);
      const move = moveIn(cell);
      if (!move || cell === -1 || !box.some((y, i) => i % 2 && isAtEdge(cells[cell], y))) return move;
      const atEdge = moveIn(-1); // what's on the cell's edge goes with that, and the rest of it with what's in the cell
      return (y) => (isAtEdge(cells[cell], y) ? atEdge : move)(y);
    },
  };
}

/**
 * What a cut leaves of a page, for rewrite: `moves` are those of an area that goes away, and null stands for what isn't there any more.
 * With `isTaken` it's the other way round: only what goes is there, and what reaches into the area from above, to be cut off at its edge.
 */
function cutMoves(moves, isTaken) {
  const place = (goes) => (goes === isTaken ? 0 : null);
  return {
    touches: () => true,
    form(box) { const by = moves.form(box); return by === undefined ? undefined : place(by !== 0); },
    picture: (box) => place(moves.picture(box) !== 0),
    text: (at) => place(moves.text(at) !== 0),
    shape(segments, isClosed, clip, isClip) {
      const [move, heights] = [moves.shape(segments, isClosed, clip, isClip), segments.flat().map(([, y]) => y)];
      return isClip || (isTaken ? heights.some(move) : !move(Math.min(...heights))) ? () => 0 : null;
    },
  };
}

/** What's left of a page without a `row` of a table (from rowToDelete), for rewrite: what's in it goes, its lines but one too, and what's below comes up as `areas` say. */
function closingMoves({ cells, box: row, line, cuts }, areas, lines, bounds) {
  const [moves, movesFromTop] = cuts.map((cut) => movesOf(areas.map((area, i) => (i ? area : { ...area, rect: area.rect.with(1, cut) })), lines, bounds, []));
  const inRow = movesOf(cells.map((rect, cell) => ({ rect, cell, by: 1 })), lines, bounds, cells);
  const isGone = (box) => contains(row, box) && !(line && contains(line, box));
  return {
    touches: (box) => moves.touches(box) || !isEmpty(overlap(row, box)),
    form: (box) => (isGone(box) ? null : isEmpty(overlap(row, box)) ? moves.form(box) : undefined),
    picture: (box) => (isGone(box) || isPlacedIn(row, box) ? null : moves.picture(box)),
    text: (at) => (inRow.text(at) ? null : moves.text(at)),
    shape(segments, isClosed, clip, isClip) {
      const box = overlap(boxOf(segments.flat()), clip); // as it shows
      if (!isClip && isGone(box)) return null;
      // (the sides of a table whose first row goes, or a frame around it: their top stays)
      const startsHere = box[1] > row[1] - NEAR && box[1] < cuts[0] && box[3] > row[3] + SLACK;
      return (startsHere ? movesFromTop : moves).shape(segments, isClosed, clip, isClip);
    },
  };
}

/**
 * How far down an area takes the points of a shape at each height; null when it was behind a line of text that's gone.
 * One that's `shared` with text beside the area makes room for what moves in it, and goes on holding the rest.
 */
function shapeMove({ rect: [x0, cut, x1, floor], from = cut, by, para }, box, segments, isClosed, { shared, isArtwork, slack }) {
  const [, top, , bottom] = box;
  // (a line beside the paragraph that comes from further away, like an arrow to its box, stays)
  const isUnder = para && top > para[3] - SAME && (top > cut - SAME || (box[0] > x0 - BAR && box[2] < x1 + BAR));
  if (para && !isUnder && contains(grown(para, PADDING), box) && !contains(box, para)) return (top + bottom) / 2 > para[3] + by ? null : () => 0;
  const goesWhole = isUnder || top > cut - SAME || (top > from - SAME && bottom > cut);
  if (goesWhole && !shared && bottom <= floor + slack) return () => by;
  const under = cut + HAIR;
  if (bottom < under) return () => 0;
  const end = cut + Math.min(0, by); // when things move up, what's between this and the cut is squeezed onto it
  if (!goesWhole && !shared && !isArtwork && top > end) return () => ((top + bottom) / 2 > cut ? by : 0);
  // (a circle may have a bit of straight side, which gets longer only when it's around the paragraph: a button)
  const parts = stiffParts(segments, isClosed, [top, bottom], para && contains(box, para) ? SAME : Math.max(SAME, (bottom - top) * UPRIGHT));
  // what can't get longer (a circle) stays when it starts above the paragraph, holds what stays too, or is cut off by the page's side
  if ((shared || (isArtwork && !goesWhole) || (para && top < para[1])) && parts.some((p) => p.from <= top && p.to >= bottom)) return () => 0;
  const isPulled = (y) => (goesWhole ? y < top + SAME : false); // of a shared one, when things move up
  const goes = shared ? (y) => ((by > 0 ? y > Math.max(under, top + SAME) : isPulled(y)) ? by : 0)
    : goesWhole ? (y) => (y > floor ? 0 : by) : (y) => (y > under ? by : 0);
  return (y) => {
    const part = parts.find((p) => y >= p.from && y <= p.to);
    return part || goesWhole || shared ? goes(part?.judgedAt ?? y) : goes(y) || Math.min(0, end - y);
  };
}

/**
 * The heights at which a shape can't be stretched, each {from, to, judgedAt}. Only its upright sides can be: a curve, or a
 * slanted side of a closed shape (a corner, a circle, an arrowhead), moves as one with what it's joined to, at most `gap` away.
 */
function stiffParts(segments, isClosed, [top, bottom], gap) {
  const isStiff = (s) => {
    const [across, down] = s.length === 2 ? [0, 1].map((i) => Math.abs(s[0][i] - s[1][i])) : [];
    return s.length === 4 || (isClosed && down > SLACK && across > Math.max(SLACK, down * UPRIGHT));
  };
  const parts = [];
  for (const [, from, , to] of segments.filter(isStiff).map(boxOf).sort((a, b) => a[1] - b[1])) {
    const last = parts.at(-1);
    if (last && from <= last.to + gap) last.to = Math.max(last.to, to);
    else parts.push({ from, to });
  }
  return parts.map(({ from, to }) => {
    const [isTop, isBottom] = [from <= top + SAME, to >= bottom - SAME];
    return { from: from - SAME, to: to + SAME, judgedAt: isTop === isBottom ? (from + to) / 2 : isTop ? from : to };
  });
}

// ---------- rewriting instructions ----------

const nums = (values) => values.map((v) => String(Number(v.toFixed(5)) || 0)).join(" ");
/** `by` points down the page as a step in the space of `ctm`, which maps to page space. */
const stepIn = (ctm, by) => { const [, , c, d] = Matrix.invert(ctm); return [by * c, by * d]; };
/** What takes a box on the page from `was` to `is`, lower and longer (or higher and shorter), as a matrix. */
const mapOf = (was, is) => {
  const k = was[3] - was[1] > SLACK ? Math.max(LEAST, (is[3] - is[1]) / (was[3] - was[1])) : 1;
  return [1, 0, 0, k, 0, is[1] - k * was[1]];
};
/** The same in the space of `ctm`. */
const mapIn = (ctm, map) => Matrix.concat(Matrix.concat(ctm, map), Matrix.invert(ctm));
const numbersIn = (array) => Array.from({ length: array.length }, (_, i) => array.get(i).asNumber());
/** A rectangle of the PDF: any two opposite corners may be given. */
const boxIn = (array) => { const [x0, y0, x1, y1] = numbersIn(array); return boxOf([[x0, y0], [x1, y1]]); };
const contentsOf = (stream) => latin1(bytesOf(stream.readStream()));
const lastName = ({ args }) => decodeName(args.at(-1) ?? "/");

/** `text` with each [from, to, instead] of `edits` put in, a space before it: "Td(word)Tj" needs none itself. */
function spliced(text, edits) {
  let at = 0;
  let out = "";
  for (const [from, to, instead] of [...edits].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    out += `${text.slice(at, from)} ${instead}`;
    at = to;
  }
  return out + text.slice(at);
}

/**
 * The instructions `text` with what they draw moved, or null when none of it is. `start` is the state they begin in:
 * {ctm (to page space), clip, mask, fill, stroke, leading, rise, mode}, the soft mask and the patterns that `fill` and `stroke` paint
 * with as {map: where they went, or null, move: puts them there}. `job` is {pdf, moves, isCut, forms: how many were rewritten}; `added`
 * gets the forms and patterns made for them, [kind, name, object].
 */
function rewrite(job, text, resources, start, added, depth) {
  const { moves } = job;
  const edits = []; // [from, to, what's there instead]
  const saved = [];
  let now = start;
  let path = [];       // the instructions of the shape being drawn
  let isClip = false;
  let line = IDENTITY; // where the current line of text starts
  let moved = 0;       // how far down the instructions written so far put that line
  let isAtStart = true;
  let isGone = false;  // that line isn't there any more
  let isInText = false;
  let inline = 0;      // where an inline picture's instructions start

  const newName = () => `QuireMoved${job.pdf.countObjects()}`;
  /** Take the soft mask that something is drawn through and the patterns it's painted with along, from box `was` on the page to `is`. */
  const bring = (was, is, ...things) => {
    for (const thing of things.filter(Boolean)) {
      if (!thing.map) {
        thing.map = mapOf(was, is);
        if (String(thing.map) !== String(IDENTITY)) thing.move(thing.map);
      } else if ([1, 3].some((i) => Math.abs(thing.map[3] * was[i] + thing.map[5] - is[i]) > SLACK)) {
        giveUp("a soft mask or a pattern for things that go different ways");
      }
    }
  };
  /** A soft mask has its place from where `op` sets it. */
  const maskOf = (op, { ctm }, inText) => ({ map: null, move(map) {
    if (inText) giveUp("a soft mask that's set in the middle of text");
    const to = mapIn(ctm, map);
    edits.push([op.start, op.start, `${nums(to)} cm `], [op.end, op.end, `${nums(Matrix.invert(to))} cm`]);
  } });
  /** A pattern has its place on the page, or in the form, wherever it's used. */
  const patternOf = (op) => ({ map: null, move(map) {
    const pattern = resources.get("Pattern", lastName(op));
    const place = pattern.get("Matrix");
    const name = newName();
    added.push(["Pattern", name, copyOf(job.pdf, pattern, { Matrix: Matrix.concat(place.isArray() ? numbersIn(place) : IDENTITY, mapIn(start.ctm, map)) })]);
    edits.push([op.start, op.end, `${op.args.slice(0, -1).join(" ")} /${name} ${op.name}`]);
  } });

  /** Draw what's from `from` to the end of `op`, in `box` on the page, lower, or not at all. */
  const wrap = (from, op, by, box, pattern) => {
    if (by === null) { edits.push([from, op.end, ""]); return; }
    bring(box, lower(box, by), now.mask, pattern);
    if (by) edits.push([from, from, `q 1 0 0 1 ${nums(stepIn(now.ctm, by))} cm `], [op.end, op.end, "Q"]);
  };
  const step = (x, y) => { line = Matrix.concat([1, 0, 0, 1, x, y], line); isAtStart = true; };
  const goTo = (matrix) => { line = matrix; moved = 0; isAtStart = true; };
  const show = (op, startsLine) => {
    const before = line;
    if (startsLine) step(0, -now.leading);
    if (isAtStart) { // pieces that follow go with the first one
      const by = moves.text(apply(Matrix.concat(line, now.ctm), [0, now.rise]));
      isGone = by === null;
      if (!isGone && by !== moved) {
        const [x, y] = stepIn(now.ctm, by);
        edits.push([op.start, op.start, `${nums([...before.slice(0, 4), before[4] + x, before[5] + y])} Tm `]);
        moved = by;
      }
    }
    isAtStart = false;
    if (!isGone) {
      const [x, y] = apply(Matrix.concat(line, now.ctm), [0, now.rise]);
      bring([x, y, x, y], [x, y + moved, x, y + moved], now.mask, ...[[now.fill], [now.stroke], [now.fill, now.stroke], []][now.mode % CLIPPING]);
      return;
    }
    if (now.mode >= CLIPPING) giveUp("letters that clip what follows them");
    edits.push([op.start, op.end, op.name === "'" ? "T*" : op.name === '"' ? `${op.args[0]} Tw ${op.args[1]} Tc T*` : ""]);
  };

  const paint = (op) => {
    const [fills, strokes] = [/^[fFbB]/.test(op.name), /^[sSbB]/.test(op.name)];
    const closes = fills || isClip || /^[sb]/.test(op.name);
    const shapes = shapesOf(path);
    const placed = shapes.map((shape) => [shape, moves.shape(segmentsOf(shape, closes), closes || shape.isClosed, now.clip, isClip)]);
    const changes = placed.flatMap(([shape, move]) => (move ? movedShape(shape, move) : shape.ops.map((part) => [part, ""])));
    for (const [shape, move] of fills || strokes ? placed : []) {
      if (move) bring(boxOf(pointsOf(shape)), boxOf(pointsOf(shape).map(([x, y]) => [x, y + move(y)])), now.mask, fills && now.fill, strokes && now.stroke);
    }
    for (const [part, instead] of changes) edits.push([part.start, part.end, instead]);
    if (placed.length && placed.every(([, move]) => !move)) edits.push([op.start, op.end, "0 0 m n"]); // nothing left to paint
    if (isClip && shapes.length) now = { ...now, clip: overlap(now.clip, boxOf(shapes.flatMap(pointsOf))) };
    path = [];
    isClip = false;
  };

  const drawObject = (op) => {
    const object = resources.get("XObject", lastName(op));
    if (!object.isStream()) return;
    const isForm = object.get("Subtype").asName() === "Form";
    const own = isForm && object.get("Matrix").isArray() ? Matrix.concat(numbersIn(object.get("Matrix")), now.ctm) : now.ctm;
    const shown = overlap(Rect.transform(isForm ? boxIn(object.get("BBox")) : [0, 0, 1, 1], own), now.clip);
    if (isEmpty(shown)) return;
    const by = !moves.touches(shown) ? 0 : isForm ? moves.form(shown) : moves.picture(shown);
    if (by !== undefined) { wrap(op.start, op, by, shown, object.get("ImageMask").asBoolean() && now.fill); return; }
    // a form that's only partly in an area gets a copy of its own, as it may be drawn elsewhere too
    if (depth >= MAX_DEPTH || ++job.forms > MAX_FORMS) giveUp("too many forms");
    const form = rewriteForm(job, object, resources, { ...now, ctm: own, clip: shown }, depth + 1);
    if (!form) return;
    const name = newName();
    added.push(["XObject", name, form]);
    edits.push([op.start, op.end, `/${name} Do`]);
  };

  const moveWhole = (from, op, box) => { const shown = overlap(box, now.clip); wrap(from, op, moves.picture(shown), shown); };
  const colour = (kind) => (op) => { now = { ...now, [kind]: /^scn$/i.test(op.name) && op.args.at(-1)?.startsWith("/") ? patternOf(op) : null }; };
  const each = (names, handler) => Object.fromEntries(names.split(" ").map((name) => [name, handler]));
  const on = {
    q() { saved.push(now); },
    Q() { now = saved.pop() ?? now; },
    cm({ args }) { now = { ...now, ctm: Matrix.concat(args.map(Number), now.ctm) }; },
    gs(op) {
      const mask = resources.get("ExtGState", lastName(op), "SMask");
      if (!mask.isNull()) now = { ...now, mask: mask.isDictionary() ? maskOf(op, now, isInText) : null };
    },
    BT() { goTo(IDENTITY); isInText = true; },
    ET() { isInText = false; },
    Tm({ args }) { goTo(args.map(Number)); },
    Td({ args: [x, y] }) { step(Number(x), Number(y)); },
    TD({ args: [x, y] }) { now = { ...now, leading: -Number(y) }; step(Number(x), Number(y)); },
    "T*"() { step(0, -now.leading); },
    TL({ args: [v] }) { now = { ...now, leading: Number(v) }; },
    Ts({ args: [v] }) { now = { ...now, rise: Number(v) }; },
    Tr({ args: [v] }) { now = { ...now, mode: Number(v) }; },
    ...each("Tj TJ", (op) => show(op, false)),
    ...each("' \"", (op) => show(op, true)),
    ...each("m l c v y h re", (op) => { path.push({ ...op, values: op.args.map(Number), ctm: now.ctm }); }),
    ...each("W W*", () => { isClip = true; }),
    ...each("f F f* S s B B* b b* n", paint),
    ...each("g rg k cs sc scn", colour("fill")),
    ...each("G RG K CS SC SCN", colour("stroke")),
    Do: drawObject,
    BI(op) { inline = op.start; },
    ID(op) { moveWhole(inline, op, Rect.transform([0, 0, 1, 1], now.ctm)); },
    sh(op) { moveWhole(op.start, op, now.clip); }, // (the clip it fills is moved or stretched by itself)
  };
  for (const op of operators(text)) if (Object.hasOwn(on, op.name)) on[op.name](op);
  return edits.length ? spliced(text, edits) : null;
}

/** The separate shapes of a path, {ops, parts: [{op, points, onPage}], isClosed}: each instruction's points in its own space and on the page. */
function shapesOf(path) {
  const shapes = [];
  let last = null; // where the instruction before left off
  for (const op of path) {
    const { name, values: v } = op;
    const pairs = Array.from({ length: v.length >> 1 }, (_, i) => [v[2 * i], v[2 * i + 1]]);
    const points = name === "re" ? [[v[0], v[1]], [v[0] + v[2], v[1]], [v[0] + v[2], v[1] + v[3]], [v[0], v[1] + v[3]]]
      : name === "v" ? [last ?? pairs[0], ...pairs] : name === "y" ? [...pairs, pairs[1]] : pairs;
    if (name === "m" || name === "re" || !shapes.length) shapes.push({ ops: [], parts: [], isClosed: name === "re" });
    const shape = shapes.at(-1);
    shape.ops.push(op);
    if (name === "h") shape.isClosed = true;
    else shape.parts.push({ op, points, onPage: points.map((p) => apply(op.ctm, p)) });
    if (points.length) last = points.at(name === "re" ? 0 : -1);
  }
  return shapes.filter((s) => s.parts.length);
}

const pointsOf = ({ parts }) => parts.flatMap((part) => part.onPage);

/** A shape's sides on the page: two points each, or a curve's four. */
function segmentsOf({ parts, isClosed }, closes) {
  const segments = [];
  const [first] = parts[0].onPage;
  let last = first;
  for (const { op: { name }, onPage } of parts) {
    if (name === "re") segments.push(...onPage.slice(1).map((p, i) => [onPage[i], p]));
    else segments.push([last, ...onPage]);
    last = onPage.at(-1);
  }
  return isClosed || closes ? [...segments, [last, first]] : segments;
}

/** What to write instead of a shape's instructions, [[instruction, text]], when its points go down as `moves` says for their height. */
function movedShape({ parts }, moves) {
  return parts.flatMap(({ op, points, onPage }) => {
    const by = onPage.map(([, y]) => moves(y));
    if (!by.some(Boolean)) return [];
    const at = points.map(([x, y], i) => { const [dx, dy] = stepIn(op.ctm, by[i]); return [x + dx, y + dy]; });
    if (op.name === "re") return [[op, `${nums([...at[0], at[2][0] - at[0][0], at[2][1] - at[0][1]])} re`]];
    const written = op.name === "v" ? at.slice(1) : op.name === "y" ? at.slice(0, 2) : at;
    return [[op, `${nums(written.flat())} ${op.name}`]];
  });
}

/** A copy of a form or a pattern with these `entries`, and other instructions when there's `text`. */
function copyOf(pdf, object, entries, text = object.isStream() ? contentsOf(object) : null) {
  const copy = pdf.newDictionary();
  object.forEach((value, key) => { if (!["Length", "Filter", "DecodeParms"].includes(key)) copy.put(key, value); });
  for (const [key, value] of Object.entries(entries)) copy.put(key, value);
  return text === null ? pdf.addObject(copy) : inBuffer(toBytes(text), (b) => pdf.addStream(b, copy));
}

/**
 * `resources` with what's `added`, and without the pictures, forms and patterns `text` doesn't use any more, or after a cut anything it
 * doesn't; other users of the same list keep theirs.
 */
function resourcesWith({ pdf, isCut }, resources, added, text) {
  if (!added.length && !isCut) return resources;
  const names = [...operators(text)].flatMap(({ args }) => args.filter((arg) => arg.startsWith("/")).map(decodeName));
  const used = new Set([...names, ...IMPLIED]);
  const own = pdf.newDictionary();
  resources.forEach((value, key) => own.put(key, value));
  const objects = resources.get("XObject");
  // a form without resources of its own uses these
  const isLent = objects.isDictionary() && names.some((name) => { const form = objects.get(name); return form.isStream() && form.get("Subtype").asName() === "Form" && !form.get("Resources").isDictionary(); });
  for (const kind of isLent ? [] : isCut ? KINDS : ["XObject", "Pattern"]) {
    const list = resources.get(kind);
    if (!list.isDictionary()) continue;
    const kept = pdf.newDictionary();
    list.forEach((value, key) => { if (used.has(key)) kept.put(key, value); });
    own.put(kind, kept);
  }
  for (const [kind, objectsOfKind] of Map.groupBy(added, ([kind]) => kind)) {
    const all = pdf.newDictionary();
    if (own.get(kind).isDictionary()) own.get(kind).forEach((value, key) => all.put(key, value));
    for (const [, name, object] of objectsOfKind) all.put(name, object);
    own.put(kind, all);
  }
  return own;
}
const KINDS = ["XObject", "Font", "ExtGState", "ColorSpace", "Pattern", "Shading", "Properties"];
const IMPLIED = ["DefaultGray", "DefaultRGB", "DefaultCMYK"]; // used without being named

/** A copy of `form` with what it draws moved, or null when none of it is; `state` is the one it's drawn in, with its own transform. */
function rewriteForm(job, form, outer, state, depth) {
  const added = [];
  const resources = form.get("Resources").isDictionary() ? form.get("Resources") : outer;
  const text = contentsOf(form);
  const changed = rewrite(job, text, resources, state, added, depth);
  const [x0, y0, x1, y1] = boxIn(form.get("BBox"));
  const [edge] = shapesOf([{ name: "re", values: [x0, y0, x1 - x0, y1 - y0], ctm: state.ctm }]); // it's clipped to this
  const [newEdge] = movedShape(edge, job.moves.shape(segmentsOf(edge, true), true, state.clip, true));
  if (changed === null && !newEdge) return null;
  const [x, y, w, h] = newEdge?.[1].split(" ").map(Number) ?? [x0, y0, x1 - x0, y1 - y0];
  return copyOf(job.pdf, form, { BBox: [x, y, x + w, y + h], Resources: resourcesWith(job, resources, added, changed ?? text) }, changed ?? text);
}

// ---------- checking the result ----------

/** The shapes of a MuPDF path on the page: [{segments, isClosed}]. */
function shapesIn(path, ctm, closes) {
  const shapes = [];
  const add = (...points) => {
    const shape = shapes.at(-1);
    const onPage = points.map((p) => apply(ctm, p));
    shape.segments.push([shape.last, ...onPage]);
    shape.last = onPage.at(-1);
  };
  path.walk({
    moveTo(x, y) { const first = apply(ctm, [x, y]); shapes.push({ segments: [], first, last: first, isClosed: closes }); },
    lineTo(x, y) { add([x, y]); },
    curveTo(x1, y1, x2, y2, x, y) { add([x1, y1], [x2, y2], [x, y]); },
    closePath() { shapes.at(-1).isClosed = true; },
  });
  return shapes.filter((s) => s.segments.length)
    .map(({ segments, first, last, isClosed }) => ({ isClosed, segments: isClosed ? [...segments, [last, first]] : segments }));
}

const STAY = { picture: () => 0, text: () => 0, shape: () => () => 0 };
const IN_LETTER = [0.1, 0.3]; // in font sizes from where a letter starts: a place that's in it

const isSameSize = (a, b) => (isEmpty(a, SAME) ? isEmpty(b, SAME)
  : !isEmpty(b, SAME) && [0, 1].every((i) => Math.abs((a[i + 2] - a[i]) - (b[i + 2] - b[i])) < SLACK));

/**
 * Everything the page shows, in drawing order: [kind, x0, y0, x1, y1] for each letter (where it starts), picture and shape,
 * cut to what its clip lets show, at the places `moves` gives them.
 */
function shownOn(page, moves) {
  const out = [];
  const bounds = page.getBounds();
  const clips = [{ was: bounds, is: bounds }];
  let aside = 0; // in a soft mask or a pattern's tile
  let maskEdge = null; // the first thing in a soft mask that has an edge: its form's, or what's drawn in it
  const masks = []; // the edges of those that what's drawn next shows through
  let filled = "";
  /** What moves as a whole, from `was` to `is`, has to show as much of itself as before, and what stays may not vanish, or its clip went another way. */
  const add = (kind, was, is) => {
    if (aside) return;
    const [before, after] = [overlap(was, clips.at(-1).was), overlap(is, clips.at(-1).is)];
    if (kind === "clip") { out.push([kind, ...after]); return; } // (what's in it tells)
    out.push(...masks.splice(0).map((edge) => ["mask", ...Rect.transform(edge, mapOf(was, is))]));
    const [top, bottom] = [is[1] - was[1], is[3] - was[3]];
    const isWell = Math.abs(top - bottom) > SAME || (Math.abs(top) > SAME ? isSameSize(before, after) : isEmpty(before, SAME) || !isEmpty(after, SAME));
    out.push([isWell ? kind : `${kind} cut off`, ...after]);
  };
  const lookAt = (box) => { if (aside) maskEdge ??= box; };
  const text = (glyphs, ctm) => glyphs.walk(freeing({ showGlyph(font, trm) {
    const [x, y] = Matrix.concat(trm, ctm).slice(4);
    const [mx, my] = apply(Matrix.concat(trm, ctm), IN_LETTER);
    const by = moves.text([x, y]);
    if (by !== null) add("letter", [mx, my, mx, my], lower([mx, my, mx, my], by));
  } }));
  const picture = (image, ctm) => {
    const box = Rect.transform([0, 0, 1, 1], ctm);
    lookAt(box);
    const by = moves.picture(overlap(box, clips.at(-1).was));
    if (by !== null) add("picture", box, lower(box, by));
  };
  const shapes = (kind, path, ctm, closes) => shapesIn(path, ctm, closes).map(({ segments, isClosed }) => {
    const by = moves.shape(segments, isClosed, clips.at(-1).was, kind === "clip");
    if (!by) return null;
    const points = segments.flat();
    const [was, is] = [boxOf(points), boxOf(points.map(([x, y]) => [x, y + by(y)]))];
    add(kind, was, is);
    return { was, is };
  });
  const pushClip = (boxes = []) => {
    const { was, is } = clips.at(-1);
    clips.push(boxes.length ? { was: overlap(was, around(boxes.map((b) => b.was))), is: overlap(is, around(boxes.map((b) => b.is))) } : { was, is });
  };
  listen({
    fillText: text, ignoreText: text,
    strokeText(glyphs, stroke, ctm) { text(glyphs, ctm); },
    clipText(glyphs, ctm) { text(glyphs, ctm); pushClip(); },
    clipStrokeText(glyphs, stroke, ctm) { text(glyphs, ctm); pushClip(); },
    fillPath(path, evenOdd, ctm) { shapes("fill", path, ctm, true); const box = path.getBounds(null, ctm); lookAt(box); filled = String(box); },
    // (one instruction can fill a path and outline it: then the filling closed it)
    strokePath(path, stroke, ctm) { shapes("outline", path, ctm, filled === String(path.getBounds(null, ctm))); },
    clipPath(path, evenOdd, ctm) { lookAt(path.getBounds(null, ctm)); pushClip(shapes("clip", path, ctm, true)); },
    clipStrokePath(path, stroke, ctm) { pushClip(shapes("clip", path, ctm, false)); },
    fillImage: picture, fillImageMask: picture,
    clipImageMask(image, ctm) { picture(image, ctm); pushClip(); },
    fillShade() {
      const { was, is } = clips.at(-1);
      if (moves.picture(was) !== null) add("shading", was, is);
    },
    beginMask() { if (!aside++) maskEdge = null; },
    endMask() { if (!--aside && maskEdge) masks.push(maskEdge); pushClip(); },
    beginTile() { aside++; },
    endTile() { aside--; },
    popClip() { masks.length = 0; if (clips.length > 1) clips.pop(); },
  }, (device) => page.runPageContents(device, Matrix.identity));
  return out;
}

/** Whether what's shown is what was meant; what doesn't show at all may be anywhere. */
const isAsMeant = (shown, meant) => shown.length === meant.length && shown.every(([kind, ...box], i) => {
  const [wantedKind, ...wanted] = meant[i];
  return kind === wantedKind && (box.every((v, k) => Math.abs(v - wanted[k]) < SAME) || (isEmpty(box, SAME) && isEmpty(wanted, SAME)));
});

// ---------- public ----------

/**
 * The document with what's in the `areas` of page `pageIndex` moved, and what reaches into them stretched or shortened.
 * Null when the page draws something that can't be moved this way. `cells` are the places of the cells of the table that changes.
 * @param {{areas: Area[], cells?: number[][]}} options
 */
export const shiftPage = (bytes, pageIndex, { areas, cells = [] }) => changePage(bytes, pageIndex, (lines, bounds) => movesOf(areas, lines, bounds, cells), false);

/**
 * The document with page `pageIndex` without what's in `rect` (page space), or with `isTaken` with only that, for drawing it elsewhere,
 * cut to `rect`. Things go whole, and the page's own (a background, artwork at its edge) stay. `from`: see Area. Null when it draws something that
 * can't be cut this way.
 */
export const cutPage = (bytes, pageIndex, rect, isTaken, from) => changePage(bytes, pageIndex, (lines, bounds) => cutMoves(movesOf([{ rect, from, by: 1 }], lines, bounds, []), isTaken), true);

/** The document with page `pageIndex` without a `row` of a table (from rowToDelete), and what's in the `areas`, the first right under it, moved up. Null as for shiftPage. */
export const cutRow = (bytes, pageIndex, { areas, row }) => changePage(bytes, pageIndex, (lines, bounds) => closingMoves(row, areas, lines, bounds), true);

/**
 * The document with page `pageIndex` with only its background: a colour, a gradient or a picture that covers it. Null when it has none, or when that's
 * a scan, with the text in it (text for searching is hidden behind it).
 */
export function backgroundOf(bytes, pageIndex) {
  if (hidesText(bytes, pageIndex)) return null;
  let isAny = false;
  const only = changePage(bytes, pageIndex, (lines, bounds) => {
    const stays = (box) => { const covers = coversPage(box, bounds); isAny ||= covers; return covers ? 0 : null; };
    return {
      touches: () => true,
      form: (box) => (coversPage(box, bounds) ? undefined : null),
      picture: stays,
      text: () => null,
      shape: (segments, isClosed, clip, isClip) => (isClip || stays(overlap(boxOf(segments.flat()), clip)) === 0 ? () => 0 : null),
    };
  }, true);
  return isAny ? only : null;
}

function hidesText(bytes, pageIndex) {
  const pdf = openPdf(bytes);
  let isHidden = false;
  try {
    listen({ ignoreText() { isHidden = true; } }, (device) => pdf.loadPage(pageIndex).runPageContents(device, Matrix.identity));
    return isHidden;
  } finally {
    pdf.destroy();
  }
}

function changePage(bytes, pageIndex, movesFor, isCut) {
  const pdf = openPdf(bytes);
  try {
    const page = pdf.loadPage(pageIndex);
    const moves = movesFor(readPage(page).lines, page.getBounds());
    const meant = shownOn(page, moves);
    const object = page.getObject();
    const contents = object.get("Contents");
    const streams = contents.isArray() ? Array.from({ length: contents.length }, (_, i) => contents.get(i)) : [contents];
    const inherited = object.getInheritable("Resources");
    const resources = inherited.isDictionary() ? inherited : pdf.newDictionary();
    const start = { ctm: page.getTransform(), clip: page.getBounds(), mask: null, fill: null, stroke: null, leading: 0, rise: 0, mode: 0 };
    const added = [];
    const job = { pdf, moves, isCut, forms: 0 };
    const changed = rewrite(job, streams.filter((s) => s.isStream()).map(contentsOf).join("\n"), resources, start, added, 0);
    if (changed === null) return bytes;
    object.put("Contents", inBuffer(toBytes(changed), (b) => pdf.addStream(b, {})));
    object.put("Resources", resourcesWith(job, resources, added, changed));
    // (a clip goes with a form that's cut out whole; it only shows in what it hides)
    const [now, wanted] = [shownOn(pdf.loadPage(pageIndex), STAY), meant].map((all) => all.filter(([kind]) => !isCut || kind !== "clip"));
    if (!isAsMeant(now, wanted)) return null;
    return saved(pdf);
  } catch {
    return null; // something it gave up on, or instructions it can't read
  } finally {
    pdf.destroy();
  }
}

// What changed between two lists of words.

const EXACT_LIMIT = 4_000_000; // compare exactly (a full LCS table) up to this many word pairs

/** Longest common subsequence of a[a0,a1) and b[b0,b1), exactly; appends the edit script. */
function exact(a, a0, a1, b, b0, b1, out) {
  const [n, m] = [a1 - a0, b1 - b0];
  const L = new Uint32Array((n + 1) * (m + 1)); // L[i][j] = LCS of a[i..], b[j..]
  const at = (i, j) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[at(i, j)] = a[a0 + i] === b[b0 + j] ? L[at(i + 1, j + 1)] + 1 : Math.max(L[at(i + 1, j)], L[at(i, j + 1)]);
    }
  }
  let [i, j] = [0, 0];
  while (i < n && j < m) {
    if (a[a0 + i] === b[b0 + j]) out.push({ op: "=", a: a0 + i++, b: b0 + j++ });
    else if (L[at(i + 1, j)] >= L[at(i, j + 1)]) out.push({ op: "-", a: a0 + i++ });
    else out.push({ op: "+", b: b0 + j++ });
  }
  while (i < n) out.push({ op: "-", a: a0 + i++ });
  while (j < m) out.push({ op: "+", b: b0 + j++ });
}

/** Words that occur exactly once in each range, as [i, j] pairs in order on both sides (patience). */
function anchors(a, a0, a1, b, b0, b1) {
  const count = (arr, s, e) => {
    const c = new Map();
    for (let k = s; k < e; k++) c.set(arr[k], (c.get(arr[k]) ?? 0) + 1);
    return c;
  };
  const [ca, cb] = [count(a, a0, a1), count(b, b0, b1)];
  const where = new Map();
  for (let j = b0; j < b1; j++) if (cb.get(b[j]) === 1 && ca.get(b[j]) === 1) where.set(b[j], j);
  const pairs = [];
  for (let i = a0; i < a1; i++) if (where.has(a[i])) pairs.push([i, where.get(a[i])]);
  // the longest run of pairs increasing in j too (patience sorting)
  const tails = [], prev = new Array(pairs.length);
  pairs.forEach(([, j], k) => {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pairs[tails[mid]][1] < j) lo = mid + 1; else hi = mid; }
    prev[k] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = k;
  });
  const run = [];
  for (let k = tails.at(-1) ?? -1; k !== -1; k = prev[k]) run.unshift(pairs[k]);
  return run;
}

function diffRange(a, a0, a1, b, b0, b1, out) {
  while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) out.push({ op: "=", a: a0++, b: b0++ });
  const tail = [];
  while (a1 > a0 && b1 > b0 && a[a1 - 1] === b[b1 - 1]) tail.unshift({ op: "=", a: --a1, b: --b1 });
  if (a0 === a1 || b0 === b1 || (a1 - a0) * (b1 - b0) <= EXACT_LIMIT) exact(a, a0, a1, b, b0, b1, out);
  else {
    const fixed = anchors(a, a0, a1, b, b0, b1);
    if (!fixed.length) {
      // shortcut: a huge rewrite with no word shared once on each side counts as all removed, all added
      for (let i = a0; i < a1; i++) out.push({ op: "-", a: i });
      for (let j = b0; j < b1; j++) out.push({ op: "+", b: j });
    } else {
      let [pa, pb] = [a0, b0];
      for (const [i, j] of fixed) {
        diffRange(a, pa, i, b, pb, j, out);
        out.push({ op: "=", a: i, b: j });
        [pa, pb] = [i + 1, j + 1];
      }
      diffRange(a, pa, a1, b, pb, b1, out);
    }
  }
  out.push(...tail);
}

/**
 * The edit script turning word list `a` into `b`: [{op: "=", a, b} | {op: "-", a} | {op: "+", b}],
 * indices into the lists, in order.
 */
export function diffWords(a, b) {
  const out = [];
  diffRange(a, 0, a.length, b, 0, b.length, out);
  return out;
}

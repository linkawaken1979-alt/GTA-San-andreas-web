// Guest heap for HeapAlloc/GlobalAlloc/LocalAlloc: an address-ordered allocator that coalesces freed
// blocks, with its bookkeeping in JS (never inside guest memory, so a guest overrun cannot corrupt it).
//
//   block   = [start, start + GAP + cap): GAP bytes of slack, then the payload `cap` bytes (a multiple of 16).
//             The pointer handed out is start + GAP, 16-aligned. The slack absorbs small overruns, as before.
//   top     = bump cursor: everything at or above it has never been handed out (or was given back at the top).
//   extents = maximal runs of free memory below `top`. Neighbours are merged as soon as a block is freed, so a long
//             session cannot exhaust the window with free memory that is only free "per size class" (the previous
//             allocator kept one free list per size class and never merged: ~1 h of streaming filled the 1 GiB window,
//             HeapAlloc returned 0 and the game died in `throw std::bad_alloc`).
//   bins    = extents by size: exact bins up to 2 KiB, then 8 bins per power of two (found in O(bins)).
const GAP = 16, UNIT = 16, EXACT_UNITS = 128, SUB = 8, MIN_SPLIT = 2; // sizes in 16-byte units below
const align = (v, a) => Math.ceil(v / a) * a;

// Same classes as before: up to 1 KiB multiples of 16, then 1/8 of the power of two the size is in.
export const sizeClass = size => {
  if (size <= 1024) return align(Math.max(size, 1), 16);
  const step = 2 ** (Math.floor(Math.log2(size)) - 3);
  return Math.ceil(size / step) * step;
};
// bin holding extents of `u` units (floor: every extent in a bin is at least the bin's lower bound)
const binOf = u => {
  if (u <= EXACT_UNITS) return u;
  const octave = 31 - Math.clz32(u);               // u >= 129 -> octave >= 7
  return EXACT_UNITS + (octave - 7) * SUB + ((u >>> (octave - 3)) & (SUB - 1)) + 1;
};
const BINS = binOf(2 ** 27) + 1;

/**
 * @param base,limit  guest address window [base, limit)
 * @param chunk       growth step of the mapped (zero-filled) area
 * @param map         map(address, size): make that range of guest memory usable
 */
export function createHeap({base, limit, chunk = 0x1000000, map}) {
  let top = base, mappedEnd = base;
  const sizes = new Map(), caps = new Map();       // pointer -> requested size / capacity
  const freeAt = new Map(), freeEnd = new Map();   // extent start -> length, extent end -> start (bytes)
  const bins = Array.from({length:BINS}, () => new Set()), binCount = new Uint32Array(BINS);
  const stats = {usedBytes:0, freeBytes:0, peakTop:base, failures:0, allocs:0, frees:0};

  const addExtent = (start, len) => {
    freeAt.set(start, len); freeEnd.set(start + len, start);
    const b = binOf(len / UNIT); bins[b].add(start); binCount[b]++; stats.freeBytes += len;
  };
  const removeExtent = (start, len) => {
    freeAt.delete(start); freeEnd.delete(start + len);
    const b = binOf(len / UNIT); bins[b].delete(start); binCount[b]--; stats.freeBytes -= len;
  };
  // the smallest free extent that holds `total` bytes, or -1
  function findExtent(total) {
    const need = total / UNIT, first = binOf(need);
    if (binCount[first]) { // an extent in the request's own bin may be a little too small: look at a few
      let tries = 0;
      for (const start of bins[first]) { if (freeAt.get(start) >= total) return start; if (++tries === 6) break; }
    }
    for (let b = first + 1; b < BINS; b++) if (binCount[b]) return bins[b].values().next().value;
    return -1;
  }
  const grow = end => { // map enough chunks to cover [.., end)
    if (end > limit) return false;
    while (end > mappedEnd) { const n = Math.min(chunk, limit - mappedEnd); map(mappedEnd, n); mappedEnd += n; }
    if (end > stats.peakTop) stats.peakTop = end;
    return true;
  };

  function allocate(size) {
    const cap = sizeClass(size), total = cap + GAP;
    let start = findExtent(total), got = cap;
    if (start >= 0) {
      const len = freeAt.get(start); removeExtent(start, len);
      if (len - total >= MIN_SPLIT * UNIT) addExtent(start + total, len - total);
      else got = len - GAP;                        // the remainder is too small to be a block: it goes with this one
    } else {
      if (!grow(top + total)) { stats.failures++; return 0; }
      start = top; top += total;
    }
    const pointer = start + GAP;
    sizes.set(pointer, size); caps.set(pointer, got);
    stats.usedBytes += got + GAP; stats.allocs++;
    return pointer;
  }

  function free(pointer) {
    const cap = caps.get(pointer);
    if (cap === undefined) return false;
    sizes.delete(pointer); caps.delete(pointer);
    let start = pointer - GAP, end = pointer + cap;
    stats.usedBytes -= cap + GAP; stats.frees++;
    const before = freeEnd.get(start);             // an extent that ends where this block starts
    if (before !== undefined) { const len = start - before; removeExtent(before, len); start = before; }
    const after = freeAt.get(end);                 // an extent that starts where this block ends
    if (after !== undefined) { removeExtent(end, after); end += after; }
    if (end === top) top = start;                  // the topmost run goes back to the bump area
    else addExtent(start, end - start);
    return true;
  }

  // Grow a block in place (into the bump area or an adjacent free extent). Returns false when it does not fit.
  function growInPlace(pointer, size) {
    const cap = caps.get(pointer);
    if (cap === undefined) return false;
    const want = sizeClass(size), end = pointer + cap;
    if (want <= cap) { sizes.set(pointer, size); return true; }
    const extra = want - cap;
    if (end === top) {
      if (!grow(top + extra)) return false;
      top += extra;
    } else {
      const len = freeAt.get(end);
      if (len === undefined || len < extra) return false;
      removeExtent(end, len);
      if (len - extra >= MIN_SPLIT * UNIT) addExtent(end + extra, len - extra); else return finishGrow(pointer, size, cap + len, len);
    }
    return finishGrow(pointer, size, want, extra);
  }
  function finishGrow(pointer, size, newCap, taken) { sizes.set(pointer, size); caps.set(pointer, newCap); stats.usedBytes += taken; return true; }

  return {
    allocate, free, growInPlace,
    sizeOf:pointer => sizes.get(pointer), capacityOf:pointer => caps.get(pointer), setSize:(pointer, size) => sizes.set(pointer, size),
    has:pointer => caps.has(pointer),
    get top() { return top; },
    snapshot() { // for diagnostics (crash reports, status): sizes in bytes
      let largestFree = 0;
      for (let b = BINS - 1; b >= 0; b--) if (binCount[b]) { let n = 0; for (const s of bins[b]) { largestFree = Math.max(largestFree, freeAt.get(s)); if (++n === 64) break; } break; }
      return {windowBytes:limit - base, topBytes:top - base, peakBytes:stats.peakTop - base, usedBytes:stats.usedBytes, freeBytes:stats.freeBytes,
        largestFree, extents:freeAt.size, blocks:caps.size, failures:stats.failures};
    },
    // live blocks by capacity, the biggest totals first (diagnosis: what is the heap full of?)
    histogram(limit = 12) {
      const by = new Map();
      for (const [p, cap] of caps) { const e = by.get(cap); if (e) e.n++; else by.set(cap, {cap, n:1}); }
      return [...by.values()].map(e => ({...e, mb:Math.round(e.cap * e.n / 104857.6) / 10})).sort((a, b) => b.mb - a.mb).slice(0, limit);
    },
    // the same in MB with one decimal, small enough to travel with every status message and crash report
    summary() {
      const s = this.snapshot(), mb = v => Math.round(v / 104857.6) / 10;
      return {top:mb(s.topBytes), peak:mb(s.peakBytes), used:mb(s.usedBytes), free:mb(s.freeBytes), largest:mb(s.largestFree), ext:s.extents, blocks:s.blocks, fail:s.failures};
    },
    // consistency check for the tests: blocks and extents tile [base, top) with no overlap
    verify() {
      const runs = [];
      for (const [p, cap] of caps) runs.push([p - GAP, p + cap, 'used']);
      for (const [s, len] of freeAt) runs.push([s, s + len, 'free']);
      runs.sort((a, b) => a[0] - b[0]);
      let at = base, freeBytes = 0, usedBytes = 0;
      for (const [s, e, kind] of runs) {
        if (s !== at) throw new Error(`heap hole or overlap at ${at.toString(16)} (next run ${s.toString(16)} ${kind})`);
        if (kind === 'free') freeBytes += e - s; else usedBytes += e - s;
        at = e;
      }
      if (at !== top) throw new Error(`heap runs end at ${at.toString(16)}, top is ${top.toString(16)}`);
      if (freeBytes !== stats.freeBytes || usedBytes !== stats.usedBytes) throw new Error('heap counters out of sync');
      return true;
    },
  };
}

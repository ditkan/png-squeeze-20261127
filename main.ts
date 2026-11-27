// PNG Squeeze v2: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Pipeline per screenshot: decode the stored input, analyse its colours, build every colour form that
// can hold it exactly (palette in several orders, grey, grey+alpha, RGB, RGBA, plus tRNS key forms),
// filter each form's rows under several strategies (fixed filters, minimum signed sum, fewest distinct
// byte pairs, and a per-row brute force weighed by real deflate), screen the candidates with zlib,
// refine the leaders at level 9, and finally write the winner with a cost-optimal deflate: an LZ77
// optimal parse driven by the stream's own symbol statistics, with optional block splitting. The
// smallest valid stream wins. Everything is deterministic: fixed iteration counts, work-budgeted
// search, no clock reads.
//
// Written for make.fun's "Squeeze screenshots into the smallest PNG" bounty. MIT licence.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

/* ------------------------------------------------------------------ CRC32 */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length; i++) {
    a += buf[i];
    if (a >= 65521) a -= 65521;
    b += a;
    if (b >= 4294967296) b %= 65521;
  }
  b %= 65521;
  return ((b << 16) | a) >>> 0;
}

/* ------------------------------------------------------------------ PNG in/out */

function chunk(type, data) {
  const out = new Uint8Array(data.length + 12);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function writePng(width, height, colourType, plte, trns, zlibStream) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', zlibStream));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** Decode a PNG of the stored kind the contest ships (colour type 6, depth 8, no interlace). */
function decodeStoredPng(bytes) {
  let pos = 8, width = 0, height = 0, colourType = 6;
  const idats = [];
  while (pos < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + pos, 4).getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    if (type === 'IHDR') {
      const dv = new DataView(bytes.buffer, bytes.byteOffset + pos + 8, 13);
      width = dv.getUint32(0); height = dv.getUint32(4);
      colourType = bytes[pos + 8 + 9];
    } else if (type === 'IDAT') {
      idats.push(bytes.subarray(pos + 8, pos + 8 + len));
    }
    pos += len + 12;
  }
  const raw = inflateSync(Buffer.concat(idats.map((b) => Buffer.from(b))));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  // Rows are stored unfiltered in this contest's inputs; still undo any filter byte correctly.
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    if (f === 0) {
      out.set(row);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? out[i - 4] : 0;
        const b = prev[i];
        const c = i >= 4 ? prev[i - 4] : 0;
        let v = row[i];
        if (f === 1) v = (v + a) & 255;
        else if (f === 2) v = (v + b) & 255;
        else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
        else {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        }
        out[i] = v;
      }
    }
    prev = out;
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ Filters */

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let d;
    if (type === 1) d = cur[i] - a;
    else if (type === 2) d = cur[i] - b;
    else if (type === 3) d = cur[i] - ((a + b) >> 1);
    else d = cur[i] - paeth(a, b, c);
    out[i] = d & 255;
  }
}

function signedAbsSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function distinctPairs(row) {
  const seen = new Uint8Array(65536);
  let count = 0;
  for (let i = 1; i < row.length; i++) {
    const k = (row[i - 1] << 8) | row[i];
    if (!seen[k]) { seen[k] = 1; count++; }
  }
  return count;
}

/**
 * Build the filtered byte stream of a sample plane under a strategy:
 * a number 0..4 (fixed filter), 'minsum', 'pairs', or 'brute' (per-row real-deflate weighing).
 */
function filteredData(samples, width, height, bpp, strategy) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const at = y * (stride + 1);
    let type;
    if (typeof strategy === 'number') {
      type = strategy;
      filterRowInto(type, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
    } else if (strategy === 'minsum' || strategy === 'pairs') {
      let bestCost = Infinity;
      type = 0;
      for (let t = 0; t < 5; t++) {
        filterRowInto(t, cur, prev, bpp, trial);
        const cost = strategy === 'minsum' ? signedAbsSum(trial) : distinctPairs(trial);
        if (cost < bestCost) { bestCost = cost; type = t; }
      }
      filterRowInto(type, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
    } else { // brute
      let bestLen = Infinity;
      type = 0;
      const before = out.subarray(Math.max(0, at - 32768), at);
      for (let t = 0; t < 5; t++) {
        filterRowInto(t, cur, prev, bpp, trial);
        const opts = { level: 6, memLevel: 9 };
        if (before.length) opts.dictionary = Buffer.from(before);
        const z = deflateSync(trial, opts);
        if (z.length < bestLen) { bestLen = z.length; type = t; }
      }
      filterRowInto(type, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
    }
    out[at] = type;
    prev = cur;
  }
  return out;
}

/* ------------------------------------------------------------------ Deflate tables */

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Int32Array(259);
const LEN_EXT = new Int32Array(259);
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = LEN_BASE[s]; l <= hi; l++) { LEN_SYM[l] = s; LEN_EXT[l] = LEN_EXTRA[s]; }
}
const DIST_SYM = new Int32Array(32769);
const DIST_EXT = new Int32Array(32769);
for (let s = 0; s < 30; s++) {
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = DIST_BASE[s]; d <= hi; d++) { DIST_SYM[d] = s; DIST_EXT[d] = DIST_EXTRA[s]; }
}

/** Length-limited Huffman code lengths from frequencies (package-merge). */
function limitedLengths(freq, limit) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const cap = 2 * syms.length - 2;
  let items = syms.map((s) => ({ w: freq[s], list: [s] }));
  for (let level = 1; level < limit; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < items.length; i += 2) {
      packaged.push({ w: items[i].w + items[i + 1].w, list: items[i].list.concat(items[i + 1].list) });
    }
    const merged = [];
    let a = 0, b = 0;
    while (merged.length < cap && (a < syms.length || b < packaged.length)) {
      if (b >= packaged.length || (a < syms.length && freq[syms[a]] <= packaged[b].w)) {
        merged.push({ w: freq[syms[a]], list: [syms[a]] });
        a++;
      } else {
        merged.push(packaged[b]);
        b++;
      }
    }
    items = merged;
  }
  const counts = new Int32Array(n);
  for (let i = 0; i < cap && i < items.length; i++) {
    const list = items[i].list;
    for (let j = 0; j < list.length; j++) counts[list[j]]++;
  }
  for (const s of syms) lengths[s] = counts[s];
  return lengths;
}

/** Canonical codes (bit-reversed for LSB-first writing) from code lengths. */
function canonicalCodes(lengths) {
  const maxLen = 15;
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) {
      const c = next[lengths[i]]++;
      let rev = 0, x = c;
      for (let k = 0; k < lengths[i]; k++) { rev = (rev << 1) | (x & 1); x >>= 1; }
      codes[i] = rev;
    }
  }
  return codes;
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(1024, capacity));
    this.pos = 0;      // byte position
    this.acc = 0;      // bit accumulator
    this.nbits = 0;    // bits in accumulator
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      if (this.pos >= this.buf.length) {
        const bigger = new Uint8Array(this.buf.length * 2);
        bigger.set(this.buf);
        this.buf = bigger;
      }
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits > 0) {
      if (this.pos >= this.buf.length) {
        const bigger = new Uint8Array(this.buf.length + 1);
        bigger.set(this.buf);
        this.buf = bigger;
      }
      this.buf[this.pos++] = this.acc & 255;
      this.acc = 0;
      this.nbits = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

/* ------------------------------------------------------------------ Match finding */

/**
 * For every position, the longest LZ77 match (and a shorter-range alternative) within the 32 KiB
 * window. Returns { len1, dist1, len2, dist2 } typed arrays; len 0 means no match.
 */
function findMatches(data, maxSteps = 128) {
  const n = data.length;
  const len1 = new Int32Array(n), dist1 = new Int32Array(n);
  const len2 = new Int32Array(n), dist2 = new Int32Array(n);
  if (n < 4) return { len1, dist1, len2, dist2 };
  const padded = new Uint8Array(n + 8);
  padded.set(data);
  const dv = new DataView(padded.buffer);
  const HBITS = 15, HSIZE = 1 << HBITS;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n);
  const hash = (i) => ((((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761) >>> (32 - HBITS)) & (HSIZE - 1);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = hash(i);
      let cand = head[h];
      let bestLen = 0, bestDist = 0, altLen = 0, altDist = 0;
      let steps = 0;
      const maxLen = Math.min(258, n - i);
      while (cand >= 0 && steps < maxSteps) {
        const dist = i - cand;
        if (dist > 32768) break;
        // Cheap reject: the byte just past the current best match must agree.
        if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
          let l = 0;
          while (l + 4 <= maxLen && dv.getUint32(cand + l) === dv.getUint32(i + l)) l += 4;
          while (l < maxLen && data[cand + l] === data[i + l]) l++;
          if (l >= 3) {
            if (l > bestLen || (l === bestLen && dist < bestDist)) {
              if (bestDist !== 0 && dist !== bestDist && bestLen >= 3 && (bestLen > altLen || (bestLen === altLen && bestDist < altDist))) {
                altLen = bestLen; altDist = bestDist;
              }
              bestLen = l; bestDist = dist;
              if (l >= 258) break;
            } else if (dist !== bestDist && (l > altLen || (l === altLen && dist < altDist))) {
              altLen = l; altDist = dist;
            }
          }
        }
        cand = prev[cand];
        steps++;
        if (bestLen >= 128 && steps > 8) break;
        if (bestLen >= 48 && steps > 32) break;
      }
      if (bestLen >= 3) {
        len1[i] = bestLen; dist1[i] = bestDist;
        if (altLen >= 3) { len2[i] = altLen; dist2[i] = altDist; }
      }
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { len1, dist1, len2, dist2 };
}

/* ------------------------------------------------------------------ Parses */

function lazyTokens(data, mf) {
  const n = data.length;
  const sym = [], len = [], dist = [];
  let i = 0;
  while (i < n) {
    let L = mf.len1[i];
    if (L > n - i) L = n - i;
    if (L >= 3) {
      if (i + 1 < n && mf.len1[i + 1] > L) {
        sym.push(data[i]); len.push(0); dist.push(0); i++;
      } else {
        sym.push(257 + LEN_SYM[L]); len.push(L); dist.push(mf.dist1[i]); i += L;
      }
    } else {
      sym.push(data[i]); len.push(0); dist.push(0); i++;
    }
  }
  return { sym: Int32Array.from(sym), len: Int32Array.from(len), dist: Int32Array.from(dist) };
}

function tokenFreqs(tokens) {
  const litF = new Float64Array(286);
  const distF = new Float64Array(30);
  litF[256] = 1;
  for (let t = 0; t < tokens.sym.length; t++) {
    litF[tokens.sym[t]]++;
    if (tokens.len[t] > 0) distF[DIST_SYM[tokens.dist[t]]]++;
  }
  return { litF, distF };
}

function lengthsFromFreqs(litF, distF) {
  const litL = limitedLengths(litF, 15);
  const distL = limitedLengths(distF, 15);
  // A one-symbol distance alphabet: give a second symbol the same length so the code stays
  // acceptable to strict decoders.
  let used = 0, only = -1;
  for (let i = 0; i < 30; i++) if (distL[i] > 0) { used++; only = i; }
  if (used === 1) {
    for (let i = 0; i < 30; i++) if (distL[i] === 0) { distL[i] = distL[only]; break; }
  }
  return { litL, distL };
}

// Match lengths worth pricing in the DP: every short length, every length-code bucket start,
// and (added per position) the full match length. Inside a bucket the symbol cost is flat and
// the extra-bits cost moves in wide steps, so the optimum sits at one of these lengths except
// for second-order wiggles in the tail costs — a deliberate, small trade for a much faster DP.
const EVAL_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 26, 27, 31, 35, 39, 43, 47, 51, 55, 59, 63, 67, 75, 83, 91, 99, 107, 115, 123, 131, 147, 163, 179, 195, 211, 227, 243, 258];
const HAS_LEN = new Uint8Array(259);
for (const l of EVAL_LENS) HAS_LEN[l] = 1;

/** Shortest-path (optimal) parse of data under the given code lengths. */
function optimalTokens(data, mf, litL, distL) {
  const n = data.length;
  const litCost = new Float64Array(286);
  for (let i = 0; i < 286; i++) litCost[i] = litL[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litL[257 + LEN_SYM[l]] + LEN_EXT[l];
  const cost = new Float64Array(n + 1);
  const pickLen = new Int32Array(n);
  const pickDist = new Int32Array(n);
  cost[n] = litCost[256];
  const { len1, dist1, len2, dist2 } = mf;
  for (let i = n - 1; i >= 0; i--) {
    let best = cost[i + 1] + litCost[data[i]];
    let bl = 0, bd = 0;
    let L = len1[i];
    let dc1 = Infinity, L1 = 0;
    if (L >= 3) {
      if (L > n - i) L = n - i;
      L1 = L;
      const d = dist1[i];
      const dc = distL[DIST_SYM[d]] + DIST_EXT[d];
      dc1 = dc;
      for (let k = 0; k < EVAL_LENS.length; k++) {
        const l = EVAL_LENS[k];
        if (l > L) break;
        const c = lenCost[l] + dc + cost[i + l];
        if (c < best) { best = c; bl = l; bd = d; }
      }
      if (L > 16 && !HAS_LEN[L]) {
        const c = lenCost[L] + dc + cost[i + L];
        if (c < best) { best = c; bl = L; bd = d; }
      }
    }
    L = len2[i];
    // The second candidate is dominated when it is no longer and no cheaper to reach.
    if (L >= 3 && !(L <= L1 && distL[DIST_SYM[dist2[i]]] + DIST_EXT[dist2[i]] >= dc1)) {
      if (L > n - i) L = n - i;
      const d = dist2[i];
      const dc = distL[DIST_SYM[d]] + DIST_EXT[d];
      for (let k = 0; k < EVAL_LENS.length; k++) {
        const l = EVAL_LENS[k];
        if (l > L) break;
        const c = lenCost[l] + dc + cost[i + l];
        if (c < best) { best = c; bl = l; bd = d; }
      }
      if (L > 16 && !HAS_LEN[L]) {
        const c = lenCost[L] + dc + cost[i + L];
        if (c < best) { best = c; bl = L; bd = d; }
      }
    }
    cost[i] = best;
    pickLen[i] = bl;
    pickDist[i] = bd;
  }
  const sym = [], len = [], dist = [];
  let i = 0;
  while (i < n) {
    const L = pickLen[i];
    if (L >= 3) {
      sym.push(257 + LEN_SYM[L]); len.push(L); dist.push(pickDist[i]); i += L;
    } else {
      sym.push(data[i]); len.push(0); dist.push(0); i++;
    }
  }
  return { sym: Int32Array.from(sym), len: Int32Array.from(len), dist: Int32Array.from(dist) };
}

/* ------------------------------------------------------------------ Emission */

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Run-length encode a combined lit+dist length sequence; returns the CL symbol stream. */
function rleLengths(seq) {
  const out = []; // {sym, extra, extraBits}
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    if (v === 0) {
      let run = 0;
      while (i + run < seq.length && seq[i + run] === 0) run++;
      i += run;
      while (run >= 3) {
        if (run >= 11) {
          const take = Math.min(run, 138);
          out.push({ sym: 18, extra: take - 11, extraBits: 7 });
          run -= take;
        } else {
          out.push({ sym: 17, extra: run - 3, extraBits: 3 });
          run = 0;
        }
      }
      while (run > 0) { out.push({ sym: 0, extra: 0, extraBits: 0 }); run--; }
    } else {
      out.push({ sym: v, extra: 0, extraBits: 0 });
      i++;
      let run = 0;
      while (i + run < seq.length && seq[i + run] === v) run++;
      i += run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        out.push({ sym: 16, extra: take - 3, extraBits: 2 });
        run -= take;
      }
      while (run > 0) { out.push({ sym: v, extra: 0, extraBits: 0 }); run--; }
    }
  }
  return out;
}

function dynamicHeader(litL, distL) {
  let hlit = 286;
  while (hlit > 257 && litL[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distL[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litL[i]);
  for (let i = 0; i < hdist; i++) seq.push(distL[i]);
  const rle = rleLengths(seq);
  const clF = new Float64Array(19);
  for (const r of rle) clF[r.sym]++;
  const clL = limitedLengths(clF, 7);
  let usedCL = 0;
  for (let i = 0; i < 19; i++) if (clL[i] > 0) usedCL++;
  if (usedCL === 1) {
    for (let i = 0; i < 19; i++) if (clL[i] === 0) { clL[i] = 1; break; }
  }
  let hclen = 19;
  while (hclen > 4 && clL[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 14 + 3 * hclen;
  for (const r of rle) bits += clL[r.sym] + r.extraBits;
  return { hlit, hdist, hclen, clL, rle, bits };
}

const FIXED_LIT = (() => {
  const a = new Int32Array(286);
  for (let i = 0; i < 144; i++) a[i] = 8;
  for (let i = 144; i < 256; i++) a[i] = 9;
  for (let i = 256; i < 280; i++) a[i] = 7;
  for (let i = 280; i < 286; i++) a[i] = 8;
  return a;
})();
const FIXED_DIST = new Int32Array(30).fill(5);

function tokenDataBits(tokens, s, e, litL, distL) {
  let bits = litL[256];
  for (let t = s; t < e; t++) {
    bits += litL[tokens.sym[t]];
    const L = tokens.len[t];
    if (L > 0) bits += LEN_EXT[L] + distL[DIST_SYM[tokens.dist[t]]] + DIST_EXT[tokens.dist[t]];
  }
  return bits;
}

/** Exact bit cost of one block over tokens[s..e) with its own best header. */
function blockBits(tokens, s, e) {
  const litF = new Float64Array(286);
  const distF = new Float64Array(30);
  litF[256] = 1;
  for (let t = s; t < e; t++) {
    litF[tokens.sym[t]]++;
    if (tokens.len[t] > 0) distF[DIST_SYM[tokens.dist[t]]]++;
  }
  const { litL, distL } = lengthsFromFreqs(litF, distF);
  const dyn = 3 + dynamicHeader(litL, distL).bits + tokenDataBits(tokens, s, e, litL, distL);
  const fix = 3 + tokenDataBits(tokens, s, e, FIXED_LIT, FIXED_DIST);
  return Math.min(dyn, fix);
}

function emitBlock(w, tokens, s, e, bfinal) {
  const litF = new Float64Array(286);
  const distF = new Float64Array(30);
  litF[256] = 1;
  for (let t = s; t < e; t++) {
    litF[tokens.sym[t]]++;
    if (tokens.len[t] > 0) distF[DIST_SYM[tokens.dist[t]]]++;
  }
  const { litL, distL } = lengthsFromFreqs(litF, distF);
  const hdr = dynamicHeader(litL, distL);
  const dynBits = 3 + hdr.bits + tokenDataBits(tokens, s, e, litL, distL);
  const fixBits = 3 + tokenDataBits(tokens, s, e, FIXED_LIT, FIXED_DIST);
  w.bits(bfinal ? 1 : 0, 1);
  if (dynBits <= fixBits) {
    w.bits(2, 2); // dynamic
    w.bits(hdr.hlit - 257, 5);
    w.bits(hdr.hdist - 1, 5);
    w.bits(hdr.hclen - 4, 4);
    const clCodes = canonicalCodes(hdr.clL);
    for (let i = 0; i < hdr.hclen; i++) w.bits(hdr.clL[CL_ORDER[i]], 3);
    for (const r of hdr.rle) {
      w.bits(clCodes[r.sym], hdr.clL[r.sym]);
      if (r.extraBits) w.bits(r.extra, r.extraBits);
    }
    const litCodes = canonicalCodes(litL);
    const distCodes = canonicalCodes(distL);
    for (let t = s; t < e; t++) {
      const sy = tokens.sym[t];
      w.bits(litCodes[sy], litL[sy]);
      const L = tokens.len[t];
      if (L > 0) {
        if (LEN_EXT[L]) w.bits(L - LEN_BASE[LEN_SYM[L]], LEN_EXT[L]);
        const ds = DIST_SYM[tokens.dist[t]];
        w.bits(distCodes[ds], distL[ds]);
        if (DIST_EXT[tokens.dist[t]]) w.bits(tokens.dist[t] - DIST_BASE[ds], DIST_EXT[tokens.dist[t]]);
      }
    }
    w.bits(litCodes[256], litL[256]);
  } else {
    w.bits(1, 2); // fixed
    const litCodes = canonicalCodes(FIXED_LIT);
    const distCodes = canonicalCodes(FIXED_DIST);
    for (let t = s; t < e; t++) {
      const sy = tokens.sym[t];
      w.bits(litCodes[sy], FIXED_LIT[sy]);
      const L = tokens.len[t];
      if (L > 0) {
        if (LEN_EXT[L]) w.bits(L - LEN_BASE[LEN_SYM[L]], LEN_EXT[L]);
        const ds = DIST_SYM[tokens.dist[t]];
        w.bits(distCodes[ds], FIXED_DIST[ds]);
        if (DIST_EXT[tokens.dist[t]]) w.bits(tokens.dist[t] - DIST_BASE[ds], DIST_EXT[tokens.dist[t]]);
      }
    }
    w.bits(litCodes[256], FIXED_LIT[256]);
  }
}

/** Compress data into a complete zlib stream with the optimal parse; returns the bytes. */
function optDeflate(data, iters = 3, maxSteps = 128) {
  const n = data.length;
  if (n === 0) {
    const w = new BitWriter(16);
    w.bits(1, 1); w.bits(1, 2);
    const litCodes = canonicalCodes(FIXED_LIT);
    w.bits(litCodes[256], FIXED_LIT[256]);
    const body = w.finish();
    return wrapZlib(body, data);
  }
  const mf = findMatches(data, maxSteps);
  let tokens = lazyTokens(data, mf);
  // Emit a complete stream for a token list. Intermediate emissions skip the split search
  // and the exact bit accounting (single block, generous writer capacity — it grows on
  // demand); only the final emission prices a two-block split by exact bit cost.
  const emitStream = (toks, allowSplit) => {
    const m = toks.sym.length;
    let split = -1;
    let capacity = n + 4096;
    if (allowSplit) {
      let bestBits = blockBits(toks, 0, m);
      if (m > 2000) {
        for (const f of [0.35, 0.5, 0.65]) {
          const at = Math.floor(m * f);
          const bits = blockBits(toks, 0, at) + blockBits(toks, at, m);
          if (bits + 64 < bestBits) { bestBits = bits; split = at; }
        }
      }
      capacity = Math.ceil(bestBits / 8) + 64;
    }
    const w = new BitWriter(capacity);
    if (split < 0) {
      emitBlock(w, toks, 0, m, true);
    } else {
      emitBlock(w, toks, 0, split, false);
      emitBlock(w, toks, split, m, true);
    }
    return wrapZlib(w.finish(), data);
  };
  // The length re-estimation between DP rounds is not monotone in the emitted size, so the
  // smallest stream across all rounds is kept.
  let bestStream = null;
  for (let iter = 0; iter < iters; iter++) {
    const { litF, distF } = tokenFreqs(tokens);
    const { litL, distL } = lengthsFromFreqs(litF, distF);
    tokens = optimalTokens(data, mf, litL, distL);
    const s = emitStream(tokens, iter === iters - 1);
    if (!bestStream || s.length < bestStream.length) bestStream = s;
  }
  return bestStream;
}

function wrapZlib(deflateBody, data) {
  const out = new Uint8Array(deflateBody.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflateBody, 2);
  const ad = adler32(data);
  const n = out.length;
  out[n - 4] = (ad >>> 24) & 255;
  out[n - 3] = (ad >>> 16) & 255;
  out[n - 2] = (ad >>> 8) & 255;
  out[n - 1] = ad & 255;
  return out;
}

/* ------------------------------------------------------------------ Forms */

function analyse(rgba, npix) {
  const colourIndex = new Map();
  let allGrey = true, allOpaque = true;
  let transparentColours = 0, transparentIdx = -1;
  let alphaBinary = true; // every alpha is 0 or 255
  const greyTrans = new Set();
  for (let p = 0; p < npix; p++) {
    const r = rgba[p * 4], g = rgba[p * 4 + 1], b = rgba[p * 4 + 2], a = rgba[p * 4 + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) {
      allOpaque = false;
      if (a !== 0) alphaBinary = false;
      if (a === 0) {
        if (allGrey) greyTrans.add(r);
      }
    }
    const key = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
    if (!colourIndex.has(key)) {
      if (a === 0) { transparentColours++; transparentIdx = colourIndex.size; }
      colourIndex.set(key, colourIndex.size);
    }
  }
  return { colourIndex, allGrey, allOpaque, alphaBinary, greyTrans, transparentColours };
}

function buildForms(rgba, width, height, info) {
  const npix = width * height;
  const forms = [];
  const { colourIndex, allGrey, allOpaque, alphaBinary, greyTrans } = info;

  if (colourIndex.size <= 256) {
    const entries = [...colourIndex.entries()].map(([key, idx]) => ({ key, idx }));
    const byCount = new Int32Array(entries.length);
    for (let p = 0; p < npix; p++) {
      const key = (rgba[p * 4] | (rgba[p * 4 + 1] << 8) | (rgba[p * 4 + 2] << 16) | (rgba[p * 4 + 3] << 24)) >>> 0;
      byCount[colourIndex.get(key)]++;
    }
    const orders = {
      count: [...entries].sort((x, y) => byCount[y.idx] - byCount[x.idx] || x.key - y.key),
      luminance: [...entries].sort((x, y) => {
        const lx = 299 * (x.key & 255) + 587 * ((x.key >> 8) & 255) + 114 * ((x.key >> 16) & 255);
        const ly = 299 * (y.key & 255) + 587 * ((y.key >> 8) & 255) + 114 * ((y.key >> 16) & 255);
        return lx - ly || x.key - y.key;
      }),
      first: entries,
    };
    for (const name of ['count', 'luminance', 'first']) {
      const order = orders[name];
      const remap = new Int32Array(entries.length);
      const plte = new Uint8Array(order.length * 3);
      const alphas = new Uint8Array(order.length);
      order.forEach((e, newIdx) => {
        remap[e.idx] = newIdx;
        plte[newIdx * 3] = e.key & 255;
        plte[newIdx * 3 + 1] = (e.key >> 8) & 255;
        plte[newIdx * 3 + 2] = (e.key >> 16) & 255;
        alphas[newIdx] = (e.key >>> 24) & 255;
      });
      let trns = null;
      let lastAlpha = -1;
      for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) lastAlpha = i;
      if (lastAlpha >= 0) trns = alphas.subarray(0, lastAlpha + 1).slice();
      const samples = new Uint8Array(npix);
      for (let p = 0; p < npix; p++) {
        const key = (rgba[p * 4] | (rgba[p * 4 + 1] << 8) | (rgba[p * 4 + 2] << 16) | (rgba[p * 4 + 3] << 24)) >>> 0;
        samples[p] = remap[colourIndex.get(key)];
      }
      forms.push({ colourType: 3, bpp: 1, samples, plte, trns, overhead: plte.length + (trns ? trns.length + 12 : 0) + 12, bruteOk: true });
    }
  }

  if (allGrey) {
    const grey = new Uint8Array(npix);
    for (let p = 0; p < npix; p++) grey[p] = rgba[p * 4];
    if (allOpaque) {
      forms.push({ colourType: 0, bpp: 1, samples: grey, plte: null, trns: null, overhead: 0, bruteOk: true });
    } else if (alphaBinary && greyTrans.size === 1) {
      const gv = [...greyTrans][0];
      const trns = new Uint8Array(2);
      trns[0] = 0; trns[1] = gv;
      forms.push({ colourType: 0, bpp: 1, samples: grey, plte: null, trns, overhead: trns.length + 12, bruteOk: true });
    }
    if (!allOpaque) {
      const ga = new Uint8Array(npix * 2);
      for (let p = 0; p < npix; p++) { ga[p * 2] = rgba[p * 4]; ga[p * 2 + 1] = rgba[p * 4 + 3]; }
      forms.push({ colourType: 4, bpp: 2, samples: ga, plte: null, trns: null, overhead: 0, bruteOk: true });
    }
  }

  if (allOpaque) {
    const rgb = new Uint8Array(npix * 3);
    for (let p = 0; p < npix; p++) {
      rgb[p * 3] = rgba[p * 4]; rgb[p * 3 + 1] = rgba[p * 4 + 1]; rgb[p * 3 + 2] = rgba[p * 4 + 2];
    }
    forms.push({ colourType: 2, bpp: 3, samples: rgb, plte: null, trns: null, overhead: 0, bruteOk: true });
  } else if (alphaBinary && info.transparentColours === 1) {
    // Exactly one fully transparent colour, everything else opaque: RGB + tRNS.
    let key = -1;
    for (const [k] of colourIndex) if (((k >>> 24) & 255) === 0) { key = k; break; }
    if (key >= 0) {
      const rgb = new Uint8Array(npix * 3);
      for (let p = 0; p < npix; p++) {
        rgb[p * 3] = rgba[p * 4]; rgb[p * 3 + 1] = rgba[p * 4 + 1]; rgb[p * 3 + 2] = rgba[p * 4 + 2];
      }
      const trns = new Uint8Array(6);
      const dv = new DataView(trns.buffer);
      dv.setUint16(0, key & 255);
      dv.setUint16(2, (key >> 8) & 255);
      dv.setUint16(4, (key >> 16) & 255);
      forms.push({ colourType: 2, bpp: 3, samples: rgb, plte: null, trns, overhead: trns.length + 12, bruteOk: true });
    }
  }

  // The RGBA form only earns its keep when no cheaper channel form can hold the image: with an
  // opaque alpha (or a grey image) the extra alpha byte stream never pays for itself.
  const hasChannelForm = forms.some((f) => f.colourType !== 3);
  forms.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null, overhead: 0, bruteOk: true, light: hasChannelForm && info.allOpaque });
  return forms;
}

/* ------------------------------------------------------------------ Candidate funnel */

const Z6 = { level: 6 };
function encodeInstance(rgba, width, height) {
  const info = analyse(rgba, width * height);
  const forms = buildForms(rgba, width, height, info);
  const screened = []; // {form, data, size, stream}
  const consider = (form, data) => {
    const z = deflateSync(data, Z6);
    screened.push({ form, data, size: z.length + form.overhead, stream: new Uint8Array(z) });
  };
  for (const form of forms) {
    // Channel forms are screened under the fixed filters plus the two adaptive ones:
    // filter 0 (none) looks naive but wins outright on smooth alpha imagery, where filtering
    // destroys the byte-level repetition the compressor feeds on. Wide forms skip Sub and
    // Average: on multi-byte pixels they trail the best screen by 15% or more, far beyond
    // what any downstream parse could recover.
    const strategies = form.colourType === 3 ? [0, 'minsum'] : form.light ? ['pairs'] : form.bpp >= 3 ? [0, 2, 4, 'minsum', 'pairs'] : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
    for (const s of strategies) consider(form, filteredData(form.samples, width, height, form.bpp, s));
  }
  // Brute-force filtering for the two best-screened forms and for every palette order
  // (palette rows are narrow, so weighing them is cheap, and each order's index geometry
  // makes a different set of rows predictable).
  screened.sort((a, b) => a.size - b.size);
  const bruteForms = new Set();
  for (const c of screened.slice(0, 2)) if (c.form.bruteOk) bruteForms.add(c.form);
  for (const form of forms) if (form.colourType === 3 && form.bruteOk) bruteForms.add(form);
  for (const form of bruteForms) consider(form, filteredData(form.samples, width, height, form.bpp, 'brute'));
  screened.sort((a, b) => a.size - b.size);

  // The plain level-6 stream of the best candidate is the fallback. The cost-optimal deflate
  // then runs on the best candidate, and on the runner-up too when its screen size is within
  // 3%: the cheap screen does not always predict which data the optimal parser likes most.
  let best = { form: screened[0].form, stream: screened[0].stream };
  const optCandidates = [screened[0]];
  if (screened.length > 1 && screened[1].size <= screened[0].size * 1.03) optCandidates.push(screened[1]);
  for (let ci = 0; ci < optCandidates.length; ci++) {
    const cand = optCandidates[ci];
    const opt = optDeflate(cand.data, ci === 0 ? 3 : 2, 128);
    if (opt.length + cand.form.overhead < best.stream.length + best.form.overhead) {
      best = { form: cand.form, stream: opt };
    }
    // On small data, zlib's level-9 filtered modes are cheap extra candidates: its parser
    // occasionally beats the optimal parse on palette-index streams.
    if (ci === 0 && cand.data.length <= 1_500_000) {
      for (const opts of [{ level: 9, strategy: constants.Z_FILTERED }, { level: 9, strategy: constants.Z_FILTERED, memLevel: 9 }]) {
        const z = deflateSync(cand.data, opts);
        if (z.length + cand.form.overhead < best.stream.length + best.form.overhead) {
          best = { form: cand.form, stream: new Uint8Array(z) };
        }
      }
    }
  }
  return writePng(width, height, best.form.colourType, best.form.plte, best.form.trns, best.stream);
}

/* ------------------------------------------------------------------ Main */

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT_DIR).sort()) {
  const { width, height, rgba } = decodeStoredPng(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const png = encodeInstance(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}

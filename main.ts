// png-squeeze-01: squeeze screenshots into the smallest PNG, losslessly.
//
// One program answers all 8 instances of a set (1280x720 RGBA screenshots).
// For each image it:
//   - decodes the stored PNG,
//   - screens colour forms (palette by count/luminance, grey, grey+alpha, RGB,
//     RGBA, and grey/RGB with a tRNS key) and per-row filters (all five fixed
//     filters, minimum-sum and fewest-pairs, plus brute-force-by-zlib-cost for
//     grey forms), weighing each by zlib level 6 plus its PLTE/tRNS chunks,
//   - re-encodes the winner with a custom optimal-ish deflate (lazy longest
//     match, hash chains of 4096, word-at-a-time extension, per-block optimal
//     Huffman) and with several Node zlib settings, keeping the smallest.
//
// Pure Node 22 stdlib, deterministic (no clock, no randomness, no env reads
// beyond MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR).
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------- PNG codec (decoder + chunk writer) ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) { const end = Math.min(bytes.length, i + 5552); for (; i < end; i++) { a += bytes[i]; b += a; } a %= 65521; b %= 65521; }
  return ((b << 16) | a) >>> 0;
}
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height); d[8] = 8; d[9] = colourType;
  return d;
}
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
interface Decoded { ok: true; width: number; height: number; rgba: Uint8Array }
function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header: any = null, palette: Uint8Array | null = null, trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0); }
    else if (ft === 2) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0); }
    else if (ft === 3) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1); }
    else { for (let i = 0; i < stride; i++) { const a = i >= bpp ? samples[o + i - bpp] : 0; const b = y > 0 ? samples[p + i] : 0; const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0; samples[o + i] = raw[src + i] + paeth(a, b, c); } }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  } else {
    const entries = palette!.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) { lut[e * 4] = palette![e * 3]; lut[e * 4 + 1] = palette![e * 3 + 1]; lut[e * 4 + 2] = palette![e * 3 + 2]; lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255; }
    for (let i = 0, d = 0; i < n; i++, d += 4) { const e = samples[i]; rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3]; }
  }
  return { ok: true, width, height, rgba };
}

// ---------- image analysis + forms ----------
interface Colour { rgba: number[]; word: number; count: number }
function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i], k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c)! };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
interface Form { colourType: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null }
function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => { plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2]; if (c.rgba[3] !== 255) transparent = i + 1; });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number, trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- PNG filters ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); }
  else if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); }
  else if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); }
  else { for (let i = 0; i < n; i++) { const a = i >= bpp ? cur[i - bpp] : 0; const b = prev === null ? 0 : prev[i]; const c = prev !== null && i >= bpp ? prev[i - bpp] : 0; out[i] = cur[i] - paeth(a, b, c); } }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) { const pair = (row[i - 1] << 8) | row[i]; if (seen[pair] !== stamp) { seen[pair] = stamp; n++; } }
  return n;
}
// Build every filter candidate for a form in one pass over the five trial
// rows per scanline. Candidates: fixed 0..4, 'minsum', 'pairs', and (grey
// forms only) 'brute' — each trial row compressed by zlib level 4 after the
// previous 32 KiB, smallest kept.
function candidates(form: Form, width: number, height: number): { name: string; data: Uint8Array }[] {
  const stride = width * form.bpp;
  const size = height * (stride + 1);
  const names = form.colourType === 3 ? ['fixed0', 'minsum'] : ['fixed0', 'fixed1', 'fixed2', 'fixed3', 'fixed4', 'minsum', 'pairs'];
  const bufs = new Map<string, Uint8Array>();
  for (const n of names) bufs.set(n, new Uint8Array(size));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const brute = form.bpp === 1 && form.colourType !== 3;
  let bruteBuf: Uint8Array | null = null;
  if (brute) bruteBuf = new Uint8Array(size);
  for (let y = 0; y < height; y++) {
    const cur = form.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : form.samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, form.bpp, trial[t]);
    // fixed filters
    for (let t = 0; t < 5; t++) {
      const b = bufs.get('fixed' + t);
      if (b) { b[at] = t; b.set(trial[t], at + 1); }
    }
    // minsum
    let bestT = 0, bestS = Infinity;
    for (let t = 0; t < 5; t++) { const s = signedSum(trial[t]); if (s < bestS) { bestS = s; bestT = t; } }
    { const b = bufs.get('minsum')!; b[at] = bestT; b.set(trial[bestT], at + 1); }
    // pairs (channel forms only)
    const pairsBuf = bufs.get('pairs');
    if (pairsBuf) {
      let bestP = 0, bestN = Infinity;
      for (let t = 0; t < 5; t++) { const s = pairsOf(trial[t], seen, ++stamp); if (s < bestN) { bestN = s; bestP = t; } }
      pairsBuf[at] = bestP; pairsBuf.set(trial[bestP], at + 1);
    }
    // brute (grey only): zlib level 4 cost of each trial row after 32 KiB context
    if (brute && bruteBuf) {
      const before = bruteBuf.subarray(Math.max(0, at - 32768), at);
      let bt = 0, bb = Infinity;
      const rowBuf = new Uint8Array(stride + 1);
      for (let t = 0; t < 5; t++) {
        rowBuf[0] = t; rowBuf.set(trial[t], 1);
        const c = deflateSync(rowBuf, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
        if (c < bb) { bb = c; bt = t; }
      }
      bruteBuf[at] = bt; bruteBuf.set(trial[bt], at + 1);
    }
  }
  const out: { name: string; data: Uint8Array }[] = [];
  for (const n of names) out.push({ name: n, data: bufs.get(n)! });
  if (bruteBuf) out.push({ name: 'brute', data: bruteBuf });
  return out;
}

// ---------- custom deflate: lazy longest match + optimal Huffman ----------
// (see work notes: chain 4096, word-at-a-time extension, end-byte pruning)
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSym(len: number): number { for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return s; return 0; }
function distSym(d: number): number { for (let s = 29; s >= 0; s--) if (d >= DIST_BASE[s]) return s; return 0; }
function treeDepths(freq: Uint32Array): { depths: Uint8Array; syms: number[] } {
  const n = freq.length; const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return { depths: new Uint8Array(n), syms };
  if (syms.length === 1) return { depths: new Uint8Array(n), syms };
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const q1 = syms.map((s) => ({ f: freq[s], d: 0, sym: s, left: null as any, right: null as any }));
  const q2: any[] = [];
  let i1 = 0, i2 = 0;
  const take = (): any => {
    const a = i1 < q1.length ? q1[i1] : null, b = i2 < q2.length ? q2[i2] : null;
    if (!a) { i2++; return b; } if (!b) { i1++; return a; }
    if (b.f < a.f || (b.f === a.f && b.d < a.d)) { i2++; return b; } i1++; return a;
  };
  while ((q1.length - i1) + (q2.length - i2) > 1) { const a = take(), b = take(); q2.push({ f: a.f + b.f, d: Math.max(a.d, b.d) + 1, sym: -1, left: a, right: b }); }
  const root = (q1.length - i1) ? q1[i1] : q2[i2];
  const depths = new Uint8Array(n);
  const walk = (node: any, dep: number): void => { if (node.sym >= 0) { depths[node.sym] = dep; return; } walk(node.left, dep + 1); walk(node.right, dep + 1); };
  walk(root, 0);
  return { depths, syms };
}
function buildLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length; const lens = new Uint8Array(n);
  let { depths, syms } = treeDepths(freq);
  let max = 0; for (const s of syms) max = Math.max(max, depths[s]);
  if (max > maxBits) {
    let done = false;
    for (const c of [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576]) {
      const f2 = new Uint32Array(n);
      for (let i = 0; i < n; i++) if (freq[i] > 0) f2[i] = freq[i] + c;
      const r = treeDepths(f2);
      let m2 = 0; for (const s of r.syms) m2 = Math.max(m2, r.depths[s]);
      if (m2 <= maxBits) { depths = r.depths; syms = r.syms; done = true; break; }
    }
    if (!done) {
      const L = Math.ceil(Math.log2(Math.max(2, syms.length)));
      const k = (1 << L) - syms.length;
      const sorted = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
      sorted.forEach((s, i) => { lens[s] = i < k ? L - 1 : L; });
      return lens;
    }
  }
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  for (const s of syms) lens[s] = depths[s];
  return lens;
}
function canonicalCodes(lens: Uint8Array): Uint32Array {
  const n = lens.length; const codes = new Uint32Array(n); const bl = new Array(16).fill(0);
  for (let i = 0; i < n; i++) if (lens[i]) bl[lens[i]]++;
  let code = 0; const next = new Array(16).fill(0);
  for (let b = 1; b <= 15; b++) { code = (code + (bl[b - 1] || 0)) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) if (lens[i]) { codes[i] = next[lens[i]]++; }
  return codes;
}
class BitWriter {
  bytes: number[] = []; acc = 0; nbits = 0;
  write(code: number, len: number): void { this.acc |= (code << this.nbits); this.nbits += len; while (this.nbits >= 8) { this.bytes.push(this.acc & 255); this.acc >>>= 8; this.nbits -= 8; } }
  writeRev(code: number, len: number): void { let rev = 0; for (let i = 0; i < len; i++) { rev = (rev << 1) | ((code >> i) & 1); } this.write(rev, len); }
  flush(): void { if (this.nbits > 0) { this.bytes.push(this.acc & 255); this.acc = 0; this.nbits = 0; } }
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const FIXED_LIT = new Uint16Array(286);
for (let i = 0; i < 286; i++) FIXED_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
function deflateOpt(data: Uint8Array): Uint8Array {
  const BLOCK = 262144, MAXCHAIN = 8192, n = data.length;
  const HSIZE = 1 << 15;
  const head = new Int32Array(HSIZE).fill(-1), prev = new Int32Array(n).fill(-1);
  const hashAt = (i: number): number => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HSIZE - 1));
  const u32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
  const pref = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) pref[i + 1] = pref[i] + FIXED_LIT[data[i]];
  const matchCost = (len: number, dist: number): number => { const ls = lenSym(len), ds = distSym(dist); return FIXED_LIT[257 + ls] + LEN_EXTRA[ls] + 5 + DIST_EXTRA[ds]; };
  function findMatch(pos: number, end: number, minLen: number): { len: number; dist: number } | null {
    if (pos + 3 > end) return null;
    const h = hashAt(pos);
    let cand = head[h], chain = 0, bestLen = minLen || 2, bestDist = 0, found = false;
    while (cand >= 0 && chain < MAXCHAIN) {
      const dist = pos - cand; if (dist > 32768) break;
      if (data[cand] === data[pos] && data[cand + 1] === data[pos + 1] && data[cand + 2] === data[pos + 2]) {
        if (bestLen > 3 && (pos + bestLen >= end || data[cand + bestLen] !== data[pos + bestLen] || data[cand + bestLen - 1] !== data[pos + bestLen - 1])) { cand = prev[cand]; chain++; continue; }
        let len = 3; const maxLen = Math.min(258, end - pos);
        if (((pos - cand) & 3) === 0) {
          while (len < maxLen && ((pos + len) & 3) !== 0 && data[cand + len] === data[pos + len]) len++;
          while (len + 4 <= maxLen && u32[(cand + len) >>> 2] === u32[(pos + len) >>> 2]) len += 4;
        }
        while (len < maxLen && data[cand + len] === data[pos + len]) len++;
        if (len > bestLen) { bestLen = len; bestDist = dist; found = true; if (len >= 258) break; }
      }
      cand = prev[cand]; chain++;
    }
    return found && bestLen >= 3 ? { len: bestLen, dist: bestDist } : null;
  }
  const insert = (i: number): void => { if (i + 2 < n) { const h = hashAt(i); prev[i] = head[h]; head[h] = i; } };
  const blocks: { toks: ({ lit: number } | { len: number; dist: number })[] }[] = [];
  for (let bs = 0; bs < n; bs += BLOCK) {
    const be = Math.min(n, bs + BLOCK);
    const toks: ({ lit: number } | { len: number; dist: number })[] = [];
    let pos = bs;
    while (pos < be) {
      const m = findMatch(pos, be, 2);
      if (m && matchCost(m.len, m.dist) < pref[pos + m.len] - pref[pos]) {
        const m2 = m.len >= 32 ? null : findMatch(pos + 1, be, m.len);
        if (m2) { toks.push({ lit: data[pos] }); insert(pos); pos++; continue; }
        toks.push({ len: m.len, dist: m.dist });
        const upto = Math.min(pos + m.len, be);
        for (let i = pos; i < upto; i++) insert(i);
        pos += m.len;
      } else { toks.push({ lit: data[pos] }); insert(pos); pos++; }
    }
    blocks.push({ toks });
  }
  const w = new BitWriter();
  blocks.forEach((blk, bi) => {
    const lf = new Uint32Array(286), df = new Uint32Array(30);
    for (const t of blk.toks) { if ('lit' in t) lf[t.lit]++; else { lf[257 + lenSym(t.len)]++; df[distSym(t.dist)]++; } }
    lf[256] = 1;
    const ll = buildLengths(lf, 15), dl = buildLengths(df, 15);
    const isLast = bi === blocks.length - 1;
    w.write(isLast ? 1 : 0, 1); w.write(2, 2);
    let hlit = 286; while (hlit > 257 && ll[hlit - 1] === 0) hlit--;
    let hdist = 30; while (hdist > 1 && dl[hdist - 1] === 0) hdist--;
    const seq: number[] = [];
    for (let i = 0; i < hlit; i++) seq.push(ll[i]);
    for (let i = 0; i < hdist; i++) seq.push(dl[i]);
    const clSyms: { s: number; e?: number; eb?: number }[] = [];
    let i = 0;
    while (i < seq.length) {
      const v = seq[i]; let run = 1; while (i + run < seq.length && seq[i + run] === v) run++;
      if (v === 0) { let r = run; while (r >= 11) { const c = Math.min(r, 138); clSyms.push({ s: 18, e: c - 11, eb: 7 }); r -= c; } if (r >= 3) { clSyms.push({ s: 17, e: r - 3, eb: 3 }); r = 0; } while (r > 0) { clSyms.push({ s: 0 }); r--; } }
      else { clSyms.push({ s: v }); let r = run - 1; while (r >= 3) { const c = Math.min(r, 6); clSyms.push({ s: 16, e: c - 3, eb: 2 }); r -= c; } while (r > 0) { clSyms.push({ s: v }); r--; } }
      i += run;
    }
    const clf = new Uint32Array(19);
    for (const c of clSyms) clf[c.s]++;
    const cll = buildLengths(clf, 7), clc = canonicalCodes(cll);
    let hclen = 19; while (hclen > 4 && cll[CL_ORDER[hclen - 1]] === 0) hclen--;
    w.write(hlit - 257, 5); w.write(hdist - 1, 5); w.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.write(cll[CL_ORDER[k]], 3);
    for (const c of clSyms) { w.writeRev(clc[c.s], cll[c.s]); if (c.eb) w.write(c.e!, c.eb); }
    const lc = canonicalCodes(ll), dc = canonicalCodes(dl);
    for (const t of blk.toks) {
      if ('lit' in t) { w.writeRev(lc[t.lit], ll[t.lit]); }
      else {
        const ls = lenSym(t.len); w.writeRev(lc[257 + ls], ll[257 + ls]);
        if (LEN_EXTRA[ls]) w.write(t.len - LEN_BASE[ls], LEN_EXTRA[ls]);
        const ds = distSym(t.dist); w.writeRev(dc[ds], dl[ds]);
        if (DIST_EXTRA[ds]) w.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.writeRev(lc[256], ll[256]);
  });
  w.flush();
  const raw = new Uint8Array(w.bytes);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c; out.set(raw, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler32(data));
  return out;
}

// ---------- per-image pipeline ----------
function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const form of forms) {
    const chunkBytes = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    // palette by count is tried unfiltered only (as in the scale screen)
    const cands = candidates(form, width, height);
    for (const cand of cands) {
      if (form.colourType === 3 && cand.name !== 'fixed0' && cand.name !== 'minsum') continue;
      const z = deflateSync(cand.data, { level: 6, memLevel: 8 });
      const bytes = z.length + chunkBytes;
      if (best === null || bytes < best.bytes) best = { form, data: cand.data, bytes };
    }
  }
  const form = best!.form, data = best!.data;
  const chunkBytes = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
  // Final encodings of the winner; keep the smallest stream.
  let bestStream: Uint8Array | null = null;
  let bestLen = Infinity;
  const consider = (s: Uint8Array): void => { if (s.length < bestLen) { bestLen = s.length; bestStream = s; } };
  consider(deflateOpt(data));
  consider(deflateSync(data, { level: 9, memLevel: 8 }));
  consider(deflateSync(data, { level: 9, memLevel: 9 }));
  consider(deflateSync(data, { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }));
  consider(deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }));
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', bestStream!]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}

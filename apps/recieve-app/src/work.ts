/**
 * The browser's half of the abuse shield: when the server asks, find a number
 * whose SHA-256 with the challenge starts with enough zero bits. Only asked of
 * networks that have been failing, or during an attack.
 *
 * A small SHA-256 of its own rather than the browser's: the start of every
 * attempt is the same, so it is hashed once and only the end is hashed per
 * try, about ten times faster than one browser call per try. It runs in short
 * slices so the page stays responsive.
 */
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const W = new Uint32Array(64);

/** One SHA-256 block (64 bytes of `b` from `at`) into `h`. */
function block(h: Uint32Array, b: Uint8Array, at: number): void {
  for (let i = 0; i < 16; i++) W[i] = (b[at + 4 * i]! << 24) | (b[at + 4 * i + 1]! << 16) | (b[at + 4 * i + 2]! << 8) | b[at + 4 * i + 3]!;
  for (let i = 16; i < 64; i++) {
    const x = W[i - 15]!;
    const y = W[i - 2]!;
    W[i] = (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) + W[i - 7]! + (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)) + W[i - 16]!;
  }
  let a = h[0]!, bb = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, k = h[7]!;
  for (let i = 0; i < 64; i++) {
    const t1 = (k + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i]! + W[i]!) | 0;
    const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
    k = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = bb;
    bb = a;
    a = (t1 + t2) | 0;
  }
  h[0] = (h[0]! + a) | 0;
  h[1] = (h[1]! + bb) | 0;
  h[2] = (h[2]! + c) | 0;
  h[3] = (h[3]! + d) | 0;
  h[4] = (h[4]! + e) | 0;
  h[5] = (h[5]! + f) | 0;
  h[6] = (h[6]! + g) | 0;
  h[7] = (h[7]! + k) | 0;
}

/** Tries `${challenge}:${n}` for n in [from, to); the first that has `bits` zero bits, or -1. */
export function search(challenge: string, bits: number, from: number, to: number): number {
  const prefix = new TextEncoder().encode(`${challenge}:`);
  const full = prefix.length - (prefix.length % 64);
  const mid = new Uint32Array(IV);
  for (let at = 0; at < full; at += 64) block(mid, prefix, at);
  const rest = prefix.length - full;
  const buf = new Uint8Array(128);
  const h = new Uint32Array(8);
  for (let n = from; n < to; n++) {
    buf.fill(0);
    buf.set(prefix.subarray(full), 0);
    const digits = String(n);
    for (let i = 0; i < digits.length; i++) buf[rest + i] = digits.charCodeAt(i);
    const len = rest + digits.length;
    buf[len] = 0x80;
    const blocks = len + 9 <= 64 ? 1 : 2;
    const bitLen = (prefix.length + digits.length) * 8;
    const end = blocks * 64;
    buf[end - 4] = bitLen >>> 24;
    buf[end - 3] = bitLen >>> 16;
    buf[end - 2] = bitLen >>> 8;
    buf[end - 1] = bitLen;
    h.set(mid);
    block(h, buf, 0);
    if (blocks === 2) block(h, buf, 64);
    const zeros = h[0] === 0 ? 32 + Math.clz32(h[1]!) : Math.clz32(h[0]!);
    if (zeros >= bits) return n;
  }
  return -1;
}

export async function solveWork(challenge: string, bits: number): Promise<string> {
  const slice = 50_000;
  for (let from = 0; ; from += slice) {
    const hit = search(challenge, bits, from, from + slice);
    if (hit >= 0) return String(hit);
    await new Promise((r) => setTimeout(r, 0));
  }
}

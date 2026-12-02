/**
 * Address validation and comparison. A mistyped or swapped payout address
 * loses money for good, so every family is checked with its own checksum,
 * and look-alike addresses (the "address poisoning" pattern) are detected.
 */
import { createHash } from "node:crypto";
import { keccak_256 } from "@noble/hashes/sha3";
import { chain, type ChainId } from "./catalog.js";

/* ---------- EVM ---------- */

const HEX40 = /^0x[0-9a-fA-F]{40}$/;

export function toChecksumAddress(address: string): string {
  if (!HEX40.test(address)) throw new RangeError("not an EVM address");
  const lower = address.slice(2).toLowerCase();
  const hash = Buffer.from(keccak_256(new TextEncoder().encode(lower))).toString("hex");
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    const c = lower[i] as string;
    out += parseInt(hash[i] as string, 16) >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

/**
 * Valid EVM address. Mixed case must match the EIP-55 checksum. All lower or
 * all upper case carries no checksum and is accepted only when `strict` is
 * false (for addresses read from chain data, not typed by a person).
 */
export function isEvmAddress(address: string, strict = true): boolean {
  if (!HEX40.test(address)) return false;
  const body = address.slice(2);
  // No letters means no case to carry a checksum: valid as written (EIP-55).
  if (!/[a-fA-F]/.test(body)) return true;
  const unchecked = body === body.toLowerCase() || body === body.toUpperCase();
  if (unchecked) return !strict;
  return toChecksumAddress(address) === address;
}

/* ---------- base58 and base58check ---------- */

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Decode(text: string): Uint8Array | null {
  if (text.length === 0) return null;
  let n = 0n;
  for (const ch of text) {
    const v = B58.indexOf(ch);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of text) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

const sha256 = (b: Uint8Array): Buffer => createHash("sha256").update(b).digest();

/** Payload of a base58check string (version byte included), or null if the checksum fails. */
function base58Check(text: string): Uint8Array | null {
  const raw = base58Decode(text);
  if (!raw || raw.length < 5) return null;
  const payload = raw.subarray(0, raw.length - 4);
  const check = sha256(sha256(payload)).subarray(0, 4);
  return Buffer.compare(check, Buffer.from(raw.subarray(raw.length - 4))) === 0 ? payload : null;
}

/* ---------- Tron ---------- */

/** Tron address: base58check, 0x41 prefix, 20-byte body. */
export function isTronAddress(address: string): boolean {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return false;
  const p = base58Check(address);
  return !!p && p.length === 21 && p[0] === 0x41;
}

/* ---------- Solana ---------- */

/**
 * Solana address: base58 for exactly 32 bytes. There is no checksum, so a
 * typo can still decode; a merchant's Solana payout address is confirmed
 * with a small test transfer before it can receive funds (settlement.ts).
 */
export function isSolanaAddress(address: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return false;
  const raw = base58Decode(address);
  return !!raw && raw.length === 32;
}

/* ---------- Bech32 / Bech32m (BIP-173, BIP-350) ---------- */

const BECH = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

function polymod(values: number[]): number {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= G[i] as number;
  }
  return chk >>> 0;
}

const hrpExpand = (hrp: string): number[] => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function convertBits(data: number[], from: number, to: number): number[] | null {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxv = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) return null;
  return out;
}

/** Decodes a segwit address for `hrp`. Returns the witness version and program, or null. */
export function decodeSegwit(hrp: string, address: string): { version: number; program: number[] } | null {
  if (address.length > 90 || (address !== address.toLowerCase() && address !== address.toUpperCase())) return null;
  const a = address.toLowerCase();
  const sep = a.lastIndexOf("1");
  if (sep < 1 || sep + 7 > a.length || a.slice(0, sep) !== hrp) return null;
  const data: number[] = [];
  for (const ch of a.slice(sep + 1)) {
    const v = BECH.indexOf(ch);
    if (v < 0) return null;
    data.push(v);
  }
  const check = polymod([...hrpExpand(hrp), ...data]);
  const version = data[0] as number;
  // v0 uses bech32, v1+ uses bech32m. A v1 address with the old checksum is invalid.
  if (check !== (version === 0 ? BECH32_CONST : BECH32M_CONST)) return null;
  if (version > 16) return null;
  const program = convertBits(data.slice(1, -6), 5, 8);
  if (!program || program.length < 2 || program.length > 40) return null;
  if (version === 0 && program.length !== 20 && program.length !== 32) return null;
  return { version, program };
}

/* ---------- Bitcoin family ---------- */

const UTXO_RULES: Record<"bitcoin" | "litecoin" | "dogecoin", { hrp?: string; versions: number[] }> = {
  bitcoin: { hrp: "bc", versions: [0x00, 0x05] }, // 1..., 3...
  litecoin: { hrp: "ltc", versions: [0x30, 0x32, 0x05] }, // L..., M..., legacy 3...
  dogecoin: { versions: [0x1e, 0x16] }, // D..., A.../9...
};

export function isUtxoAddress(chainId: "bitcoin" | "litecoin" | "dogecoin", address: string): boolean {
  const rules = UTXO_RULES[chainId];
  if (rules.hrp && address.toLowerCase().startsWith(`${rules.hrp}1`)) return decodeSegwit(rules.hrp, address) !== null;
  const p = base58Check(address);
  return !!p && p.length === 21 && rules.versions.includes(p[0] as number);
}

/* ---------- per chain ---------- */

export function isValidAddress(chainId: ChainId, address: string, strictEvm = true): boolean {
  switch (chain(chainId).family) {
    case "evm":
      return isEvmAddress(address, strictEvm);
    case "tron":
      return isTronAddress(address);
    case "solana":
      return isSolanaAddress(address);
    case "utxo":
      return isUtxoAddress(chainId as "bitcoin" | "litecoin" | "dogecoin", address);
  }
}

const ZERO_EVM = "0x0000000000000000000000000000000000000000";

/** Address a merchant may be paid at. Rejects the zero address and unchecked EVM case. */
export function isValidPayoutAddress(chainId: ChainId, address: string): boolean {
  if (!isValidAddress(chainId, address, true)) return false;
  return !(chain(chainId).family === "evm" && address.toLowerCase() === ZERO_EVM);
}

/** Canonical form for storing and comparing. */
export function normalizeAddress(chainId: ChainId, address: string): string {
  const fam = chain(chainId).family;
  if (fam === "evm") return toChecksumAddress(address);
  if (fam === "utxo" && /^(bc|ltc)1/i.test(address)) return address.toLowerCase();
  return address;
}

export function sameAddress(chainId: ChainId, a: string, b: string): boolean {
  return normalizeForCompare(chainId, a) === normalizeForCompare(chainId, b);
}

function normalizeForCompare(chainId: ChainId, a: string): string {
  const fam = chain(chainId).family;
  if (fam === "evm") return a.toLowerCase();
  if (fam === "utxo" && /^(bc|ltc)1/i.test(a)) return a.toLowerCase();
  return a;
}

/* ---------- look-alikes ---------- */

/**
 * True when two different addresses share the same leading and trailing
 * characters. Address poisoning and clipboard malware rely on people checking
 * only the ends of an address, so a look-alike of a trusted address is
 * treated as hostile.
 */
export function isLookalike(chainId: ChainId, a: string, b: string, edge = 4): boolean {
  if (sameAddress(chainId, a, b)) return false;
  const x = significant(chainId, a);
  const y = significant(chainId, b);
  return x.slice(0, edge) === y.slice(0, edge) && x.slice(-edge) === y.slice(-edge);
}

/** The part of an address that varies: drops the prefix every address on the chain shares. */
function significant(chainId: ChainId, a: string): string {
  const n = normalizeForCompare(chainId, a);
  switch (chain(chainId).family) {
    case "evm":
      return n.slice(2); // 0x
    case "tron":
      return n.slice(1); // T
    case "utxo":
      return n.replace(/^(bc|ltc)1./, ""); // hrp, separator, witness version
    default:
      return n;
  }
}

/** Splits an address into groups of four for display, so it can be read and compared in full. */
export function chunkAddress(address: string, size = 4): string[] {
  const out: string[] = [];
  for (let i = 0; i < address.length; i += size) out.push(address.slice(i, i + size));
  return out;
}

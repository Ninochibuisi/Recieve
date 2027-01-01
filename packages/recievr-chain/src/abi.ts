/** Just enough ABI encoding for the calls Recievr makes. */
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

export function selector(signature: string): string {
  return bytesToHex(keccak_256(utf8ToBytes(signature))).slice(0, 8);
}

const word = (hex: string) => hex.padStart(64, "0");

export function encAddress(a: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new RangeError(`not an address: ${a}`);
  return word(a.slice(2).toLowerCase());
}

export function encUint(n: bigint): string {
  if (n < 0n || n >= 2n ** 256n) throw new RangeError("uint out of range");
  return word(n.toString(16));
}

export function call(signature: string, ...words: string[]): string {
  return `0x${selector(signature)}${words.join("")}`;
}

export function words(result: string): string[] {
  const hex = result.replace(/^0x/, "");
  if (hex.length % 64 !== 0) throw new RangeError("result is not whole words");
  const out: string[] = [];
  for (let i = 0; i < hex.length; i += 64) out.push(hex.slice(i, i + 64));
  return out;
}

export const decUint = (w: string): bigint => BigInt(`0x${w}`);

export function decInt(w: string): bigint {
  const v = BigInt(`0x${w}`);
  return v >= 2n ** 255n ? v - 2n ** 256n : v;
}

/** A single dynamic `string` return value. */
export function decString(result: string): string {
  const w = words(result);
  const offset = Number(decUint(w[0] ?? "0")) / 32;
  const len = Number(decUint(w[offset] ?? "0"));
  if (len > 256) throw new RangeError("string too long");
  const hex = w.slice(offset + 1).join("").slice(0, len * 2);
  return Buffer.from(hex, "hex").toString("utf8");
}

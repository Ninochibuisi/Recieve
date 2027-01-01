/**
 * The working key, made on this device and never sent anywhere. It's locked with the partner's own password, together
 * with their app key and the accounts they said are theirs. It can't withdraw: the most it can do is what the partner's
 * wallet allowed it.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import type { Account } from "@recievr/local/match";

export type Secrets = { apiKey: string; key: string; accounts: Account[] };
const AT = "recievr.partner";
const ROUNDS = 600_000;
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const un64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function lockFor(password: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ROUNDS }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export const hasVault = () => localStorage.getItem(AT) !== null;
export const clearVault = () => localStorage.removeItem(AT);

export async function save(s: Secrets, password: string): Promise<void> {
  const [salt, iv] = [crypto.getRandomValues(new Uint8Array(16)), crypto.getRandomValues(new Uint8Array(12))];
  const box = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await lockFor(password, salt), new TextEncoder().encode(JSON.stringify(s)));
  localStorage.setItem(AT, JSON.stringify({ salt: b64(salt), iv: b64(iv), box: b64(new Uint8Array(box)) }));
}

/** Null when the password is wrong. */
export async function unlock(password: string): Promise<Secrets | null> {
  try {
    const v = JSON.parse(localStorage.getItem(AT) ?? "") as { salt: string; iv: string; box: string };
    const open = await crypto.subtle.decrypt({ name: "AES-GCM", iv: un64(v.iv) }, await lockFor(password, un64(v.salt)), un64(v.box));
    return JSON.parse(new TextDecoder().decode(open)) as Secrets;
  } catch {
    return null;
  }
}

export const newKey = () => bytesToHex(secp256k1.utils.randomSecretKey());
export const addressOf = (key: string) => `0x${bytesToHex(keccak_256(secp256k1.getPublicKey(hexToBytes(key), false).slice(1))).slice(24)}`;
export function sign(key: string, digest: string): string {
  const s = secp256k1.Signature.fromBytes(secp256k1.sign(hexToBytes(digest.slice(2)), hexToBytes(key), { prehash: false, format: "recovered" }), "recovered");
  return `0x${bytesToHex(s.toBytes("compact"))}${(27 + (s.recovery as number)).toString(16)}`;
}

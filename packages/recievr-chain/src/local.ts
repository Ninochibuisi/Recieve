/**
 * Talking to the local-payments contract (RecievrLocal): the hashes a partner signs, the calls, and what an order's
 * dollars are doing right now. Two providers must tell the same story before anything is believed.
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3";
import { CHAINS, toChecksumAddress, type ChainId } from "@recievr/core";
import { encAddress, encUint, selector } from "./abi.js";
import type { JsonRpc } from "./rpc.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));
const text = (s: string) => hex(keccak_256(new TextEncoder().encode(s)));
const word = (x: string, what: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(x)) throw new RangeError(`${what} must be 32 bytes`);
  return x.slice(2).toLowerCase();
};

export type LocalTerms = { ref: string; partner: string; merchant: string; amount: bigint; payBy: number; terms: string };
export type LocalContract = { chain: ChainId; address: string };

const ORDER = text("Order(bytes32 ref,address partner,address merchant,uint256 amount,uint256 payBy,bytes32 terms)");
const RECEIVED = text("Received(bytes32 order)");
const DOMAIN = text("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
const TUPLE = "(bytes32,address,address,uint256,uint256,bytes32)";

const encTerms = (o: LocalTerms) => `${word(o.ref, "reference")}${encAddress(o.partner)}${encAddress(o.merchant)}${encUint(o.amount)}${encUint(BigInt(o.payBy))}${word(o.terms, "terms")}`;

function typed(c: LocalContract, struct: string): string {
  const id = CHAINS[c.chain].evmChainId;
  if (!id) throw new RangeError(`${c.chain} has no contracts`);
  const domain = hex(keccak_256(bytes(`${DOMAIN}${text("Recievr Local")}${text("1")}${encUint(BigInt(id))}${encAddress(c.address)}`)));
  return `0x${hex(keccak_256(bytes(`1901${domain}${hex(keccak_256(bytes(struct)))}`)))}`;
}
/** What the partner signs to set dollars aside, and the order's name from then on. */
export const localOrderKey = (c: LocalContract, o: LocalTerms) => typed(c, `${ORDER}${encTerms(o)}`);
/** What the partner signs to say the customer's transfer arrived. */
export const localReceivedDigest = (c: LocalContract, key: string) => typed(c, `${RECEIVED}${word(key, "order")}`);

/** Who signed, or null for anything the contract would also refuse. */
export function recoverSigner(digest: string, sig: string): string | null {
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return null;
  const v = Number.parseInt(sig.slice(130), 16);
  if (v !== 27 && v !== 28) return null;
  try {
    const s = secp256k1.Signature.fromBytes(bytes(sig.slice(2, 130)), "compact");
    if (s.hasHighS()) return null;
    const pub = s.addRecoveryBit(v - 27).recoverPublicKey(bytes(digest)).toBytes(false);
    return toChecksumAddress(`0x${hex(keccak_256(pub.slice(1))).slice(24)}`);
  } catch {
    return null;
  }
}

function encSig(sig: string): string {
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new RangeError("not a signature");
  return `${encUint(65n)}${sig.slice(2).toLowerCase().padEnd(192, "0")}`;
}
export const encodeLocalReserve = (o: LocalTerms, sig: string) => `0x${selector(`reserve(${TUPLE},bytes)`)}${encTerms(o)}${encUint(224n)}${encSig(sig)}`;
export const encodeLocalConfirm = (key: string, sig: string) => `0x${selector("confirm(bytes32,bytes)")}${word(key, "order")}${encUint(64n)}${encSig(sig)}`;
export const encodeLocalMark = (key: string) => `0x${selector("mark(bytes32)")}${word(key, "order")}`;
export const encodeLocalRelease = (key: string) => `0x${selector("release(bytes32)")}${word(key, "order")}`;

/** The resolver's decision. Only its group wallet can send this: never the desk, the signer or a server of ours. */
export const encodeLocalResolve = (key: string, toMerchant: boolean) => `0x${selector("resolve(bytes32,bool)")}${word(key, "order")}${encUint(toMerchant ? 1n : 0n)}`;

export type LocalState = "none" | "reserved" | "marked" | "paid" | "returned";
const STATES: LocalState[] = ["none", "reserved", "marked", "paid", "returned"];
export type LocalHeld = { state: LocalState; partner: string; merchant: string; amount: bigint; payBy: number; markedAt: number; ref: string };
export type LocalPartnerFunds = { signer: string; free: bigint; held: bigint; maxOrder: bigint; maxDay: bigint };

const words = (r: unknown, n: number): string[] => {
  if (typeof r !== "string" || !new RegExp(`^0x[0-9a-fA-F]{${64 * n}}$`).test(r)) throw new Error("the contract's answer isn't readable");
  return Array.from({ length: n }, (_, i) => r.slice(2 + 64 * i, 66 + 64 * i).toLowerCase());
};
const at = (w: string[], i: number) => w[i] as string;
const address = (w: string) => toChecksumAddress(`0x${w.slice(24)}`);

export const encodeLocalOrderRead = (key: string) => `0x${selector("orders(bytes32)")}${word(key, "order")}`;
export function decodeLocalOrder(r: unknown): LocalHeld {
  const w = words(r, 8);
  const state = STATES[Number(BigInt(`0x${at(w, 6)}`))];
  if (!state) throw new Error("the contract's answer isn't readable");
  return { state, partner: address(at(w, 0)), merchant: address(at(w, 1)), amount: BigInt(`0x${at(w, 2)}`), payBy: Number(BigInt(`0x${at(w, 4)}`)), markedAt: Number(BigInt(`0x${at(w, 5)}`)), ref: `0x${at(w, 7)}` };
}
export const encodeLocalPartnerRead = (partner: string) => `0x${selector("partners(address)")}${encAddress(partner)}`;
export function decodeLocalPartner(r: unknown): LocalPartnerFunds {
  const w = words(r, 7);
  const n = (i: number) => BigInt(`0x${at(w, i)}`);
  return { signer: address(at(w, 0)), free: n(1), held: n(2), maxOrder: n(3), maxDay: n(4) };
}

/** Reads the contract at a block deep enough to stay, from every provider given, and only answers when they agree. */
export class LocalReader {
  constructor(
    private readonly rpcs: readonly JsonRpc[],
    readonly contract: LocalContract,
    private readonly depth: number,
  ) {
    if (rpcs.length < 2) throw new RangeError("local payments need two independent providers");
  }
  private async read<T>(data: string, decode: (r: unknown) => T): Promise<T> {
    const heads = await Promise.all(this.rpcs.map(async (r) => Number(BigInt(await r.call<string>("eth_blockNumber", [])))));
    const block = Math.max(0, Math.min(...heads) - this.depth);
    const all = await Promise.all(this.rpcs.map((r) => r.call<string>("eth_call", [{ to: this.contract.address, data }, `0x${block.toString(16)}`])));
    if (all.some((x) => String(x).toLowerCase() !== String(all[0]).toLowerCase())) throw new Error("two providers disagree about this order");
    return decode(all[0]);
  }
  order(key: string) {
    return this.read(encodeLocalOrderRead(key), decodeLocalOrder);
  }
  partner(who: string) {
    return this.read(encodeLocalPartnerRead(who), decodeLocalPartner);
  }
}

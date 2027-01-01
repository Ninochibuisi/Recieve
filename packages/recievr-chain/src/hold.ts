/**
 * Talking to the protected-payments contract (RecievrHold): the calls each side makes, and what a payment's money is
 * doing now. Two providers must tell the same story before anything is believed.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { toChecksumAddress } from "@recievr/core";
import { decUint, encAddress, encUint, selector, words } from "./abi.js";
import type { JsonRpc } from "./rpc.js";

const b32 = (v: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new RangeError("not a 32-byte value");
  return v.slice(2).toLowerCase();
};
const one = (sig: string) => (key: string) => `0x${selector(`${sig}(bytes32)`)}${b32(key)}`;

/** One payer's payment for one checkout, as the contract names it. */
export const holdKey = (payer: string, ref: string) => `0x${bytesToHex(keccak_256(hexToBytes(encAddress(payer) + b32(ref))))}`;
export type HoldTerms = { ref: string; merchant: string; amount: bigint; sendBy: number; checkTime: number };
export const encodeHoldPay = (t: HoldTerms) => `0x${selector("pay(bytes32,address,uint256,uint256,uint256)")}${b32(t.ref)}${encAddress(t.merchant)}${encUint(t.amount)}${encUint(BigInt(t.sendBy))}${encUint(BigInt(t.checkTime))}`;
export const encodeHoldAccept = one("accept");
export const encodeHoldDispute = one("dispute");
export const encodeHoldSent = one("markSent");
export const encodeHoldRelease = one("release");
export const encodeHoldGiveBack = one("giveBack");
/** The resolver's decision. Only its group wallet can send this: never the desk, the signer or a server of ours. */
export const encodeHoldResolve = (key: string, toMerchant: bigint) => `0x${selector("resolve(bytes32,uint256)")}${b32(key)}${encUint(toMerchant)}`;

const STATES = ["none", "held", "sent", "disputed", "done"] as const;
export type HoldMoney = { state: (typeof STATES)[number]; payer: string; merchant: string; amount: bigint; sendBy: number; checkTime: number; clock: number; ref: string; /** Where the chain was when this was read. */ block: number };
export type HoldEnd = { merchant: bigint; fee: bigint; returned: bigint; txHash: string };

const address = (w: string) => toChecksumAddress(`0x${w.slice(24)}`);
export const encodeHoldRead = one("holds");
export function decodeHold(r: string, block: number): HoldMoney {
  const w = words(r);
  const n = (i: number) => Number(decUint(w[i] as string));
  const state = w.length === 8 ? STATES[n(6)] : undefined;
  if (!state) throw new Error("the contract's answer isn't readable");
  return { state, payer: address(w[0] as string), merchant: address(w[1] as string), amount: decUint(w[2] as string), sendBy: n(3), checkTime: n(4), clock: n(5), ref: `0x${w[7]}`, block };
}

const SETTLED = `0x${bytesToHex(keccak_256(new TextEncoder().encode("Settled(bytes32,bytes32,uint256,uint256,uint256)")))}`;
/** How much of the chain one question covers: what every provider allows. */
const SPAN = 2_000;
type Log = { address: string; topics: string[]; data: string; transactionHash: string };

export class HoldReader {
  constructor(
    private readonly rpcs: readonly JsonRpc[],
    readonly contract: string,
    private readonly depth: number,
  ) {
    if (rpcs.length < 2) throw new RangeError("protected payments need two independent providers");
  }

  async money(key: string): Promise<HoldMoney> {
    const heads = await Promise.all(this.rpcs.map(async (r) => Number(BigInt(await r.call<string>("eth_blockNumber", [])))));
    const block = Math.max(0, Math.min(...heads) - this.depth);
    const all = await Promise.all(this.rpcs.map((r) => r.call<string>("eth_call", [{ to: this.contract, data: encodeHoldRead(key) }, `0x${block.toString(16)}`])));
    return decodeHold(this.same(all.map((x) => String(x).toLowerCase())), block);
  }

  /** How it ended, looked for between the last time it was open and now. Null when it isn't in that stretch. */
  async end(key: string, from: number, to: number): Promise<HoldEnd | null> {
    for (let at = Math.max(0, from); at <= to; at += SPAN) {
      const filter = [{ address: this.contract, topics: [SETTLED, key.toLowerCase()], fromBlock: `0x${at.toString(16)}`, toBlock: `0x${Math.min(to, at + SPAN - 1).toString(16)}` }];
      const all = await Promise.all(this.rpcs.map(async (r) => JSON.stringify((await r.call<Log[]>("eth_getLogs", filter)).map((l) => [l.address, l.topics[0], l.topics[1], l.data, l.transactionHash].map((x) => String(x).toLowerCase())))));
      const [log] = JSON.parse(this.same(all)) as string[][];
      if (!log) continue;
      const w = words(log[3] as string);
      if (log[0] !== this.contract.toLowerCase() || log[1] !== SETTLED || log[2] !== key.toLowerCase() || w.length !== 3) throw new Error("the contract's answer isn't readable");
      return { merchant: decUint(w[0] as string), fee: decUint(w[1] as string), returned: decUint(w[2] as string), txHash: log[4] as string };
    }
    return null;
  }

  private same(all: string[]): string {
    if (all.some((x) => x !== all[0])) throw new Error("two providers disagree about this payment");
    return all[0] as string;
  }
}

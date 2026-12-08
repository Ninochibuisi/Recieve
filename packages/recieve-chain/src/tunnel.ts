/**
 * Talking to the tunnel contracts (packages/recieve-contracts): payments go
 * straight from the customer to the merchant, with Recieve's fixed 0.5% fee
 * split off on chain. Recieve never holds the money.
 *
 *  - Wallet payments: the customer's own transaction calls the router.
 *  - Address payments: each checkout gets a one-time forwarder address,
 *    worked out in advance from the factory and the checkout. Whatever
 *    arrives can only be pushed on to the merchant.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { CHAINS, NATIVE, findVerified, toChecksumAddress, type ChainId, type RouterPaidEvent, type Token } from "@recieve/core";
import { encAddress, encUint, selector } from "./abi.js";
import type { JsonRpc } from "./rpc.js";
import { WitnessGate, type WitnessOptions } from "./witness.js";
import { quoteExactIn } from "./uniswap.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));

/** What one forwarder address is for. */
export type Intent = { ref: string; merchant: string; token: string };

/** What one router payment pays. `amount` is what the merchant is owed before the fee. */
export type RouterPayment = { ref: string; merchant: string; token: string; amount: bigint; deadline: number };

function encRef(ref: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(ref)) throw new RangeError("reference must be 32 bytes");
  return ref.slice(2).toLowerCase();
}

const encIntent = (i: Intent) => `${encRef(i.ref)}${encAddress(i.merchant)}${encAddress(i.token)}`;
const encPayment = (p: RouterPayment) => `${encRef(p.ref)}${encAddress(p.merchant)}${encAddress(p.token)}${encUint(p.amount)}${encUint(BigInt(p.deadline))}`;

function encBytes(h: string): string {
  const raw = h.replace(/^0x/, "").toLowerCase();
  if (raw.length % 2 !== 0 || !/^[0-9a-f]*$/.test(raw)) throw new RangeError("not hex bytes");
  const len = raw.length / 2;
  return `${encUint(BigInt(len))}${raw.padEnd(Math.ceil(len / 32) * 64, "0")}`;
}

/** keccak256(abi.encode(intent)): the forwarder's salt and its stored check. */
export function intentHash(i: Intent): string {
  return `0x${hex(keccak_256(bytes(encIntent(i))))}`;
}

/** The forwarder implementation the factory created in its constructor (its first contract, nonce 1). */
export function forwarderImplementation(factory: string): string {
  const rlp = `d694${factory.slice(2).toLowerCase()}01`;
  return toChecksumAddress(`0x${hex(keccak_256(bytes(rlp))).slice(24)}`);
}

/** The one-time payment address for a checkout. Same result as the factory's addressOf. */
export function forwarderAddress(factory: string, i: Intent): string {
  const impl = forwarderImplementation(factory).slice(2).toLowerCase();
  const init = `3d602d80600a3d3981f3363d3d373d3d3d363d73${impl}5af43d82803e903d91602b57fd5bf3`;
  const codeHash = hex(keccak_256(bytes(init)));
  const h = hex(keccak_256(bytes(`ff${factory.slice(2).toLowerCase()}${intentHash(i).slice(2)}${codeHash}`)));
  return toChecksumAddress(`0x${h.slice(24)}`);
}

const INTENT = "(bytes32,address,address)";
const PAYMENT = "(bytes32,address,address,uint256,uint256)";

/** factory.flush(intent): anyone may call it; the money can only reach the merchant. */
export const encodeFlush = (i: Intent) => `0x${selector(`flush(${INTENT})`)}${encIntent(i)}`;

/** factory.flushSwap(intent, tokenIn, path, minOut): the relayer or the merchant. */
export function encodeFlushSwap(i: Intent, tokenIn: string, path: string, minOut: bigint): string {
  return `0x${selector(`flushSwap(${INTENT},address,bytes,uint256)`)}${encIntent(i)}${encAddress(tokenIn)}${encUint(192n)}${encUint(minOut)}${encBytes(path)}`;
}

/** router.pay(payment): the customer pays in the merchant's own token. Needs an allowance for `amount`. */
export const encodeRouterPay = (p: RouterPayment) => `0x${selector(`pay(${PAYMENT})`)}${encPayment(p)}`;

/** router.payWithSwap(payment, tokenIn, amountIn, path): any other coin; zero address for the network's own coin. */
export function encodeRouterPayWithSwap(p: RouterPayment, tokenIn: string, amountIn: bigint, path: string): string {
  return `0x${selector(`payWithSwap(${PAYMENT},address,uint256,bytes)`)}${encPayment(p)}${encAddress(tokenIn)}${encUint(amountIn)}${encUint(256n)}${encBytes(path)}`;
}

/** Topic of the router's Paid event. */
export const PAID_TOPIC = `0x${hex(keccak_256(new TextEncoder().encode("Paid(bytes32,address,address,address,uint256,uint256)")))}`;
/** Topic of the factory's Forwarded event. */
export const FORWARDED_TOPIC = `0x${hex(keccak_256(new TextEncoder().encode("Forwarded(bytes32,address,address,address,uint256,uint256,address,uint256)")))}`;

/* ---------- watching the router ---------- */

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string; removed?: boolean };
const isWord = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
const wordAddress = (w: string) => toChecksumAddress(`0x${w.slice(-40)}`);

/** Reads a router Paid log. Anything not shaped exactly right is dropped: a node's answer is input, not truth. */
export function parsePaidLog(chain: ChainId, l: RawLog, head: number, blockHash: string, succeeded: boolean): RouterPaidEvent | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(l.address) || !Array.isArray(l.topics) || l.topics.length !== 4 || l.topics[0]?.toLowerCase() !== PAID_TOPIC) return null;
  if (!l.topics.every(isWord) || !/^0x[0-9a-fA-F]{192}$/.test(l.data) || !isWord(l.transactionHash) || !isWord(l.blockHash)) return null;
  const d = l.data.slice(2);
  const blockNumber = Number(BigInt(l.blockNumber));
  return {
    chain,
    emitter: toChecksumAddress(l.address),
    ref: (l.topics[1] as string).toLowerCase(),
    payer: wordAddress(l.topics[2] as string),
    merchant: wordAddress(l.topics[3] as string),
    token: wordAddress(`0x${d.slice(0, 64)}`),
    merchantAmount: BigInt(`0x${d.slice(64, 128)}`),
    feeAmount: BigInt(`0x${d.slice(128, 192)}`),
    txHash: l.transactionHash.toLowerCase(),
    logIndex: Number(BigInt(l.logIndex)),
    depth: Math.max(0, head - blockNumber),
    canonical: !l.removed && blockHash === l.blockHash.toLowerCase(),
    succeeded,
  };
}

/**
 * Follows the router's Paid events on one chain: new blocks from a cursor,
 * then the found payments until they're final, re-checking each block hash
 * for reorgs. The router is a public contract, so asking for its logs tells
 * a node nothing about any customer.
 */
export class RouterWatcher {
  private cursor: number | null = null;
  private readonly pending = new Map<string, { log: RawLog; blockNumber: number; succeeded: boolean }>();
  private readonly witness: WitnessGate | null;

  constructor(
    private readonly rpc: JsonRpc,
    private readonly chain: ChainId,
    private readonly router: string,
    private readonly opts: { startWindow: number; finalDepth: number; maxBlocksPerPoll?: number; witness?: WitnessOptions },
  ) {
    this.witness = opts.witness ? new WitnessGate(opts.witness) : null;
  }

  /** The last block fully read, to save; null before the first read. */
  get position(): number | null {
    return this.cursor;
  }
  /** The chain's head at the last read, to see how far behind the watcher is; null before the first. */
  get head(): number | null {
    return this.lastHead;
  }
  private lastHead: number | null = null;
  /**
   * Carries on from a saved position after a restart, so payments made while the server was down are found.
   * It reads again from `finalDepth` blocks before it: anything still waiting to become final is found again.
   */
  resume(saved: number): void {
    this.cursor = Math.max(0, saved - this.opts.finalDepth);
  }

  async poll(): Promise<RouterPaidEvent[]> {
    const head = Number(BigInt(await this.rpc.call<string>("eth_blockNumber", [])));
    this.lastHead = head;
    const safe = head - 2;
    const from = this.cursor === null ? Math.max(0, safe - this.opts.startWindow) : this.cursor + 1;
    const to = Math.min(safe, from + (this.opts.maxBlocksPerPoll ?? 1_000) - 1);
    if (from <= to) {
      const logs = await this.rpc.call<RawLog[]>("eth_getLogs", [{ address: this.router, topics: [PAID_TOPIC], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }]);
      if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array");
      for (const l of logs) {
        if (!isWord(l.transactionHash)) continue;
        const r = await this.rpc.call<{ status?: string } | null>("eth_getTransactionReceipt", [l.transactionHash]);
        this.pending.set(`${l.transactionHash.toLowerCase()}:${l.logIndex}`, { log: l, blockNumber: Number(BigInt(l.blockNumber)), succeeded: r?.status === "0x1" });
      }
      this.cursor = to;
    }
    const hashes = new Map<number, string>();
    const out: RouterPaidEvent[] = [];
    for (const [k, p] of this.pending) {
      if (!hashes.has(p.blockNumber)) {
        const b = await this.rpc.call<{ hash?: string } | null>("eth_getBlockByNumber", [`0x${p.blockNumber.toString(16)}`, false]);
        hashes.set(p.blockNumber, b?.hash?.toLowerCase() ?? "");
      }
      const parsed = parsePaidLog(this.chain, p.log, head, hashes.get(p.blockNumber) as string, p.succeeded);
      if (!parsed) {
        this.pending.delete(k);
        continue;
      }
      // With a witness, a payment counts only once a second provider shows the same event in the same block.
      const e = this.witness
        ? {
            ...parsed,
            depth: await this.witness.depth(k, parsed.depth, parsed.canonical && parsed.succeeded, () => ({
              emitter: p.log.address,
              topic0: PAID_TOPIC,
              blockNumber: p.blockNumber,
              blockHash: p.log.blockHash.toLowerCase(),
              txHash: p.log.transactionHash,
              logIndex: Number(BigInt(p.log.logIndex)),
              topics: p.log.topics,
              data: p.log.data,
            })),
          }
        : parsed;
      out.push(e);
      if (!e.canonical) {
        this.pending.delete(k);
        this.witness?.forget(k);
        if (this.cursor !== null) this.cursor = Math.min(this.cursor, p.blockNumber - 1);
      } else if (e.depth >= this.opts.finalDepth) {
        this.pending.delete(k);
        this.witness?.forget(k);
      }
    }
    return out;
  }
}

/* ---------- building the transactions ---------- */

/** The route for a conversion: a live exchange quote's path, never below `minOut`. */
async function routeFor(rpc: JsonRpc, chain: ChainId, from: Token, to: Token, amountIn: bigint, minOut: bigint): Promise<string> {
  const q = await quoteExactIn(rpc, chain, from, to, amountIn);
  if (!q) throw new Error("no live route for this conversion right now");
  if (q.amountOut < minOut) throw new Error("the market is below this payment's minimum right now");
  return q.path;
}

/**
 * The customer's wallet transaction for a router payment: an exact allowance
 * when paying with a token (never unlimited), then the payment itself.
 */
export async function buildWalletTx(
  rpc: JsonRpc,
  p: { chain: ChainId; router: string; ref: string; merchant: string; token: string; amount: bigint; deadline: number; tokenIn: Token; amountIn: bigint },
): Promise<{ chainId: number; approvals: { token: string; spender: string; amount: string; data: string }[]; to: string; data: string; value: string }> {
  const chainId = CHAINS[p.chain].evmChainId;
  if (chainId === undefined) throw new RangeError(`${p.chain} is not an EVM chain`);
  const payment: RouterPayment = { ref: p.ref, merchant: p.merchant, token: p.token, amount: p.amount, deadline: p.deadline };
  const approve = (token: string, amount: bigint) => ({ token, spender: p.router, amount: amount.toString(), data: `0x${selector("approve(address,uint256)")}${encAddress(p.router)}${encUint(amount)}` });
  const native = p.tokenIn.address === NATIVE;
  if (!native && p.tokenIn.address.toLowerCase() === p.token.toLowerCase()) {
    return { chainId, approvals: [approve(p.token, p.amount)], to: p.router, data: encodeRouterPay(payment), value: "0" };
  }
  const settlement = findVerified(p.chain, p.token);
  if (!settlement) throw new Error("settlement token missing from catalog");
  const path = await routeFor(rpc, p.chain, p.tokenIn, settlement, p.amountIn, p.amount);
  const tokenIn = native ? "0x0000000000000000000000000000000000000000" : p.tokenIn.address;
  return {
    chainId,
    approvals: native ? [] : [approve(p.tokenIn.address, p.amountIn)],
    to: p.router,
    data: encodeRouterPayWithSwap(payment, tokenIn, p.amountIn, path),
    value: native ? p.amountIn.toString() : "0",
  };
}

/** The relayer's call that pushes a forwarder's money on to the merchant. */
export async function buildFlushTx(
  rpc: JsonRpc,
  factory: string,
  r: { chain: ChainId; intent: Intent; tokenIn: Token; amountIn: bigint; minOut: bigint },
): Promise<{ to: string; data: string; value: bigint }> {
  if (r.tokenIn.address === NATIVE) throw new RangeError("address payments are tokens only");
  if (r.tokenIn.address.toLowerCase() === r.intent.token.toLowerCase()) return { to: factory, data: encodeFlush(r.intent), value: 0n };
  const settlement = findVerified(r.chain, r.intent.token);
  if (!settlement) throw new Error("settlement token missing from catalog");
  const path = await routeFor(rpc, r.chain, r.tokenIn, settlement, r.amountIn, r.minOut);
  return { to: factory, data: encodeFlushSwap(r.intent, r.tokenIn.address, path, r.minOut), value: 0n };
}

/* ---------- the signer's check ---------- */

export type RelayCheck = { ok: true; kind: "flush" | "flushSwap"; path?: string } | { ok: false; reason: string };

/**
 * Run by the signer before its relayer key pays the network fee for a push:
 * the call must be exactly the factory's flush, or flushSwap for this intent,
 * this coin and this minimum, with no value. Anything else is refused, so a
 * compromised API can't spend the relayer on another call or a lower minimum.
 */
export function checkRelay(factory: string, r: { intent: Intent; tokenIn: string; minOut: bigint; tx: { to: string; data: string; value: bigint | string } }): RelayCheck {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!/^0x[0-9a-fA-F]{40}$/.test(r.tx.to) || !same(r.tx.to, factory)) return { ok: false, reason: "not the tunnel factory" };
  if (BigInt(r.tx.value) !== 0n) return { ok: false, reason: "a push never carries value" };
  const data = r.tx.data.toLowerCase();
  if (same(r.tokenIn, r.intent.token)) return data === encodeFlush(r.intent).toLowerCase() ? { ok: true, kind: "flush" } : { ok: false, reason: "not a flush for this checkout" };
  if (r.minOut <= 0n) return { ok: false, reason: "a conversion needs a minimum" };
  // flushSwap(intent, tokenIn, path, minOut): 4-byte selector, 6 head words, then the path's length and bytes.
  const body = data.slice(10);
  if (!/^[0-9a-f]*$/.test(body) || body.length < 64 * 7) return { ok: false, reason: "not a flushSwap" };
  const len = Number(BigInt(`0x${body.slice(64 * 6, 64 * 7)}`));
  if (len < 43 || len > 20 + 23 * 3 || (len - 20) % 23 !== 0) return { ok: false, reason: "route has the wrong shape" };
  const path = `0x${body.slice(64 * 7, 64 * 7 + len * 2)}`;
  if (!same(path.slice(0, 42), r.tokenIn) || !same(`0x${path.slice(-40)}`, r.intent.token)) return { ok: false, reason: "route doesn't run from the coin paid to the merchant's coin" };
  if (data !== encodeFlushSwap(r.intent, r.tokenIn, path, r.minOut).toLowerCase()) return { ok: false, reason: "not a flushSwap for this checkout and minimum" };
  return { ok: true, kind: "flushSwap", path };
}

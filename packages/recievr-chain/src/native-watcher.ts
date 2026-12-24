/**
 * Receiving a network's own coin (ETH, BNB, POL, AVAX) on EVM networks.
 *
 * A native transfer emits no log, so the token watcher can't see it. This one reads balances instead:
 *
 *   1. Each poll covers the blocks since the last one. For every open deposit address it reads the balance at
 *      the end of that range; the balance at its start is remembered from the poll before.
 *   2. A rise means money arrived. Halving the range finds each block where the balance changed, in a few reads.
 *   3. In that block, the coin came either as a plain transaction to the address (most wallets and exchanges)
 *      or from inside a contract (some exchanges and smart wallets). Plain ones are read from the block; for the
 *      rest the block is traced. Either way the found transfers must add up to the balance change exactly.
 *   4. If they don't, or the node can't trace, the money is still reported, with no sender: the engine holds a
 *      payment it can't screen for a person to look at. Money is never lost to a missing detail.
 *
 * Like the token watcher, it follows each find until final, reports a reorg, and with a witness counts the
 * money only once a second provider shows the same balance change in the same block.
 *
 * It asks nodes about our addresses (a balance can't be read any other way), so a server in private mode
 * doesn't receive native coins.
 */
import { NATIVE, toChecksumAddress, type ChainId, type DepositTransfer } from "@recievr/core";
import type { JsonRpc } from "./rpc.js";

export type NativeTransfer = DepositTransfer & { to: string; blockNumber: number; blockHash: string };

export type NativeWitness = {
  rpc: JsonRpc;
  /** The depth at which money starts to count. */
  countAt: number;
  held?: (h: { key: string; blockNumber: number; verdict: "behind" | "disagrees" | "unreachable" }) => void;
};

type RawTx = { hash: string; from: string; to: string | null; value: string; transactionIndex: string };
type RawBlock = { hash: string; number: string; transactions: RawTx[] };
type Call = { type?: string; from?: string; to?: string; value?: string; error?: string; calls?: Call[] };

const hexBlock = (n: number) => `0x${n.toString(16)}`;
const big = (x: string | undefined | null) => (typeof x === "string" && /^0x[0-9a-fA-F]*$/.test(x) ? BigInt(x === "0x" ? 0 : x) : 0n);
const same = (a: string | null | undefined, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/** Every value-moving call inside a traced transaction that lands on `to`, and didn't revert. */
function callsInto(c: Call, to: string, out: { from: string; value: bigint }[], reverted = false): void {
  const failed = reverted || !!c.error;
  if (!failed && same(c.to, to) && big(c.value) > 0n && c.type !== "DELEGATECALL" && c.type !== "STATICCALL") out.push({ from: c.from ?? "", value: big(c.value) });
  for (const k of c.calls ?? []) callsInto(k, to, out, failed);
}

export class NativeWatcher {
  private cursor: number | null = null;
  private lastHead: number | null = null;
  /** Balance of each address at the cursor, so each poll reads one balance per address. */
  private readonly known = new Map<string, bigint>();
  private readonly pending = new Map<string, NativeTransfer>();
  private readonly agreed = new Set<string>();

  constructor(
    private readonly rpc: JsonRpc,
    private readonly chain: ChainId,
    private readonly opts: { startWindow: number; finalDepth: number; maxBlocksPerPoll?: number; witness?: NativeWitness },
  ) {}

  get position(): number | null {
    return this.cursor;
  }
  get head(): number | null {
    return this.lastHead;
  }
  resume(saved: number): void {
    this.cursor = Math.max(0, saved - this.opts.finalDepth);
    this.known.clear();
  }

  private async balance(rpc: JsonRpc, address: string, block: number): Promise<bigint> {
    const v = await rpc.call<string>("eth_getBalance", [address, hexBlock(block)]);
    if (typeof v !== "string" || !/^0x[0-9a-fA-F]+$/.test(v)) throw new Error("a node gave no balance");
    return BigInt(v);
  }

  /** Blocks in (lo, hi] where the balance changed, with the change. lo's and hi's balances are given. */
  private async changes(address: string, lo: number, hi: number, blo: bigint, bhi: bigint, out: { block: number; delta: bigint }[]): Promise<void> {
    if (blo === bhi) return;
    if (hi - lo === 1) {
      out.push({ block: hi, delta: bhi - blo });
      return;
    }
    const mid = lo + Math.floor((hi - lo) / 2);
    const bmid = await this.balance(this.rpc, address, mid);
    await this.changes(address, lo, mid, blo, bmid, out);
    await this.changes(address, mid, hi, bmid, bhi, out);
  }

  /** Who sent `delta` to `address` in block `n`. Empty when it can't be pinned down exactly. */
  private async senders(address: string, n: number, delta: bigint): Promise<{ block: RawBlock; found: { txHash: string; index: number; from: string; origin: string; value: bigint }[] }> {
    const block = await this.rpc.call<RawBlock | null>("eth_getBlockByNumber", [hexBlock(n), true]);
    if (!block?.hash || !Array.isArray(block.transactions)) throw new Error(`a node gave no block ${n}`);
    const found: { txHash: string; index: number; from: string; origin: string; value: bigint }[] = [];
    for (const tx of block.transactions) {
      if (!same(tx.to, address) || big(tx.value) === 0n) continue;
      const r = await this.rpc.call<{ status?: string } | null>("eth_getTransactionReceipt", [tx.hash]);
      if (r?.status !== "0x1") continue;
      found.push({ txHash: tx.hash, index: Number(big(tx.transactionIndex)), from: tx.from, origin: tx.from, value: big(tx.value) });
    }
    let sum = found.reduce((t, f) => t + f.value, 0n);
    if (sum === delta) return { block, found };
    // Not all of it came as plain transactions: trace the block for transfers made inside contracts.
    try {
      const traces = await this.rpc.call<{ txHash?: string; result?: Call }[] | null>("debug_traceBlockByNumber", [hexBlock(n), { tracer: "callTracer" }]);
      if (!Array.isArray(traces)) return { block, found: [] };
      const inner: typeof found = [];
      traces.forEach((t, i) => {
        if (!t?.result) return;
        const hits: { from: string; value: bigint }[] = [];
        callsInto(t.result, address, hits);
        const tx = block.transactions[i];
        const txHash = t.txHash ?? tx?.hash;
        if (!txHash) return;
        for (const h of hits) inner.push({ txHash, index: i, from: h.from, origin: tx?.from ?? h.from, value: h.value });
      });
      sum = inner.reduce((t, f) => t + f.value, 0n);
      return { block, found: sum === delta ? inner : [] };
    } catch {
      return { block, found: [] };
    }
  }

  async poll(addresses: string[], now = new Date()): Promise<NativeTransfer[]> {
    const head = Number(BigInt(await this.rpc.call<string>("eth_blockNumber", [])));
    this.lastHead = head;
    const safe = head - 2;
    const from = this.cursor === null ? Math.max(1, safe - this.opts.startWindow) : this.cursor + 1;
    const to = Math.min(safe, from + (this.opts.maxBlocksPerPoll ?? 1_000) - 1);
    if (from <= to) {
      for (const raw of addresses) {
        const address = toChecksumAddress(raw);
        const start = this.known.get(address) ?? (await this.balance(this.rpc, address, from - 1));
        const end = await this.balance(this.rpc, address, to);
        const found: { block: number; delta: bigint }[] = [];
        await this.changes(address, from - 1, to, start, end, found);
        for (const c of found) {
          if (c.delta <= 0n) continue; // money leaving: our own forward
          const { block, found: who } = await this.senders(address, c.block, c.delta);
          const base = { to: address, token: NATIVE, blockNumber: c.block, blockHash: block.hash.toLowerCase(), depth: Math.max(0, head - c.block), canonical: true, succeeded: true, seenAt: now };
          if (who.length) {
            for (const w of who) this.pending.set(`${w.txHash}:${address}:${w.from}`.toLowerCase(), { ...base, txHash: w.txHash, logIndex: w.index, amount: w.value, senders: [...new Set([toChecksumAddress(w.origin), toChecksumAddress(w.from)])] });
          } else {
            // The money is there but its sender isn't known: reported with none, so it's held for a person.
            this.pending.set(`unknown:${c.block}:${address}`.toLowerCase(), { ...base, txHash: `0x${"0".repeat(48)}${c.block.toString(16).padStart(16, "0")}`, logIndex: 0, amount: c.delta, senders: [] });
          }
        }
        this.known.set(address, end);
      }
      // Addresses no longer watched are forgotten.
      const watching = new Set(addresses.map((a) => toChecksumAddress(a)));
      for (const k of this.known.keys()) if (!watching.has(k)) this.known.delete(k);
      this.cursor = to;
    }

    const hashes = new Map<number, string>();
    const out: NativeTransfer[] = [];
    for (const [k, t] of this.pending) {
      if (!hashes.has(t.blockNumber)) {
        const b = await this.rpc.call<{ hash?: string } | null>("eth_getBlockByNumber", [hexBlock(t.blockNumber), false]);
        hashes.set(t.blockNumber, b?.hash?.toLowerCase() ?? "");
      }
      const canonical = hashes.get(t.blockNumber) === t.blockHash;
      const real = Math.max(0, head - t.blockNumber);
      const depth = canonical ? await this.witnessed(k, t, real) : real;
      const seen = { ...t, depth, canonical, seenAt: now };
      out.push(seen);
      if (!canonical) {
        this.pending.delete(k);
        this.agreed.delete(k);
        this.known.delete(t.to);
        if (this.cursor !== null) this.cursor = Math.min(this.cursor, t.blockNumber - 1);
      } else if (seen.depth >= this.opts.finalDepth) {
        this.pending.delete(k);
        this.agreed.delete(k);
      }
    }
    return out;
  }

  /** With a witness, money counts only once a second provider shows the same block and the same balance change. */
  private async witnessed(key: string, t: NativeTransfer, depth: number): Promise<number> {
    const w = this.opts.witness;
    if (!w || depth < w.countAt || this.agreed.has(key)) return depth;
    let verdict: "agrees" | "behind" | "disagrees" | "unreachable";
    try {
      const b = await w.rpc.call<{ hash?: string } | null>("eth_getBlockByNumber", [hexBlock(t.blockNumber), false]);
      if (!b?.hash) verdict = "behind";
      else if (b.hash.toLowerCase() !== t.blockHash) verdict = "disagrees";
      else {
        const change = (await this.balance(w.rpc, t.to, t.blockNumber)) - (await this.balance(w.rpc, t.to, t.blockNumber - 1));
        // Several payments in one block share the change: each must fit inside it.
        verdict = change >= t.amount ? "agrees" : "disagrees";
      }
    } catch {
      verdict = "unreachable";
    }
    if (verdict === "agrees") {
      this.agreed.add(key);
      return depth;
    }
    w.held?.({ key, blockNumber: t.blockNumber, verdict });
    return w.countAt - 1;
  }
}

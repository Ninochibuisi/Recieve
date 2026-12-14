/**
 * Receiving on chain: finds ERC-20 transfers into deposit addresses.
 *
 * For every matching Transfer log it reports what the engine needs to judge
 * it, read from the chain itself:
 *   depth      blocks on top, from the current head
 *   canonical  the block hash at that height still matches (reorg check)
 *   succeeded  the transaction receipt says success (fake-deposit check)
 * The engine's evaluateDeposit decides what the transfer means.
 *
 * Native coin transfers (ETH sent straight to an address) emit no log and
 * need block tracing; they are reported by the trace watcher in the signer
 * service (phase 2), not here.
 */
import { CHAINS, toChecksumAddress, type ChainId, type DepositTransfer } from "@recievr/core";
import type { JsonRpc } from "./rpc.js";
import { WitnessGate, type WitnessOptions } from "./witness.js";

/** keccak256("Transfer(address,address,uint256)") */
export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export type ObservedTransfer = DepositTransfer & { to: string; blockNumber: number; blockHash: string };

type RawLog = { address: string; topics: string[]; data: string; blockNumber: string; blockHash: string; transactionHash: string; logIndex: string; removed?: boolean };

const isHex = (v: unknown, bytes?: number): v is string => typeof v === "string" && (bytes ? new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`) : /^0x[0-9a-fA-F]*$/).test(v);
const topicAddress = (t: string) => toChecksumAddress(`0x${t.slice(-40)}`);
const padTopic = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}`;

export type ScanOptions = {
  /** Only these token contracts (verified catalog tokens). */
  tokens?: string[];
  /** Only transfers to these addresses. */
  to?: string[];
  /**
   * Private mode: the node is asked for every transfer of the listed tokens
   * and the addresses are matched here, so the node (and whoever runs it)
   * never learns which addresses are ours. Receipts are fetched per block,
   * not per transaction, for the same reason. Needs `tokens`.
   */
  private?: boolean;
  fromBlock: number;
  toBlock?: number;
  now?: Date;
};

/**
 * Nodes are never exactly in step: the head one node reports may not exist
 * yet on another. So a whole scan runs against one node (head, logs, blocks,
 * receipts all agree), stays two blocks behind that node's head, and only
 * moves to the next node as a whole if this one fails.
 */
export async function scanTransfers(rpc: JsonRpc, chain: ChainId, opts: ScanOptions): Promise<{ head: number; transfers: ObservedTransfer[] }> {
  if (CHAINS[chain].family !== "evm") throw new RangeError(`${chain} is not an EVM chain`);
  let last: unknown;
  for (const endpoint of rpc.endpoints) {
    try {
      return await scanOn(rpc, endpoint, opts);
    } catch (err) {
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error("all nodes failed");
}

async function scanOn(rpc: JsonRpc, endpoint: string, opts: ScanOptions): Promise<{ head: number; transfers: ObservedTransfer[] }> {
  const call = <T>(method: string, params: unknown[]) => rpc.callOne<T>(endpoint, method, params);
  const head = Number(BigInt(await call<string>("eth_blockNumber", [])));
  const toBlock = Math.min(opts.toBlock ?? head - 2, head - 2);
  if (opts.fromBlock > toBlock) return { head, transfers: [] };
  if (toBlock - opts.fromBlock > 2_000) throw new RangeError("scan at most 2000 blocks at a time");

  if (opts.private && !opts.tokens?.length) throw new RangeError("private scans need a token list");
  const wanted = opts.private && opts.to ? new Set(opts.to.map((a) => a.toLowerCase())) : null;
  const recipients = opts.private ? undefined : opts.to?.map(padTopic);
  const chunks = recipients && recipients.length > 0 ? chunk(recipients, 100) : [undefined];
  // Private scans return every transfer of the tokens, so ask a few tokens at a time.
  const tokenGroups = opts.private ? chunk(opts.tokens as string[], 4) : [opts.tokens];
  const logs: RawLog[] = [];
  for (const c of chunks) for (const tg of tokenGroups) {
    const filter: Record<string, unknown> = {
      fromBlock: `0x${opts.fromBlock.toString(16)}`,
      toBlock: `0x${toBlock.toString(16)}`,
      topics: [TRANSFER_TOPIC, null, c ?? null],
    };
    if (tg?.length) filter.address = tg;
    const got = await getLogsSplitting(call, filter, opts.fromBlock, toBlock);
    for (const l of got) if (!wanted || (isHex(l.topics?.[2], 32) && wanted.has(`0x${(l.topics[2] as string).slice(-40)}`.toLowerCase()))) logs.push(l);
  }

  const blockHashes = new Map<number, string>();
  const receipts = new Map<string, boolean>();
  const now = opts.now ?? new Date();
  const out: ObservedTransfer[] = [];
  for (const l of logs) {
    // Strict shape checks: a node's answer is input, not truth.
    if (!isHex(l.address, 20) || !Array.isArray(l.topics) || l.topics.length !== 3 || l.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
    if (!isHex(l.topics[1], 32) || !isHex(l.topics[2], 32) || !isHex(l.data, 32) || !isHex(l.transactionHash, 32) || !isHex(l.blockHash, 32)) continue;
    const blockNumber = Number(BigInt(l.blockNumber));
    if (!blockHashes.has(blockNumber)) {
      const b = await call<{ hash?: string } | null>("eth_getBlockByNumber", [`0x${blockNumber.toString(16)}`, false]);
      blockHashes.set(blockNumber, b?.hash?.toLowerCase() ?? "");
    }
    if (!receipts.has(l.transactionHash) && opts.private) {
      // the whole block's receipts, so the node can't tell which transaction we care about
      const all = await call<{ transactionHash?: string; status?: string }[] | null>("eth_getBlockReceipts", [`0x${blockNumber.toString(16)}`]).catch(() => null);
      for (const r of all ?? []) if (r.transactionHash) receipts.set(r.transactionHash.toLowerCase(), r.status === "0x1");
      if (!receipts.has(l.transactionHash.toLowerCase())) throw new Error("this node can't return block receipts; private scans need one that can");
    }
    const txKey = opts.private ? l.transactionHash.toLowerCase() : l.transactionHash;
    if (!receipts.has(txKey)) {
      const r = await call<{ status?: string } | null>("eth_getTransactionReceipt", [l.transactionHash]);
      receipts.set(txKey, r?.status === "0x1");
    }
    out.push({
      txHash: l.transactionHash.toLowerCase(),
      logIndex: Number(BigInt(l.logIndex)),
      token: toChecksumAddress(l.address),
      amount: BigInt(l.data),
      senders: [topicAddress(l.topics[1] as string)],
      to: topicAddress(l.topics[2] as string),
      depth: Math.max(0, head - blockNumber),
      canonical: !l.removed && blockHashes.get(blockNumber) === l.blockHash.toLowerCase(),
      succeeded: receipts.get(txKey) === true,
      seenAt: now,
      blockNumber,
      blockHash: l.blockHash.toLowerCase(),
    });
  }
  return { head, transfers: out };
}

/** Busy tokens can return more than a node will send at once: halve the block range until it fits. */
async function getLogsSplitting(call: <T>(m: string, p: unknown[]) => Promise<T>, filter: Record<string, unknown>, from: number, to: number): Promise<RawLog[]> {
  try {
    const got = await call<RawLog[]>("eth_getLogs", [{ ...filter, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }]);
    if (!Array.isArray(got)) throw new Error("eth_getLogs returned a non-array");
    return got;
  } catch (err) {
    if (from >= to) throw err;
    const mid = Math.floor((from + to) / 2);
    return [...(await getLogsSplitting(call, filter, from, mid)), ...(await getLogsSplitting(call, filter, mid + 1, to))];
  }
}

function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/**
 * Transfers inside one known transaction (our own conversion, forward or
 * payout), with depth and checks. Used to confirm outgoing money by hash.
 */
export async function transfersInTx(rpc: JsonRpc, chain: ChainId, txHash: string): Promise<(ObservedTransfer & { from: string; chain: ChainId })[]> {
  if (!isHex(txHash, 32)) throw new RangeError("not a transaction hash");
  let last: unknown;
  for (const endpoint of rpc.endpoints) {
    try {
      return await txOn(rpc, endpoint, chain, txHash);
    } catch (err) {
      last = err;
    }
  }
  throw last instanceof Error ? last : new Error("all nodes failed");
}

/**
 * transfersInTx, with a second provider's word required before any transfer counts: one that hasn't been
 * agreed to by the witness is reported one confirmation short (see WitnessGate), so nothing confirms on a
 * single provider's say.
 */
export async function witnessedTransfersInTx(rpc: JsonRpc, gate: WitnessGate, chain: ChainId, txHash: string): Promise<(ObservedTransfer & { from: string; chain: ChainId })[]> {
  const found = await transfersInTx(rpc, chain, txHash);
  const out: (ObservedTransfer & { from: string; chain: ChainId })[] = [];
  for (const t of found) {
    const depth = await gate.depth(`out:${chain}:${t.txHash}:${t.logIndex}`, t.depth, t.canonical && t.succeeded, () => ({
      emitter: t.token,
      topic0: TRANSFER_TOPIC,
      blockNumber: t.blockNumber,
      blockHash: t.blockHash,
      txHash: t.txHash,
      logIndex: t.logIndex,
      topics: [TRANSFER_TOPIC, padTopic(t.from), padTopic(t.to)],
      data: `0x${t.amount.toString(16).padStart(64, "0")}`,
    }));
    out.push({ ...t, depth });
  }
  return out;
}

async function txOn(rpc: JsonRpc, endpoint: string, chain: ChainId, txHash: string): Promise<(ObservedTransfer & { from: string; chain: ChainId })[]> {
  const call = <T>(method: string, params: unknown[]) => rpc.callOne<T>(endpoint, method, params);
  const receipt = await call<{ status?: string; blockNumber?: string; blockHash?: string; logs?: RawLog[] } | null>("eth_getTransactionReceipt", [txHash]);
  if (!receipt || !receipt.blockNumber || !receipt.blockHash) return [];
  const head = Number(BigInt(await call<string>("eth_blockNumber", [])));
  const blockNumber = Number(BigInt(receipt.blockNumber));
  const b = await call<{ hash?: string } | null>("eth_getBlockByNumber", [receipt.blockNumber, false]);
  const canonical = b?.hash?.toLowerCase() === receipt.blockHash.toLowerCase();
  const succeeded = receipt.status === "0x1";
  const out: (ObservedTransfer & { from: string; chain: ChainId })[] = [];
  for (const l of receipt.logs ?? []) {
    if (!isHex(l.address, 20) || l.topics?.length !== 3 || l.topics[0]?.toLowerCase() !== TRANSFER_TOPIC || !isHex(l.data, 32)) continue;
    out.push({
      chain,
      txHash: txHash.toLowerCase(),
      logIndex: Number(BigInt(l.logIndex)),
      token: toChecksumAddress(l.address),
      amount: BigInt(l.data),
      senders: [topicAddress(l.topics[1] as string)],
      from: topicAddress(l.topics[1] as string),
      to: topicAddress(l.topics[2] as string),
      depth: Math.max(0, head - blockNumber),
      canonical,
      succeeded,
      seenAt: new Date(),
      blockNumber,
      blockHash: receipt.blockHash.toLowerCase(),
    });
  }
  return out;
}

/**
 * Watches one chain continuously. Each poll reads only blocks it hasn't seen
 * (from a cursor), then refreshes the transfers it already found that aren't
 * final yet: depth from the head, and a block hash check for reorgs. If a
 * block was replaced, the cursor goes back so the new block is read again.
 *
 * In private mode the node only ever sees token contracts and block numbers.
 */
export class ChainWatcher {
  private cursor: number | null = null;
  private readonly pending = new Map<string, ObservedTransfer>();
  private readonly witness: WitnessGate | null;

  constructor(
    private readonly rpc: JsonRpc,
    private readonly chain: ChainId,
    private readonly opts: { tokens: string[]; private: boolean; startWindow: number; finalDepth: number; maxBlocksPerPoll?: number; witness?: WitnessOptions },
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

  async poll(addresses: string[], now = new Date()): Promise<ObservedTransfer[]> {
    const head = Number(BigInt(await this.rpc.call<string>("eth_blockNumber", [])));
    this.lastHead = head;
    const safe = head - 2;
    const from = this.cursor === null ? Math.max(0, safe - this.opts.startWindow) : this.cursor + 1;
    const to = Math.min(safe, from + (this.opts.maxBlocksPerPoll ?? 1_000) - 1);
    if (addresses.length > 0 && from <= to) {
      const { transfers } = await scanTransfers(this.rpc, this.chain, { tokens: this.opts.tokens, to: addresses, fromBlock: from, toBlock: to, private: this.opts.private, now });
      for (const t of transfers) this.pending.set(`${t.txHash}:${t.logIndex}`, t);
    }
    if (from <= to) this.cursor = to;

    const hashes = new Map<number, string>();
    const out: ObservedTransfer[] = [];
    for (const [k, t] of this.pending) {
      if (!hashes.has(t.blockNumber)) {
        const b = await this.rpc.call<{ hash?: string } | null>("eth_getBlockByNumber", [`0x${t.blockNumber.toString(16)}`, false]);
        hashes.set(t.blockNumber, b?.hash?.toLowerCase() ?? "");
      }
      const canonical = hashes.get(t.blockNumber) === t.blockHash;
      const real = Math.max(0, head - t.blockNumber);
      // With a witness, money counts only once a second provider shows the same log in the same block.
      const depth = this.witness
        ? await this.witness.depth(k, real, canonical && t.succeeded, () => ({
            emitter: t.token,
            topic0: TRANSFER_TOPIC,
            blockNumber: t.blockNumber,
            blockHash: t.blockHash,
            txHash: t.txHash,
            logIndex: t.logIndex,
            topics: [TRANSFER_TOPIC, padTopic(t.senders[0] as string), padTopic(t.to)],
            data: `0x${t.amount.toString(16).padStart(64, "0")}`,
          }))
        : real;
      const now2 = { ...t, depth, canonical, seenAt: now };
      out.push(now2);
      if (!canonical) {
        // replaced by a reorg: report it, forget it, and read that height again
        this.pending.delete(k);
        this.witness?.forget(k);
        if (this.cursor !== null) this.cursor = Math.min(this.cursor, t.blockNumber - 1);
      } else if (now2.depth >= this.opts.finalDepth) {
        this.pending.delete(k);
        this.witness?.forget(k);
      }
    }
    return out;
  }
}

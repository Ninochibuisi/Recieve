/**
 * A second, independent node provider that must agree before a payment
 * counts. One provider that lies, is hacked or serves a stale fork could
 * otherwise invent a deposit or a router payment on its own.
 *
 * The watchers find payments on their main nodes as before. When one reaches
 * the depth at which money would count, the witness is asked two things:
 * is this block the one on the main chain at that height, and does that
 * block hold exactly this log (same contract, event, transaction, position,
 * topics and data)? Until it says yes, the watcher reports the payment one
 * block short of counting, so nothing is credited on one node's word.
 *
 * The witness is asked only about block numbers, block hashes and the token
 * or router contract, never about our addresses or a single transaction, so
 * it learns no more than the private watcher's own node does.
 */
import type { JsonRpc } from "./rpc.js";

/**
 * agrees: same block, same log. disagrees: a different block at that height,
 * or the log is missing or different. behind: the witness hasn't reached that
 * block yet. unreachable: it didn't answer.
 */
export type WitnessVerdict = "agrees" | "disagrees" | "behind" | "unreachable";

export type ExpectedLog = {
  emitter: string;
  topic0: string;
  blockNumber: number;
  blockHash: string;
  txHash: string;
  logIndex: number;
  /** Topics and data, compared exactly. */
  topics: string[];
  data: string;
};

type RawLog = { address: string; topics: string[]; data: string; blockHash: string; transactionHash: string; logIndex: string; removed?: boolean };

const word = (x: string) => x.toLowerCase();
/** Data compared as numbers word by word, so leading-zero formatting can't make a difference. */
const sameData = (a: string, b: string) => {
  const x = a.replace(/^0x/i, "").toLowerCase();
  const y = b.replace(/^0x/i, "").toLowerCase();
  return x === y || (x.length > 0 && y.length > 0 && x.length === y.length && BigInt(`0x${x}`) === BigInt(`0x${y}`));
};

export async function witnessLog(rpc: JsonRpc, e: ExpectedLog): Promise<WitnessVerdict> {
  try {
    const b = await rpc.call<{ hash?: string } | null>("eth_getBlockByNumber", [`0x${e.blockNumber.toString(16)}`, false]);
    if (!b?.hash) return "behind";
    if (word(b.hash) !== word(e.blockHash)) return "disagrees";
    const logs = await rpc.call<RawLog[] | null>("eth_getLogs", [{ blockHash: e.blockHash, address: e.emitter, topics: [e.topic0] }]);
    if (!Array.isArray(logs)) return "unreachable";
    const l = logs.find((x) => typeof x?.transactionHash === "string" && word(x.transactionHash) === word(e.txHash) && Number(BigInt(x.logIndex)) === e.logIndex);
    if (!l || l.removed || word(l.address) !== word(e.emitter) || word(l.blockHash) !== word(e.blockHash)) return "disagrees";
    if (l.topics.length !== e.topics.length || l.topics.some((t, i) => word(t) !== word(e.topics[i] as string))) return "disagrees";
    return sameData(l.data, e.data) ? "agrees" : "disagrees";
  } catch {
    return "unreachable";
  }
}

/** What a watcher needs to hold payments until the witness agrees. */
export type WitnessOptions = {
  rpc: JsonRpc;
  /** The depth at which money starts to count (the chain's base confirmations). */
  countAt: number;
  /** Called for every payment held back on a poll, with why. */
  held?: (h: { key: string; blockNumber: number; verdict: Exclude<WitnessVerdict, "agrees"> }) => void;
};

/** Remembers which payments the witness has agreed to, and holds the rest. */
export class WitnessGate {
  private readonly agreed = new Set<string>();
  constructor(readonly opts: WitnessOptions) {}

  /** The depth to report: the real one once agreed, else one short of counting. */
  async depth(key: string, depth: number, canonical: boolean, expected: () => ExpectedLog): Promise<number> {
    if (!canonical || depth < this.opts.countAt || this.agreed.has(key)) return depth;
    const e = expected();
    const verdict = await witnessLog(this.opts.rpc, e);
    if (verdict === "agrees") {
      this.agreed.add(key);
      return depth;
    }
    this.opts.held?.({ key, blockNumber: e.blockNumber, verdict });
    return this.opts.countAt - 1;
  }
  forget(key: string): void {
    this.agreed.delete(key);
  }
}

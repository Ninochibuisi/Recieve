/**
 * Bitcoin deposits.
 *
 * Reads payments to each open deposit address from a Bitcoin data service in the widely used Esplora format
 * (Recievr's own node with an Esplora front end, or a hosted one), and checks every confirmed payment against a
 * second, independent service before it counts.
 *
 *   - Each output paid to one of our addresses is its own deposit, keyed by transaction id and output number.
 *   - An unconfirmed payment is reported at depth 0: it shows as "payment seen" but can still be replaced, so it
 *     never counts towards paid.
 *   - Depth counts the block holding it as 1. It only rises past 0 once the second service shows the same
 *     transaction, in the same block, paying the same amount to the same address. Until then it holds at 0.
 *   - A payment reported before that no longer appears (replaced while unconfirmed, or dropped by a reorg) is
 *     reported once more with `canonical: false`, so the engine takes it back.
 *   - Senders are every input's address. An input whose address can't be read gives no sender, which the engine
 *     holds for a person.
 *
 * Asking a hosted service about an address tells it the address is ours: run the first service on Recievr's own
 * node, as for native coins on EVM networks.
 */
import { NATIVE, type ChainId } from "@recievr/core";

export class EsploraError extends Error {
  constructor(
    message: string,
    readonly endpoint: string,
  ) {
    super(message);
    this.name = "EsploraError";
  }
}

export type EsploraTx = {
  txid: string;
  vin: { prevout?: { scriptpubkey_address?: string; value: number } | null; is_coinbase?: boolean }[];
  vout: { scriptpubkey_address?: string; value: number }[];
  status: { confirmed: boolean; block_height?: number; block_hash?: string };
};

/** A small HTTPS client for one Esplora service: redirects refused, hard timeout, response size capped. */
export class Esplora {
  private readonly fetchImpl: typeof fetch;
  constructor(
    readonly base: string,
    private readonly opts: { timeoutMs?: number; maxBytes?: number; fetchImpl?: typeof fetch } = {},
  ) {
    if (!/^https:\/\/[a-z0-9.-]+(:\d{1,5})?(\/[\w./-]*)?$/i.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?(\/[\w./-]*)?$/i.test(base)) throw new RangeError(`a Bitcoin data service must be a plain https URL, or http to this machine: ${base}`);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async get(path: string): Promise<string> {
    const url = `${this.base.replace(/\/+$/, "")}${path}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 8_000);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { redirect: "error", signal: ctrl.signal });
    } catch (err) {
      throw new EsploraError(ctrl.signal.aborted ? "timeout" : `network: ${(err as Error).message}`, this.base);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 404) throw new EsploraError("not found", this.base);
    if (!res.ok) throw new EsploraError(`http ${res.status}`, this.base);
    const text = await res.text();
    if (text.length > (this.opts.maxBytes ?? 2_000_000)) throw new EsploraError("response too large", this.base);
    return text;
  }

  private async json<T>(path: string): Promise<T> {
    try {
      return JSON.parse(await this.get(path)) as T;
    } catch (err) {
      if (err instanceof EsploraError) throw err;
      throw new EsploraError("invalid JSON", this.base);
    }
  }

  async tipHeight(): Promise<number> {
    const h = Number((await this.get("/blocks/tip/height")).trim());
    if (!Number.isSafeInteger(h) || h < 0) throw new EsploraError("malformed tip height", this.base);
    return h;
  }

  /** Every transaction touching the address: unconfirmed first, then confirmed, newest first, up to `max`. */
  async addressTxs(address: string, max = 200): Promise<EsploraTx[]> {
    if (!/^[A-Za-z0-9]{14,90}$/.test(address)) throw new RangeError("not an address");
    const out: EsploraTx[] = [];
    let page = await this.json<EsploraTx[]>(`/address/${address}/txs`);
    for (;;) {
      if (!Array.isArray(page)) throw new EsploraError("malformed address history", this.base);
      for (const tx of page) out.push(checkTx(tx, this.base));
      const confirmed = page.filter((t) => t.status?.confirmed);
      // A full page of 25 confirmed transactions means there may be older ones.
      if (confirmed.length < 25 || out.length >= max) break;
      page = await this.json<EsploraTx[]>(`/address/${address}/txs/chain/${(confirmed[confirmed.length - 1] as EsploraTx).txid}`);
    }
    return out;
  }

  async tx(txid: string): Promise<EsploraTx | null> {
    if (!/^[0-9a-f]{64}$/.test(txid)) throw new RangeError("not a transaction id");
    try {
      return checkTx(await this.json<EsploraTx>(`/tx/${txid}`), this.base);
    } catch (err) {
      if (err instanceof EsploraError && err.message === "not found") return null;
      throw err;
    }
  }
}

function checkTx(tx: EsploraTx, base: string): EsploraTx {
  if (!tx || typeof tx.txid !== "string" || !/^[0-9a-f]{64}$/.test(tx.txid) || !Array.isArray(tx.vin) || !Array.isArray(tx.vout) || typeof tx.status?.confirmed !== "boolean") throw new EsploraError("malformed transaction", base);
  if (tx.status.confirmed && (!Number.isSafeInteger(tx.status.block_height) || !/^[0-9a-f]{64}$/.test(tx.status.block_hash ?? ""))) throw new EsploraError("malformed transaction status", base);
  for (const o of tx.vout) if (!Number.isSafeInteger(o.value) || o.value < 0) throw new EsploraError("malformed output", base);
  return tx;
}

export type UtxoTransfer = {
  to: string;
  txHash: string;
  /** The output number. */
  logIndex: number;
  token: typeof NATIVE;
  /** Satoshis. */
  amount: bigint;
  senders: string[];
  depth: number;
  canonical: boolean;
  succeeded: boolean;
  blockHash?: string;
  seenAt: Date;
};

type Known = { t: UtxoTransfer; final: boolean };

export class UtxoWatcher {
  /** Payments reported and not yet final, so a vanished one is reported as taken back. */
  private readonly known = new Map<string, Known>();
  /** The second service's answers, by transaction and block. */
  private readonly witnessed = new Map<string, boolean>();

  constructor(
    private readonly primary: Esplora,
    readonly chain: ChainId,
    private readonly opts: { witness?: Esplora; finalDepth: number; now?: () => Date; held?: (x: { txid: string; reason: string }) => void },
  ) {}

  /** Reads every address and returns what changed: new payments, deeper ones, and ones taken back. */
  async poll(addresses: readonly string[]): Promise<UtxoTransfer[]> {
    const now = this.opts.now?.() ?? new Date();
    const tip = await this.primary.tipHeight();
    const out: UtxoTransfer[] = [];
    const seenNow = new Set<string>();
    const mine = new Set(addresses.map((a) => a.toLowerCase()));
    for (const address of addresses) {
      for (const tx of await this.primary.addressTxs(address)) {
        tx.vout.forEach((o, n) => {
          if (!o.scriptpubkey_address || o.scriptpubkey_address.toLowerCase() !== address.toLowerCase()) return;
          seenNow.add(`${tx.txid}:${n}`);
        });
        for (const [n, o] of tx.vout.entries()) {
          if (!o.scriptpubkey_address || o.scriptpubkey_address.toLowerCase() !== address.toLowerCase()) continue;
          const key = `${tx.txid}:${n}`;
          const prior = this.known.get(key);
          if (prior?.final) continue;
          const raw = tx.status.confirmed ? tip - (tx.status.block_height as number) + 1 : 0;
          const depth = raw > 0 && (await this.witness(tx, n, address)) ? raw : 0;
          const senders = tx.vin.map((i) => i.prevout?.scriptpubkey_address).filter((a): a is string => !!a);
          const t: UtxoTransfer = {
            to: address,
            txHash: tx.txid,
            logIndex: n,
            token: NATIVE,
            amount: BigInt(o.value),
            // Every input must name its address, and none may be one of ours (a payment we sent ourselves).
            senders: senders.length === tx.vin.length && !tx.vin.some((i) => i.is_coinbase) ? [...new Set(senders)] : [],
            depth,
            canonical: true,
            succeeded: true,
            ...(tx.status.block_hash ? { blockHash: tx.status.block_hash } : {}),
            seenAt: prior?.t.seenAt ?? now,
          };
          if (t.senders.some((s) => mine.has(s.toLowerCase()))) t.senders = [];
          const final = depth >= this.opts.finalDepth;
          this.known.set(key, { t, final });
          if (!prior || prior.t.depth !== t.depth || prior.t.blockHash !== t.blockHash) out.push(t);
        }
      }
    }
    // Gone since last time: replaced before it confirmed, or its block was dropped.
    for (const [key, k] of this.known) {
      if (k.final || seenNow.has(key) || !addresses.some((a) => a.toLowerCase() === k.t.to.toLowerCase())) continue;
      out.push({ ...k.t, canonical: false, depth: 0 });
      this.known.delete(key);
    }
    return out;
  }

  /** Does the second service show this output, in the same block? Without one configured, the first counts alone. */
  private async witness(tx: EsploraTx, n: number, address: string): Promise<boolean> {
    const w = this.opts.witness;
    if (!w) return true;
    const key = `${tx.txid}:${tx.status.block_hash}`;
    const cached = this.witnessed.get(key);
    if (cached) return true;
    let ok = false;
    let reason = "";
    try {
      const other = await w.tx(tx.txid);
      const o = other?.vout[n];
      if (!other) reason = "the second service doesn't know the transaction";
      else if (!other.status.confirmed || other.status.block_hash !== tx.status.block_hash) reason = "the second service shows it in a different block, or not yet";
      else if (!o || o.scriptpubkey_address?.toLowerCase() !== address.toLowerCase() || o.value !== tx.vout[n]?.value) reason = "the second service shows a different output";
      else ok = true;
    } catch (err) {
      reason = `the second service didn't answer: ${(err as Error).message}`;
    }
    if (ok) this.witnessed.set(key, true);
    else this.opts.held?.({ txid: tx.txid, reason });
    return ok;
  }

  /** How deep our own transaction is, from both services: the lesser, or 0 if either doesn't show it. Null if neither knows it. */
  async txDepth(txid: string): Promise<{ depth: number; blockHash?: string } | null> {
    const [tip, a] = await Promise.all([this.primary.tipHeight(), this.primary.tx(txid)]);
    if (!a) return null;
    if (!a.status.confirmed) return { depth: 0 };
    const depth = tip - (a.status.block_height as number) + 1;
    if (this.opts.witness) {
      const b = await this.opts.witness.tx(txid).catch(() => null);
      if (!b?.status.confirmed || b.status.block_hash !== a.status.block_hash) return { depth: 0 };
    }
    return { depth, blockHash: a.status.block_hash as string };
  }
}

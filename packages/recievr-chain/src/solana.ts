/**
 * USDC and USDT on Solana.
 *
 * Three things here, each refusing rather than guessing:
 *
 *   1. Addresses. Solana keys can't be derived from a public key, so the signer makes each deposit address and
 *      proves it: one signature by a key pinned in this server's settings (it came from our signer), and one by
 *      the deposit address itself (the signer can really spend from it). `SignerAddresses` hands out nothing else.
 *   2. Payments in. Money lands in a token account worked out from the owner and the coin, here, never asked for.
 *      A payment is the rise in that account's balance, read from the transaction's own before and after balances,
 *      never from what its instructions say they do. It counts only once it is finalized, and two independent
 *      providers report the same transaction with the same changes.
 *   3. Payments out. Our own payouts are read back the same way before they are called settled.
 *
 * Asking a provider about an account tells it the account is ours: use Recievr's own node for the first one, as for
 * Bitcoin and native coins.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2";
import { CHAINS, VERIFIED_TOKENS, base58Decode, isSolanaAddress, type ChainTransfer } from "@recievr/core";
import { base58 } from "@scure/base";
import { JsonRpc } from "./rpc.js";

export const SOLANA_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SOLANA_ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

/** The coins taken on Solana. Both use the original token program, which has no transfer fees or hooks. */
export const SOLANA_COINS: readonly string[] = Object.freeze(VERIFIED_TOKENS.filter((t) => t.chain === "solana" && t.class === "usd-stable" && (t.symbol === "USDC" || t.symbol === "USDT")).map((t) => t.address));

const key32 = (address: string): Uint8Array => {
  const raw = isSolanaAddress(address) ? base58Decode(address) : null;
  if (!raw) throw new RangeError("not a Solana address");
  return raw;
};
const utf8 = (s: string) => new TextEncoder().encode(s);

/** True when these 32 bytes are a public key somebody can hold the secret for. */
export function isOnCurve(address: string): boolean {
  try {
    ed25519.Point.fromBytes(key32(address));
    return true;
  } catch {
    return false;
  }
}

/** The one token account a wallet holds a coin in: the first hash, from bump 255 down, that isn't a public key. */
export function tokenAccountOf(owner: string, mint: string): string {
  const seeds = [key32(owner), key32(SOLANA_TOKEN_PROGRAM), key32(mint)];
  const tail = [key32(SOLANA_ATA_PROGRAM), utf8("ProgramDerivedAddress")];
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256.create();
    for (const s of seeds) h.update(s);
    h.update(Uint8Array.of(bump));
    for (const s of tail) h.update(s);
    const address = base58.encode(h.digest());
    if (!isOnCurve(address)) return address;
  }
  throw new Error("no token account for this wallet");
}

/** A Solana transaction id: 64 bytes in base58. */
export function isSolanaTxId(id: unknown): id is string {
  if (typeof id !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(id)) return false;
  return base58Decode(id)?.length === 64;
}

/* ---------- 1. addresses from the signer ---------- */

/** What both signatures cover: the purpose, the index asked for and the address. A signature for one can't serve another. */
export const depositAddressMessage = (index: number, address: string) => `recievr solana deposit address v1\nindex: ${index}\naddress: ${address}`;

export type AttestedAddress = { address: string; attestation: string; possession: string };

export function checkAttestedAddress(pinnedKey: string, index: number, r: AttestedAddress): string {
  const refuse = (why: string) => new Error(`refusing a Solana address from the signer: ${why}`);
  if (typeof r?.address !== "string" || !isSolanaAddress(r.address)) throw refuse("it isn't a Solana address");
  if (r.address === pinnedKey) throw refuse("it is the signer's own identity key");
  const message = utf8(depositAddressMessage(index, r.address));
  const signed = (signature: unknown, by: string) => {
    const sig = isSolanaTxId(signature) ? base58Decode(signature) : null;
    try {
      // Strict rules: small-order keys and malleable signatures are refused.
      return !!sig && ed25519.verify(sig, message, key32(by), { zip215: false });
    } catch {
      return false;
    }
  };
  if (!signed(r.attestation, pinnedKey)) throw refuse("it isn't signed by the signer key pinned in RECIEVR_SOLANA_SIGNER_KEY");
  if (!signed(r.possession, r.address)) throw refuse("the signer didn't prove it can spend from it");
  return r.address;
}

/** Deposit addresses made by the signer, each checked before a customer can see it. */
export class SignerAddresses {
  constructor(
    private readonly pinnedKey: string,
    private readonly ask: (index: number) => Promise<AttestedAddress>,
    private readonly nextIndex: () => Promise<number>,
  ) {
    if (!isSolanaAddress(pinnedKey) || !isOnCurve(pinnedKey)) throw new Error("RECIEVR_SOLANA_SIGNER_KEY isn't a Solana public key");
  }
  async allocate(): Promise<{ address: string; derivationIndex: number }> {
    const index = await this.nextIndex();
    if (!Number.isSafeInteger(index) || index < 0 || index >= 2 ** 31) throw new RangeError("index out of range");
    return { address: checkAttestedAddress(this.pinnedKey, index, await this.ask(index)), derivationIndex: index };
  }
}

/* ---------- reading transactions ---------- */

type TokenBalance = { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } };
type RawTx = {
  slot: number;
  transaction: { signatures: string[]; message: { accountKeys: { pubkey: string; signer: boolean }[] } };
  meta: { err: unknown; preTokenBalances?: TokenBalance[] | null; postTokenBalances?: TokenBalance[] | null } | null;
} | null;

/** One token account's change in one transaction. `owner` is null when the node didn't say. */
export type SolanaChange = { index: number; account: string; mint: string; owner: string | null; delta: bigint };
export type SolanaTx = { id: string; slot: number; succeeded: boolean; signers: string[]; changes: SolanaChange[] };

export class SolanaError extends Error {
  override readonly name = "SolanaError";
}

/** Turns a node's answer into balance changes, or throws if any part of it isn't what it must be. */
export function parseSolanaTx(id: string, raw: RawTx): SolanaTx | null {
  if (raw === null) return null;
  const bad = (why: string) => new SolanaError(`malformed transaction: ${why}`);
  const keys = raw?.transaction?.message?.accountKeys;
  if (raw?.transaction?.signatures?.[0] !== id) throw bad("not the one asked for");
  if (!Number.isSafeInteger(raw.slot) || raw.slot <= 0) throw bad("slot");
  if (!Array.isArray(keys) || !keys.length || keys.some((k) => typeof k?.pubkey !== "string" || !isSolanaAddress(k.pubkey) || typeof k.signer !== "boolean")) throw bad("accounts");
  if (!raw.meta || !("err" in raw.meta)) throw bad("no result");
  const signers = [...new Set(keys.filter((k) => k.signer).map((k) => k.pubkey))].sort();
  if (raw.meta.err !== null) return { id, slot: raw.slot, succeeded: false, signers, changes: [] };
  // A node that doesn't record balances says null or nothing. That is not the same as "no change".
  if (!Array.isArray(raw.meta.preTokenBalances) || !Array.isArray(raw.meta.postTokenBalances)) throw bad("no token balances");
  const at = new Map<string, SolanaChange>();
  const add = (list: TokenBalance[], sign: bigint) => {
    const once = new Set<number>();
    for (const b of list) {
      const account = keys[b?.accountIndex]?.pubkey;
      if (!Number.isSafeInteger(b?.accountIndex) || !account || once.has(b.accountIndex)) throw bad("token balance position");
      once.add(b.accountIndex);
      if (typeof b.mint !== "string" || !isSolanaAddress(b.mint)) throw bad("coin");
      if (b.owner !== undefined && (typeof b.owner !== "string" || !isSolanaAddress(b.owner))) throw bad("owner");
      if (typeof b.uiTokenAmount?.amount !== "string" || !/^\d{1,20}$/.test(b.uiTokenAmount.amount)) throw bad("amount");
      const k = `${b.accountIndex}:${b.mint}`;
      const c = at.get(k) ?? { index: b.accountIndex, account, mint: b.mint, owner: null, delta: 0n };
      // The owner after the transaction is the one that matters; before it, only when the account was closed.
      if (b.owner !== undefined && (sign > 0n || c.owner === null)) c.owner = b.owner;
      if (sign > 0n && b.owner === undefined) c.owner = null;
      c.delta += sign * BigInt(b.uiTokenAmount.amount);
      at.set(k, c);
    }
  };
  add(raw.meta.preTokenBalances, -1n);
  add(raw.meta.postTokenBalances, 1n);
  return { id, slot: raw.slot, succeeded: true, signers, changes: [...at.values()].filter((c) => c.delta !== 0n).sort((x, y) => x.index - y.index || (x.mint < y.mint ? -1 : 1)) };
}

const print = (t: SolanaTx) => JSON.stringify([t.id, t.slot, t.succeeded, t.signers, t.changes.map((c) => [c.index, c.account, c.mint, c.owner, c.delta.toString()])]);

export class SolanaNode {
  constructor(private readonly rpc: JsonRpc) {}
  async tx(id: string, commitment: "confirmed" | "finalized"): Promise<SolanaTx | null> {
    if (!isSolanaTxId(id)) throw new RangeError("not a Solana transaction id");
    return parseSolanaTx(id, await this.rpc.call<RawTx>("getTransaction", [id, { encoding: "jsonParsed", commitment, maxSupportedTransactionVersion: 0 }]));
  }
  async slot(commitment: "confirmed" | "finalized" = "confirmed"): Promise<number> {
    const n = await this.rpc.call<number>("getSlot", [{ commitment }]);
    if (!Number.isSafeInteger(n) || n <= 0) throw new SolanaError("malformed slot");
    return n;
  }
  /** Which network this node is on, by its first block. */
  async genesis(): Promise<string> {
    return this.rpc.call<string>("getGenesisHash", []);
  }
  /** Each token account's balance, null where it doesn't exist. Used only to know where to look. */
  async balances(accounts: readonly string[]): Promise<(bigint | null)[]> {
    const out: (bigint | null)[] = [];
    for (let i = 0; i < accounts.length; i += 100) {
      const page = accounts.slice(i, i + 100);
      const r = await this.rpc.call<{ value?: ({ data?: { parsed?: { info?: { tokenAmount?: { amount?: string } } } } } | null)[] }>("getMultipleAccounts", [page, { encoding: "jsonParsed", commitment: "confirmed" }]);
      if (!Array.isArray(r?.value) || r.value.length !== page.length) throw new SolanaError("malformed accounts");
      for (const v of r.value) {
        const amount = v?.data?.parsed?.info?.tokenAmount?.amount;
        out.push(typeof amount === "string" && /^\d{1,20}$/.test(amount) ? BigInt(amount) : null);
      }
    }
    return out;
  }
  /** Transactions naming an account, newest first, down to (not including) `until`. */
  async history(account: string, until?: string, maxPages = 10): Promise<{ items: { id: string; slot: number; failed: boolean; final: boolean }[]; complete: boolean }> {
    const items: { id: string; slot: number; failed: boolean; final: boolean }[] = [];
    for (let page = 0; page < maxPages; page++) {
      const before = items.at(-1)?.id;
      const r = await this.rpc.call<{ signature: string; slot: number; err: unknown; confirmationStatus?: string | null }[]>("getSignaturesForAddress", [account, { commitment: "confirmed", limit: 1_000, ...(before ? { before } : {}), ...(until ? { until } : {}) }]);
      if (!Array.isArray(r) || r.some((x) => !isSolanaTxId(x?.signature) || !Number.isSafeInteger(x.slot) || !("err" in x))) throw new SolanaError("malformed history");
      items.push(...r.map((x) => ({ id: x.signature, slot: x.slot, failed: x.err !== null, final: x.confirmationStatus === "finalized" })));
      if (r.length < 1_000) return { items, complete: true };
    }
    return { items, complete: false };
  }
  /** An ordinary wallet that already exists: owned by the system program, holding no program data. */
  async isWallet(address: string): Promise<boolean> {
    key32(address);
    const r = await this.rpc.call<{ value?: { owner?: string; executable?: boolean; space?: number; data?: unknown; lamports?: number } | null }>("getAccountInfo", [address, { encoding: "base64", commitment: "finalized" }]);
    if (!r || !("value" in r)) throw new SolanaError("malformed account");
    const v = r.value;
    if (!v) return false;
    const empty = Array.isArray(v.data) ? v.data[0] === "" : false;
    return v.owner === SYSTEM_PROGRAM && v.executable === false && empty && (v.lamports ?? 0) > 0;
  }
}

/* ---------- 2 and 3. watching ---------- */

export type SolanaDeposit = { to: string; txHash: string; logIndex: number; token: string; amount: bigint; senders: string[]; depth: number; canonical: boolean; succeeded: boolean; seenAt: Date };

const FINAL = CHAINS.solana.confirmations;
/** A transaction can only land within about 150 blocks of being signed; well past that, one nobody knows is gone. */
const GONE_AFTER_SLOTS = 300;
/** Less than a cent: only used to clutter a checkout. */
const DUST = 10_000n;

type Account = { address: string; account: string; read: bigint | null; until?: string; queue: string[]; done: Set<string> };
type Known = { t: SolanaDeposit; id: string; slot: number };

export class SolanaWatcher {
  private readonly accounts = new Map<string, Account>();
  /** Payments reported and not yet final. */
  private readonly open = new Map<string, Known>();

  constructor(
    private readonly primary: SolanaNode,
    private readonly witness: SolanaNode,
    private readonly opts: {
      now?: () => Date;
      /** Transactions read per address on each pass, so one flooded address can't hold up the others. */
      perPass?: number;
      held?: (x: { txid: string; reason: string }) => void;
    } = {},
  ) {}

  private held(txid: string, reason: string): void {
    this.opts.held?.({ txid, reason });
  }

  /** Reads every address and returns what changed: new payments, final ones, and ones that never landed. */
  async poll(addresses: readonly string[]): Promise<SolanaDeposit[]> {
    const out: SolanaDeposit[] = [];
    const mine = new Set(addresses);
    for (const [k, a] of this.accounts) if (!mine.has(a.address)) this.accounts.delete(k);
    for (const [k, x] of this.open) if (!mine.has(x.t.to)) this.open.delete(k);
    for (const address of addresses)
      for (const mint of SOLANA_COINS) {
        const account = tokenAccountOfCached(address, mint);
        if (!this.accounts.has(account)) this.accounts.set(account, { address, account, read: null, queue: [], done: new Set() });
      }
    if (!this.accounts.size) return out;
    const tip = await this.primary.slot();
    const list = [...this.accounts.values()];
    const balances = await this.primary.balances(list.map((a) => a.account));

    for (const [i, a] of list.entries()) {
      const balance = balances[i] ?? null;
      // One address failing to read must not stop the rest.
      try {
        if (balance !== null && balance > 0n && balance !== a.read) {
          const h = await this.primary.history(a.account, a.until);
          if (!h.complete) this.held(a.account, "this address has been flooded with transactions: a person should check it");
          const fresh = h.items.filter((x) => !x.failed && !a.done.has(x.id) && !a.queue.includes(x.id)).reverse();
          a.queue.push(...fresh.map((x) => x.id));
          const newest = h.items.find((x) => x.final);
          if (h.complete && newest) a.until = newest.id;
          a.read = balance;
        }
        for (const id of a.queue.slice(0, this.opts.perPass ?? 25)) {
          const settled = await this.look(id, a, tip, out);
          if (settled) {
            a.queue = a.queue.filter((x) => x !== id);
            a.done.add(id);
            if (a.done.size > 2_000) a.done.delete(a.done.values().next().value as string);
          }
        }
        // Still waiting ones go to the back, so a stuck one can't block those behind it.
        if (a.queue.length > (this.opts.perPass ?? 25)) a.queue.push(...a.queue.splice(0, this.opts.perPass ?? 25));
      } catch (err) {
        this.held(a.account, `couldn't be read: ${(err as Error).message}`);
        // Read again from the start of this step next time.
        a.read = null;
      }
    }
    return out;
  }

  /** One transaction on one of our accounts. True once nothing more can change about it. */
  private async look(id: string, a: Account, tip: number, out: SolanaDeposit[]): Promise<boolean> {
    const tx = await this.primary.tx(id, "confirmed");
    const prior = [...this.open.values()].find((k) => k.id === id && k.t.to === a.address && tokenAccountOfCached(a.address, k.t.token) === a.account);
    const key = `${id}:${a.account}`;
    if (!tx) {
      // Seen before, and now neither provider knows it, long after it could still land: taken back.
      if (prior && tip - prior.slot > GONE_AFTER_SLOTS && (await this.witness.tx(id, "confirmed")) === null) {
        this.open.delete(key);
        out.push({ ...prior.t, canonical: false, depth: 0 });
        return true;
      }
      return false;
    }
    const c = tx.succeeded ? tx.changes.find((x) => x.account === a.account) : undefined;
    const credit = c && c.delta > 0n ? c : undefined;
    if (credit && credit.owner === null) {
      this.held(id, "the node didn't say who owns the account it paid");
      return false;
    }
    const isPayment = !!credit && credit.owner === a.address && credit.mint !== undefined && SOLANA_COINS.includes(credit.mint) && credit.delta >= DUST;
    const final = await this.finalOnBoth(id, isPayment || !!prior);
    if (!isPayment) {
      if (prior && final) {
        this.open.delete(key);
        out.push({ ...prior.t, canonical: false, depth: 0 });
      }
      return final !== null;
    }
    const seen = final ?? tx;
    const paid = seen.changes.find((x) => x.account === a.account) as SolanaChange;
    const t: SolanaDeposit = {
      to: a.address,
      txHash: id,
      logIndex: paid.index,
      token: paid.mint,
      amount: paid.delta,
      senders: this.senders(seen, paid),
      depth: final ? FINAL : Math.min(FINAL - 1, Math.max(1, tip - tx.slot)),
      canonical: true,
      succeeded: true,
      seenAt: prior?.t.seenAt ?? this.opts.now?.() ?? new Date(),
    };
    if (!prior || prior.t.depth !== t.depth) out.push(t);
    if (final) this.open.delete(key);
    else this.open.set(key, { t, id, slot: tx.slot });
    return !!final;
  }

  /** The transaction as finalized, when both providers give exactly the same account of it. Null until then. */
  private async finalOnBoth(id: string, tell: boolean): Promise<SolanaTx | null> {
    const a = await this.primary.tx(id, "finalized");
    if (!a) return null;
    let why: string;
    try {
      const b = await this.witness.tx(id, "finalized");
      if (b && print(a) === print(b)) return a;
      why = b ? "the two providers describe it differently" : "the second provider doesn't show it as final yet";
    } catch (err) {
      why = `the second provider didn't answer: ${(err as Error).message}`;
    }
    if (tell) this.held(id, why);
    return null;
  }

  /** Everyone whose balance of this coin fell, and everyone who signed. None known means the engine holds it for a person. */
  private senders(tx: SolanaTx, paid: SolanaChange): string[] {
    const from = tx.changes.filter((c) => c.mint === paid.mint && c.delta < 0n);
    if (!from.length || from.some((c) => c.owner === null || c.owner === paid.owner)) return [];
    return [...new Set([...from.map((c) => c.owner as string), ...tx.signers])];
  }

  /**
   * One transaction as transfers between wallets, for our own payouts, refunds and what customers report. Depth is
   * final only when both providers agree. With several senders of one coin, who paid whom can't be told, so `from` is empty.
   */
  async transfersInTx(id: string): Promise<(ChainTransfer & { senders: string[]; seenAt: Date })[]> {
    if (!isSolanaTxId(id)) return [];
    const final = await this.finalOnBoth(id, false);
    const tx = final ?? (await this.primary.tx(id, "confirmed"));
    if (!tx || !tx.succeeded) return [];
    const now = this.opts.now?.() ?? new Date();
    return tx.changes
      .filter((c) => c.delta > 0n && c.owner !== null)
      .map((c) => {
        const from = [...new Set(tx.changes.filter((x) => x.mint === c.mint && x.delta < 0n).map((x) => x.owner))];
        return { chain: "solana" as const, txHash: id, logIndex: c.index, token: c.mint, from: from.length === 1 && from[0] ? from[0] : "", to: c.owner as string, amount: c.delta, depth: final ? FINAL : 1, canonical: true, succeeded: true, senders: this.senders(tx, c), seenAt: now };
      });
  }

  /** Can this address be paid? Only a wallet that exists on both providers: Solana addresses carry no typo check. */
  async isWallet(address: string): Promise<boolean> {
    const [a, b] = await Promise.all([this.primary.isWallet(address), this.witness.isWallet(address)]);
    return a && b;
  }
}

const cache = new Map<string, string>();
function tokenAccountOfCached(owner: string, mint: string): string {
  const k = `${owner}:${mint}`;
  const hit = cache.get(k);
  if (hit) return hit;
  if (cache.size > 20_000) cache.clear();
  const v = tokenAccountOf(owner, mint);
  cache.set(k, v);
  return v;
}

/** Solana's main network, by its first block. Anything else is a test network, whose coins are worth nothing. */
export const SOLANA_MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** Both providers answer, are on the main network, and are within a few minutes of each other. Throws otherwise. */
export async function checkSolanaNodes(a: SolanaNode, b: SolanaNode, genesis = SOLANA_MAINNET_GENESIS): Promise<void> {
  const [ga, gb, sa, sb] = await Promise.all([a.genesis(), b.genesis(), a.slot("finalized"), b.slot("finalized")]);
  if (ga !== genesis || gb !== genesis) throw new Error("a provider isn't on Solana's main network");
  if (Math.abs(sa - sb) > 500) throw new Error(`the two providers are ${Math.abs(sa - sb)} slots apart`);
}

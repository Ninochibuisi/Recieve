/**
 * The sandbox: payments without money.
 *
 * Nothing here signs anything or touches a network. A simulated chain records the transfers a real
 * signer's transactions would make, and the simulator feeds a made-up customer payment into the
 * engine's normal path. From there the engine runs the same checks, states and webhooks as live:
 * the deposit must be deep enough and succeed, the forward must come from the right wallet in our
 * own transaction, and so on. Only a sandbox engine (never a live one) accepts these calls.
 */
import { randomBytes } from "node:crypto";
import {
  BoundedMap,
  CHAINS,
  centsToUnits,
  confirmationsFor,
  findVerified,
  type AddressScreeningPort,
  type ChainId,
  type ChainTransfer,
  type SessionState,
  type SignerPort,
  type TokenFacts,
  type TokenScreeningPort,
} from "@recievr/core";
import { EngineError, payoutAssetOn, type RecievrEngine, type Session } from "./engine.js";
import { confirmOutgoing } from "./outgoing.js";

/** Deep enough for every network's confirmation rule. */
const DEEP = 100_000;

/** Made-up customers. Payments "from" the flagged one are held, as a sanctioned sender's would be. */
export const SANDBOX_PAYER = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
export const SANDBOX_FLAGGED_PAYER = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
/** Where simulated conversions come from: stands in for an exchange pool. */
const SANDBOX_POOL = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955";

export const SIMULATED_OUTCOMES = ["paid", "underpaid", "overpaid", "expired", "reorged", "held", "wrong_network"] as const;
export type SimulatedOutcome = (typeof SIMULATED_OUTCOMES)[number];

type Leg = Pick<ChainTransfer, "token" | "from" | "to" | "amount">;

/** Senders outside the sandbox's books: made-up customers and the stand-in pool have unlimited funds. */
const OUTSIDE = new Set([SANDBOX_PAYER, SANDBOX_FLAGGED_PAYER, SANDBOX_POOL].map((a) => a.toLowerCase()));

/**
 * A chain that exists only in memory, holding what the sandbox signer "sent". It keeps balances, so,
 * like a real chain, nothing can be moved from an address that doesn't hold it: a payment that was
 * reorganised away can't then be collected or forwarded.
 */
export class SandboxChain {
  private readonly txs = new BoundedMap<string, ChainTransfer[]>(200_000);
  private readonly balances = new BoundedMap<string, bigint>(200_000);

  constructor(private readonly hotWallets: Partial<Record<ChainId, string>>) {}

  private static key(chain: ChainId, token: string, address: string): string {
    return `${chain}:${token.toLowerCase()}:${address.toLowerCase()}`;
  }

  /** What `address` holds of `token`, by the sandbox's books. */
  balanceOf(chain: ChainId, token: string, address: string): bigint {
    return this.balances.get(SandboxChain.key(chain, token, address)) ?? 0n;
  }

  private book(chain: ChainId, legs: readonly Leg[], sign: 1n | -1n): void {
    for (const l of legs) {
      if (!OUTSIDE.has(l.from.toLowerCase())) this.balances.set(SandboxChain.key(chain, l.token, l.from), this.balanceOf(chain, l.token, l.from) - sign * l.amount);
      this.balances.set(SandboxChain.key(chain, l.token, l.to), this.balanceOf(chain, l.token, l.to) + sign * l.amount);
    }
  }

  /**
   * Records one transaction and returns its made-up hash. Every leg succeeds and is final at once.
   * Refused, as a real chain would revert it, if any sender doesn't hold what it sends.
   */
  record(chain: ChainId, legs: Leg[]): { txHash: string } {
    const need = new Map<string, bigint>();
    for (const l of legs) {
      if (l.amount <= 0n) throw new Error("sandbox: a transfer must move something");
      if (OUTSIDE.has(l.from.toLowerCase())) continue;
      const k = SandboxChain.key(chain, l.token, l.from);
      need.set(k, (need.get(k) ?? 0n) + l.amount);
    }
    for (const [k, amount] of need) if ((this.balances.get(k) ?? 0n) < amount) throw new Error("sandbox: the sending address doesn't hold enough for this transaction");
    const txHash = `0x${randomBytes(32).toString("hex")}`;
    this.txs.set(`${chain}:${txHash}`, legs.map((l, logIndex) => ({ ...l, chain, txHash, logIndex, depth: DEEP, canonical: true, succeeded: true })));
    this.book(chain, legs, 1n);
    return { txHash };
  }

  /** The block holding this transaction falls off the chain: it no longer counts, and its money goes back. */
  reorg(chain: ChainId, txHash: string): void {
    const k = `${chain}:${txHash.toLowerCase()}`;
    const legs = this.txs.get(k);
    if (!legs || !legs[0]?.canonical) return;
    this.book(chain, legs, -1n);
    this.txs.set(k, legs.map((l) => ({ ...l, canonical: false, depth: 0 })));
  }

  readonly transfersInTx = async (chain: ChainId, txHash: string): Promise<ChainTransfer[]> => this.txs.get(`${chain}:${txHash.toLowerCase()}`) ?? [];

  /**
   * A signer for the sandbox. It holds no keys and moves nothing: each request becomes a simulated
   * transaction with the transfers a real signer's would make. A conversion delivers its minimum out,
   * the least the real one could, so integrations are tested against the worst accepted case.
   */
  readonly signer: SignerPort = {
    convert: async (r) => {
      // What goes into the pool leaves the deposit address (or the shared wallet) on the paying chain.
      const from = r.source?.address ?? this.hotWallets[r.chain];
      if (!from) throw new Error(`no sandbox wallet on ${r.chain}`);
      if (r.chain === r.to.chain) return this.record(r.chain, [{ token: r.from.address, from, to: SANDBOX_POOL, amount: r.amountIn }, { token: r.to.address, from: SANDBOX_POOL, to: r.recipient, amount: r.minOut }]);
      this.record(r.chain, [{ token: r.from.address, from, to: SANDBOX_POOL, amount: r.amountIn }]);
      return this.record(r.to.chain, [{ token: r.to.address, from: SANDBOX_POOL, to: r.recipient, amount: r.minOut }]);
    },
    collect: async (r) => this.record(r.chain, [{ token: r.token.address, from: r.source.address, to: r.recipient, amount: r.amount }]),
    forward: async (p) => {
      const from = p.from ?? this.hotWallets[p.chain];
      if (!from) throw new Error(`no sandbox wallet on ${p.chain}`);
      return this.record(p.chain, [{ token: p.token, from, to: p.to, amount: p.merchantAmount }]);
    },
  };
}

/** Screening for the sandbox: the made-up flagged payer is flagged; everything else goes to `base`. */
export function sandboxScreening(base?: AddressScreeningPort): AddressScreeningPort {
  return { isFlagged: async (chain, address) => address.toLowerCase() === SANDBOX_FLAGGED_PAYER.toLowerCase() || ((await base?.isFlagged(chain, address)) ?? false) };
}

/** States a checkout leaves only with a person or a new payment. */
/**
 * Token checks for the sandbox. Verified dollar stablecoins always hold their dollar, so a test payment
 * doesn't depend on live price feeds or the day's market; every other coin is checked by `base` as live.
 */
export function sandboxTokens(base: TokenScreeningPort): TokenScreeningPort {
  return {
    async facts(chain, address) {
      const token = findVerified(chain, address);
      if (token?.class !== "usd-stable") return base.facts(chain, address);
      const f: TokenFacts = { token, verified: true, blocklisted: false, feeOnTransfer: false, rebasing: false, agreeingPriceSources: 2, liquidityCents: 1e12, parityDeviationBps: 0 };
      return f;
    },
  };
}

const AT_REST: ReadonlySet<SessionState> = new Set<SessionState>(["settled", "expired", "underpaid", "held", "refunded", "failed"]);

/** Simulated customer payments for sandbox checkouts. */
export class SandboxSimulator {
  constructor(
    private readonly engine: RecievrEngine,
    readonly chain: SandboxChain,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Makes `outcome` happen to a checkout of the project holding `apiKey`, then runs the checkout as far
   * as it goes on its own. If the customer hasn't picked a coin yet, they pay in the coin the project
   * is paid in, to a one-time address.
   */
  async simulate(apiKey: string, sessionId: string, outcome: SimulatedOutcome): Promise<Session> {
    if (!(SIMULATED_OUTCOMES as readonly string[]).includes(outcome)) throw new EngineError("INVALID_REQUEST", `outcome must be one of: ${SIMULATED_OUTCOMES.join(", ")}`);
    let s = await this.engine.sandboxSession(apiKey, sessionId);
    if (s.state !== "open" && s.state !== "awaiting_payment") throw new EngineError("SESSION_CLOSED", "this checkout already has a payment or has ended; create a new one to simulate again");
    if (outcome === "expired") return this.engine.sandboxExpire(apiKey, sessionId);

    if (!s.quote || s.quote.mode !== "deposit" || !s.quote.depositAddress || s.quote.expiresAt <= this.now()) {
      s = await this.engine.sandboxQuote(apiKey, sessionId, { chain: s.settlementToken.chain, token: s.settlementToken.address, mode: "deposit" });
    }
    const q = s.quote;
    if (!q?.depositAddress) throw new EngineError("QUOTE_REFUSED", "this checkout has no address to pay to");
    if (CHAINS[q.token.chain].family !== "evm") throw new EngineError("INVALID_REQUEST", "simulated payments run on EVM networks for now");

    if (outcome === "wrong_network") {
      // The right address and amount, on another network the project is paid out on.
      const m = await this.engine.merchant(s.merchantId);
      const other = (Object.keys(m.networkPayouts ?? {}) as ChainId[]).find((c) => c !== q.token.chain) ?? (m.settlement.chain !== q.token.chain ? m.settlement.chain : undefined);
      const coin = other && payoutAssetOn(other, q.token.symbol);
      if (!other || !coin) throw new EngineError("INVALID_REQUEST", "add a payout address on a second network first, then simulate a payment sent there by mistake");
      const units = centsToUnits(s.amountCents, coin.decimals);
      const tx = this.chain.record(other, [{ token: coin.address, from: SANDBOX_PAYER, to: q.depositAddress, amount: units }]);
      await this.engine.ingestDeposit(other, q.depositAddress, { txHash: tx.txHash, logIndex: 0, token: coin.address, amount: units, senders: [SANDBOX_PAYER], succeeded: true, seenAt: this.now(), depth: confirmationsFor(other, s.amountCents), canonical: true });
      return this.run(apiKey, sessionId);
    }

    const amount = outcome === "underpaid" ? q.payAmount / 2n : outcome === "overpaid" ? (q.payAmount * 11n) / 10n : q.payAmount;
    // A reorg can only happen while a payment is still shallow; at full depth it is final.
    const depth = outcome === "reorged" ? 1 : confirmationsFor(q.token.chain, s.amountCents);
    const deposit = this.chain.record(q.token.chain, [{ token: q.token.address, from: outcome === "held" ? SANDBOX_FLAGGED_PAYER : SANDBOX_PAYER, to: q.depositAddress, amount }]);
    const base = { txHash: deposit.txHash, logIndex: 0, token: q.token.address, amount, senders: [outcome === "held" ? SANDBOX_FLAGGED_PAYER : SANDBOX_PAYER], succeeded: true, seenAt: this.now() };
    await this.engine.ingestDeposit(q.token.chain, q.depositAddress, { ...base, depth, canonical: true });

    if (outcome === "reorged") {
      // Seen while still confirming, then the block holding it falls off the chain.
      await this.engine.sandboxAdvance(apiKey, sessionId);
      this.chain.reorg(q.token.chain, deposit.txHash);
      await this.engine.ingestDeposit(q.token.chain, q.depositAddress, { ...base, depth: 0, canonical: false });
    }
    // A short payment is decided when the payment window closes, so close it.
    if (outcome === "underpaid") {
      await this.engine.sandboxAdvance(apiKey, sessionId);
      return this.engine.sandboxExpire(apiKey, sessionId).then(() => this.run(apiKey, sessionId));
    }
    return this.run(apiKey, sessionId);
  }

  /** Lets the checkout move on its own: payment checks, collection or conversion, the payout, webhooks. */
  private async run(apiKey: string, sessionId: string): Promise<Session> {
    let s = await this.engine.sandboxAdvance(apiKey, sessionId);
    for (let round = 0; round < 8 && !AT_REST.has(s.state); round++) {
      const before = `${s.state}:${s.conversion?.hashes.length ?? 0}:${s.forward?.hashes.length ?? 0}`;
      await confirmOutgoing(this.engine, s, this.chain.transfersInTx);
      s = await this.engine.sandboxAdvance(apiKey, sessionId);
      if (`${s.state}:${s.conversion?.hashes.length ?? 0}:${s.forward?.hashes.length ?? 0}` === before) break;
    }
    return s;
  }
}

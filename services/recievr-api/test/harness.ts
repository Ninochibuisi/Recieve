/** An API with real stores (in-process Postgres) and fake chain, prices and signer. No network. */
import { PGlite } from "@electric-sql/pglite";
import { findVerified, type ChainId, type Route, type Token, type TokenFacts } from "@recievr/core";
import { RecievrEngine, PayoutService, SandboxChain, SandboxSimulator, SqlPayoutStore, SqlStore, sandboxScreening, type EnginePorts, type SqlClient } from "@recievr/engine";
import { buildWalletTx, settlementXpubFor, XpubAddresses } from "@recievr/chain";
import { buildServer } from "../src/server.js";
import type { LocalRates } from "../src/local-prices.js";
import type { LocalService } from "../src/local.js";
import type { CardService } from "../src/cards.js";
import type { HoldService } from "../src/hold.js";

export const ORIGIN = "https://checkout.recievr.test";
export const ADMIN = "admin-token-for-tests-0123456789abcdef";

function pglite(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

const depositAt = (i: number) => `0x${i.toString(16).padStart(40, "a")}`.replace(/^0xa/, "0x9");

export const ROUTER = "0x5FbDB2315678afecb367f032d93F642f64180aa3";

export async function harness(opts: { wallet?: boolean; siteUrl?: string; sandbox?: boolean; livemode?: boolean; freshPayouts?: boolean; checkoutDist?: string; /** Where customers open the checkout, when a test serves it for real. */ origin?: string; localRates?: () => LocalRates | null; solanaWallets?: string[]; /** Local payments, given the engine once it exists. */ local?: { at: { chain: ChainId; address: string; token: string }; held: (id: string) => Promise<boolean>; service: (e: RecievrEngine) => LocalService }; /** Card payments, given the engine once it exists. */ cards?: { held: (id: string) => Promise<boolean>; service: (e: RecievrEngine, now: () => Date) => CardService }; /** Protected payments, the same way. */ hold?: { at: { chain: ChainId; address: string; token: string }; held: (id: string) => Promise<boolean>; service: (e: RecievrEngine) => HoldService } } = {}) {
  const db = new PGlite();
  const store = new SqlStore(pglite(db));
  await store.migrate();
  const payoutStore = new SqlPayoutStore(pglite(db));
  await payoutStore.migrate();
  let t = Date.now();
  let n = 0;
  let idx = 0;
  const HOT = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
  const sandboxChain = opts.sandbox ? new SandboxChain({ arbitrum: HOT, base: HOT }) : null;
  const ports: EnginePorts = {
    clock: { now: () => new Date(t) },
    random: { id: (p) => `${p}_${String(++n).padStart(12, "0")}`, float: () => 0 },
    tokens: {
      async facts(chain, address): Promise<TokenFacts | null> {
        const token = findVerified(chain, address);
        if (!token) return null;
        return { token, verified: true, blocklisted: false, feeOnTransfer: false, rebasing: false, agreeingPriceSources: 3, liquidityCents: 1e12, ...(token.class === "usd-stable" ? { parityDeviationBps: 1 } : {}) };
      },
    },
    routes: {
      async route(from: Token, _to: Token, amountIn: bigint): Promise<Route> {
        const usd = from.symbol === "ARB" ? 120_000n : 1_000_000n; // micro-dollars per unit
        return { amountIn, expectedOut: (amountIn * usd) / 10n ** BigInt(from.decimals), priceImpactBps: 5, crossChain: false, validUntil: new Date(t + 30_000), source: "pool" };
      },
    },
    screening: opts.sandbox ? sandboxScreening() : { isFlagged: async () => false },
    // One key for every EVM network, as on a real server: the same index is the same address on each.
    deposits: { allocate: async () => ({ address: depositAt(++idx), derivationIndex: idx }), addressAt: (_c, i) => depositAt(i) },
    signer: sandboxChain ? sandboxChain.signer : { convert: async () => ({ txHash: "0x" + "c".repeat(64) }), forward: async () => ({ txHash: "0x" + "f".repeat(64) }) },
    resolver: { resolve: async () => ["93.184.215.14"] },
    webhooks: { post: async () => 200 },
    ...(opts.local ? { localHeld: opts.local.held } : {}),
    ...(opts.cards ? { cardHeld: opts.cards.held } : {}),
    ...(opts.hold ? { holdHeld: opts.hold.held } : {}),
    ...(opts.solanaWallets ? { walletExists: async (_c: unknown, a: string) => (opts.solanaWallets as string[]).includes(a) } : {}),
    // A fresh payout address per payment from the project's own xpub, as runtime.ts gives a real server.
    ...(opts.freshPayouts
      ? {
          checkXpub: (chain, xpub, address) => settlementXpubFor(chain, xpub, address),
          payTo: async (m) => new XpubAddresses({ [m.settlement.chain]: m.settlementXpub as string }, async () => 0).derive(m.settlement.chain, ++idx),
        }
      : {}),
  };
  const engine = new RecievrEngine(ports, { pepper: "p".repeat(40), checkoutBase: opts.origin ?? ORIGIN, routers: opts.wallet ? { arbitrum: ROUTER } : {}, hotWallets: { arbitrum: HOT, base: HOT }, depositChains: ["arbitrum", "base", ...(opts.solanaWallets ? (["solana"] as const) : [])], ...(opts.local ? { local: opts.local.at } : {}), ...(opts.hold ? { hold: opts.hold.at } : {}), ...(opts.siteUrl ? { siteUrl: opts.siteUrl } : {}), ...(opts.livemode ? { livemode: true } : {}), ...(opts.sandbox ? { sandbox: true, forwardDelayMinSeconds: 0, forwardDelayMaxSeconds: 0 } : {}) }, store);
  const payouts = new PayoutService(engine, ports, store, payoutStore, { pepper: "p".repeat(40), hotWallets: { arbitrum: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" } });
  const cards = opts.cards?.service(engine, () => new Date(t));
  const app = buildServer({
    engine,
    payouts,
    prices: { price: async (s: string) => ({ ok: true as const, microUsd: s === "ARB" ? 120_000n : 1_000_000n, sources: 2, spreadBps: 1, sourceNames: ["test"] }) },
    checkoutOrigin: opts.origin ?? ORIGIN,
    depositChains: ["arbitrum", "base"],
    ...(opts.checkoutDist ? { checkoutDist: opts.checkoutDist } : {}),
    walletChains: opts.wallet ? ["arbitrum"] : [],
    // Paying in the settlement token itself needs no route, so no node is asked.
    ...(opts.wallet ? { walletTx: (p: Parameters<typeof buildWalletTx>[1]) => buildWalletTx({} as never, p) } : {}),
    slippageBps: 50,
    ...(opts.localRates ? { localRates: opts.localRates } : {}),
    adminToken: ADMIN,
    ...(opts.local ? { local: opts.local.service(engine) } : {}),
    ...(cards ? { cards } : {}),
    ...(opts.hold ? { hold: opts.hold.service(engine) } : {}),
    production: false,
    ...(sandboxChain ? { sandbox: new SandboxSimulator(engine, sandboxChain, () => new Date(t)) } : {}),
  });
  await app.ready();

  const merchant = async (name = "Northwind Audio", address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", extra: Record<string, unknown> = {}) => {
    const r = await app.inject({
      method: "POST",
      url: "/v1/merchants",
      headers: { "x-admin-token": ADMIN },
      payload: { name, domain: "northwind.example", webhook_url: "https://northwind.example/hooks", allowed_origins: ["https://northwind.example"], settlement: { chain: "arbitrum", symbol: "USDC", address }, ...extra },
    });
    if (r.statusCode !== 201) throw new Error(`merchant: ${r.statusCode} ${r.body}`);
    return r.json() as { id: string; api_key: string };
  };
  const session = async (key: string, idem = `idem-${++n}-xxxx`) => {
    const r = await app.inject({ method: "POST", url: "/v1/sessions", headers: { authorization: `Bearer ${key}`, "idempotency-key": idem }, payload: { amount_cents: 12_900, reference: "Order 1042" } });
    return r.json() as { id: string; client_token: string };
  };
  return { app, engine, store, db: pglite(db), payouts, payoutStore, merchant, session, advance: (ms: number) => (t += ms) };
}

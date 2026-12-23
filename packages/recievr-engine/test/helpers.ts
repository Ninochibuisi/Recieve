/** A simulated world for engine tests: fake chain, signer, wallets and webhooks. */
import { CHAINS, NATIVE, SignerPending, findVerified, toChecksumAddress, sessionRef, settlementAsset, type ChainId, type DepositTransfer, type RouterPaidEvent, type Token, type TokenFacts } from "@recievr/core";
import { RecievrEngine, type EnginePorts, type EngineStore } from "../src/index.js";

/* ---------- a simulated world ---------- */

export const ROUTER = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
export const HOT_TRON = "TPxHkrhCkT8gqx6k6MsVK6UvpFJuhKkkv9";
export const HOT_ARB = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
export const MERCHANT_ADDR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
export const DEPOSIT_TRON = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf";
/** A stand-in forwarder address for a checkout reference (the last 20 bytes, checksummed). */
export const tunnelAddr = (ref: string) => toChecksumAddress(`0x${ref.slice(-40)}`);
/** A stand-in company wallet for index i (a valid checksummed address). */
export const vaultAddr = (i: number) => ["0x90F79bf6EB2c4f870365E785982E1f101E93b906", "0x976EA74026E726554dB657fA54763abd0C3a0aa9", "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"][i - 1] as string;
export const usdcArb = settlementAsset("arbitrum", "USDC");
export const usdtTron = settlementAsset("tron", "USDT");
export const ethArb = findVerified("arbitrum", NATIVE) as Token;

/** The real signer is a class: a method pulled off it and called alone loses `this`. The fake refuses the same way. */
function bound(self: unknown): void {
  if (!self || typeof (self as { forward?: unknown }).forward !== "function") throw new Error("signer method called without its signer");
}

export async function world(opts: { privateWebhookIp?: boolean; webhookStatus?: number; flagged?: string[]; signerFails?: boolean | "pending"; store?: EngineStore; allocate?: () => string; vaults?: boolean; tunnel?: boolean; forwardFails?: boolean; delay?: [number, number]; float?: () => number; aged?: boolean; site?: string; txs?: Map<string, (DepositTransfer & { to: string })[]>; lookupFails?: boolean; parityBps?: Record<string, number>; limits?: { max?: number; daily?: number }; nativeDeposits?: boolean } = {}) {
  let t = new Date("2026-12-02T12:00:00Z").getTime();
  let n = 0;
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  const signerCalls: string[] = [];
  const convertCalls: Parameters<EnginePorts["signer"]["convert"]>[0][] = [];
  const collectCalls: Parameters<NonNullable<EnginePorts["signer"]["collect"]>>[0][] = [];
  const forwardCalls: Parameters<EnginePorts["signer"]["forward"]>[0][] = [];
  const flushCalls: Parameters<NonNullable<EnginePorts["signer"]["flush"]>>[0][] = [];
  let vaultN = 0;
  const lookups: string[] = [];
  const ports: EnginePorts = {
    clock: { now: () => new Date(t) },
    random: { id: (p) => `${p}_${String(++n).padStart(10, "0")}`, float: opts.float ?? (() => 0) },
    tokens: {
      async facts(chain, address) {
        const token = findVerified(chain, address);
        if (!token) return null;
        const f: TokenFacts = { token, verified: true, blocklisted: false, feeOnTransfer: false, rebasing: false, agreeingPriceSources: 3, liquidityCents: 1e12 };
        if (token.class === "usd-stable") f.parityDeviationBps = opts.parityBps?.[token.symbol] ?? 2;
        return f;
      },
    },
    routes: {
      async route(from: Token, _to: Token, amountIn: bigint) {
        const usd = from.symbol === "ETH" ? 3000n : 1n;
        return { amountIn, expectedOut: usd * 1_000_000n, priceImpactBps: 3, crossChain: false, validUntil: new Date(t + 600_000) };
      },
    },
    screening: { isFlagged: async (_c, a) => (opts.flagged ?? []).includes(a) },
    deposits: { allocate: async () => ({ address: opts.allocate ? opts.allocate() : DEPOSIT_TRON, derivationIndex: 1 }) },
    signer: {
      async convert(r) {
        bound(this);
        signerCalls.push(`convert:${r.idempotencyKey}:${r.amountIn}`);
        convertCalls.push(r);
        if (opts.signerFails) throw opts.signerFails === "pending" ? new SignerPending("a person must approve this payout first", "approval") : new Error("policy refused");
        return { txHash: "0xconv1" };
      },
      async collect(r) {
        bound(this);
        signerCalls.push(`collect:${r.idempotencyKey}:${r.amount}`);
        collectCalls.push(r);
        if (opts.signerFails) throw opts.signerFails === "pending" ? new SignerPending("a person must approve this payout first", "approval") : new Error("policy refused");
        return { txHash: `0xcollect${collectCalls.length}` };
      },
      async forward(p) {
        bound(this);
        signerCalls.push(`forward:${p.idempotencyKey}:${p.to}:${p.merchantAmount}`);
        forwardCalls.push(p);
        if (opts.forwardFails) throw new Error("signer refused: only tunnel pushes");
        return { txHash: forwardCalls.length === 1 ? "0xfwd1" : `0xfwd${forwardCalls.length}` };
      },
      ...(opts.tunnel
        ? {
            async flush(this: unknown, r: Parameters<NonNullable<EnginePorts["signer"]["flush"]>>[0]) {
              bound(this);
              flushCalls.push(r);
              return { txHash: `0xflush${flushCalls.length}` };
            },
          }
        : {}),
    },
    ...(opts.tunnel ? { tunnel: { address: (chain: ChainId, i: { ref: string }) => (chain === "arbitrum" ? tunnelAddr(i.ref) : null) } } : {}),
    ...(opts.vaults ? { vaults: { address: (chain: ChainId, i: number) => (chain === "tron" ? null : vaultAddr(i)), next: async () => ++vaultN } } : {}),
    ...(opts.txs
      ? {
          txLookup: async (chain: ChainId, hash: string) => {
            lookups.push(`${chain}:${hash}`);
            if (opts.lookupFails) throw new Error("nodes unreachable");
            return opts.txs?.get(`${chain}:${hash}`) ?? [];
          },
        }
      : {}),
    resolver: { resolve: async () => (opts.privateWebhookIp ? ["169.254.169.254"] : ["93.184.215.14"]) },
    webhooks: {
      async post(url, _ip, headers, body) {
        sent.push({ url: url.toString(), headers, body });
        return opts.webhookStatus ?? 200;
      },
    },
  };
  const engine = new RecievrEngine(ports, {
    pepper: "p".repeat(40),
    checkoutBase: "https://checkout.recievr.test",
    routers: { arbitrum: ROUTER },
    hotWallets: { tron: HOT_TRON, arbitrum: HOT_ARB },
    // The engine doesn't care which network it is; these stand for networks a watcher reads.
    depositChains: ["tron", "arbitrum"],
    ...(opts.nativeDeposits ? { nativeDepositChains: ["arbitrum"] } : {}),
    forwardDelayMinSeconds: opts.delay?.[0] ?? 0,
    forwardDelayMaxSeconds: opts.delay?.[1] ?? 0,
    ...(opts.site ? { siteUrl: opts.site } : {}),
    ...(opts.limits?.max !== undefined ? { maxCheckoutCents: opts.limits.max } : {}),
    ...(opts.limits?.daily !== undefined ? { dailyCheckoutCents: opts.limits.daily } : {}),
  }, opts.store);
  const reg = await engine.registerMerchant({
    name: "Northwind Audio",
    domain: "northwind.example",
    webhookUrl: "https://northwind.example/hooks/recievr",
    allowedOrigins: ["https://northwind.example"],
    settlement: { chain: "arbitrum", symbol: "USDC", address: MERCHANT_ADDR },
  });
  // A merchant whose payout address is past its 24-hour wait, as most are.
  if (opts.aged) t += 25 * 3600_000;
  return {
    engine,
    reg,
    sent,
    signerCalls,
    convertCalls,
    forwardCalls,
    collectCalls,
    flushCalls,
    lookups,
    advance: (ms: number) => (t += ms),
    now: () => new Date(t),
  };
}

export async function newCheckout(w: Awaited<ReturnType<typeof world>>, cents = 12_900) {
  return w.engine.createSession(w.reg.apiKey, { amount_cents: cents, reference: "Order 1042" }, `idem-${Math.random().toString(36).slice(2, 12)}`);
}

export const routerEvent = (sessionId: string, over: Partial<RouterPaidEvent> = {}): RouterPaidEvent => ({
  chain: "arbitrum",
  emitter: ROUTER,
  ref: sessionRef(sessionId),
  payer: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  merchant: MERCHANT_ADDR,
  token: usdcArb.address,
  merchantAmount: 127_710_000n,
  feeAmount: 1_290_000n,
  txHash: "0xpay1",
  logIndex: 4,
  depth: 0,
  canonical: true,
  succeeded: true,
  ...over,
});

export const deposit = (over: Partial<DepositTransfer> = {}): DepositTransfer => ({
  txHash: "trx1",
  logIndex: 0,
  token: usdtTron.address,
  amount: 129_000_000n,
  senders: ["TJCnKsPa7y5okkXvQAidZBzqx3QyQ6sxMW"],
  depth: 0,
  canonical: true,
  succeeded: true,
  seenAt: new Date("2026-12-02T12:01:00Z"),
  ...over,
});


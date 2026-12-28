/** A sandbox engine with the simulated chain and signer, as the hosted sandbox runs it. */
import { findVerified, type TokenFacts } from "@recievr/core";
import { MemoryStore, RecievrEngine, SandboxChain, SandboxSimulator, sandboxScreening, type EnginePorts, type ReceiptMail } from "../src/index.js";

export const HOT = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
export const MERCHANT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

/** One key for every EVM network, as a real server's: the same index is the same address on each. */
const depositAt = (i: number) => `0x${i.toString(16).padStart(40, "a")}`.replace(/^0xa/, "0x9");

export async function sandboxWorld(opts: { sandbox?: boolean; vaults?: boolean; receipts?: { sent: ReceiptMail[]; fail?: () => boolean }; siteUrl?: string } = {}) {
  let t = new Date("2026-12-06T12:00:00Z").getTime();
  let n = 0;
  let idx = 0;
  let vaultN = -1;
  const sent: { url: string; body: string }[] = [];
  const chain = new SandboxChain({ arbitrum: HOT, base: HOT });
  const ports: EnginePorts = {
    clock: { now: () => new Date(t) },
    random: { id: (p) => `${p}_${String(++n).padStart(10, "0")}`, float: () => 0 },
    tokens: {
      async facts(c, address) {
        const token = findVerified(c, address);
        if (!token) return null;
        const f: TokenFacts = { token, verified: true, blocklisted: false, feeOnTransfer: false, rebasing: false, agreeingPriceSources: 3, liquidityCents: 1e12 };
        if (token.class === "usd-stable") f.parityDeviationBps = 2;
        return f;
      },
    },
    routes: { route: async (_f, _to, amountIn) => ({ amountIn, expectedOut: amountIn, priceImpactBps: 1, crossChain: false, validUntil: new Date(t + 600_000) }) },
    screening: sandboxScreening(),
    deposits: { allocate: async () => ({ address: depositAt(++idx), derivationIndex: idx }), addressAt: (_c, i) => depositAt(i) },
    signer: chain.signer,
    resolver: { resolve: async () => ["93.184.215.14"] },
    webhooks: { post: async (url, _ip, _headers, body) => (sent.push({ url: url.toString(), body }), 200) },
    // Each project's own company wallet, as a server with RECIEVR_VAULT_XPUB_<CHAIN> set gives it.
    ...(opts.receipts ? { receipts: { send: async (m: ReceiptMail) => (opts.receipts!.fail?.() ? false : (opts.receipts!.sent.push(m), true)) } } : {}),
    ...(opts.vaults ? { vaults: { address: (_c: string, i: number) => `0x${(0xc0ffee000 + i).toString(16).padStart(40, "0")}`, next: async () => ++vaultN } } : {}),
  };
  const store = new MemoryStore();
  const engine = new RecievrEngine(ports, { pepper: "p".repeat(40), checkoutBase: "https://pay.sandbox.test", routers: {}, hotWallets: { arbitrum: HOT, base: HOT }, depositChains: ["arbitrum", "base"], sandbox: opts.sandbox ?? true, forwardDelayMinSeconds: 0, forwardDelayMaxSeconds: 0, ...(opts.siteUrl ? { siteUrl: opts.siteUrl } : {}) }, store);
  const sim = new SandboxSimulator(engine, chain, () => new Date(t));
  const project = async (name = "Northwind Audio") =>
    engine.registerMerchant({ name, domain: "northwind.example", webhookUrl: "https://northwind.example/hooks", allowedOrigins: ["https://northwind.example"], settlement: { chain: "arbitrum", symbol: "USDC", address: MERCHANT } });
  const checkout = async (key: string) => engine.createSession(key, { amount_cents: 12_900, reference: "Order 1042" }, `idem-${++n}-xxxxxxxx`);
  const events = () => sent.map((h) => JSON.parse(h.body).type as string);
  return { engine, store, ports, chain, sim, project, checkout, events, sent, advance: (ms: number) => (t += ms) };
}

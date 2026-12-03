/**
 * Starts the Covanto API and its background loop:
 *   every few seconds: advance payments, send payouts, watch the chain for
 *   deposits and top-ups, and confirm our own outgoing transfers by hash.
 */
import { randomBytes } from "node:crypto";
import { CHAINS, NATIVE, VERIFIED_TOKENS, sameAddress, type ChainId, type Token } from "@covanto/core";
import { CatalogScreening, LivePrices, OnChainRoutes, ChainWatcher, XpubAddresses, buildSwap, defaultRpcs, quoteExactIn, transfersInTx } from "@covanto/chain";
import { CovantoEngine, PayoutService } from "@covanto/engine";
import { BlocklistScreening, HttpSigner, RefusingSigner, dnsResolver, httpsWebhooks } from "./adapters.js";
import { openRuntime } from "./runtime.js";
import { buildAdminServer } from "./admin-server.js";
import { NO_ALERTS, OwnerAuth } from "./owner.js";
import { smtpNotifier } from "./alerts.js";
import { loadConfig } from "./config.js";
import { buildServer } from "./server.js";

async function main() {
  const cfg = loadConfig();
  const { store, payoutStore, counter, owner, payTo, checkXpub, vaults, where, encrypted } = await openRuntime(cfg);
  console.log(`[covanto] records in ${where}; encrypted at rest: ${encrypted ? "yes" : "no (set COVANTO_DATA_KEY)"}`);

  const rpcs = defaultRpcs();
  const prices = new LivePrices(rpcs);
  const verified = await prices.init();
  console.log(`[covanto] price feeds verified on chain: ${verified.verified}${verified.dropped.length ? `; dropped: ${verified.dropped.join("; ")}` : ""}`);

  const deposits = new XpubAddresses(cfg.xpubs, (c) => counter.next(c));
  // Conversions: the exact swap is built from a fresh live quote, never below the agreed minimum, paying the company's own wallet.
  const prepareSwap = async (r: { chain: ChainId; from: Token; to: Token; amountIn: bigint; minOut: bigint; recipient: string }) => {
    const rpc = rpcs[r.chain];
    const hot = r.recipient;
    if (!rpc || !hot) throw new Error(`no node or wallet on ${r.chain}`);
    const q = await quoteExactIn(rpc, r.chain, r.from, r.to, r.amountIn);
    if (!q) throw new Error("no live route for this conversion right now");
    return buildSwap({ chain: r.chain, from: r.from, to: r.to, amountIn: r.amountIn, quote: q, slippageBps: 50, recipient: hot, deadline: Math.floor(Date.now() / 1000) + 180, floor: r.minOut });
  };
  const signer = cfg.signerUrl && cfg.signerKey ? new HttpSigner(cfg.signerUrl, cfg.signerKey, fetch, prepareSwap) : new RefusingSigner();
  const screening = new BlocklistScreening(cfg.blocklistFile);
  if (screening.size === 0) console.warn("[covanto] no sanctions list loaded (COVANTO_BLOCKLIST_FILE)");

  const ports = {
    clock: { now: () => new Date() },
    random: { id: (p: string) => `${p}_${Date.now().toString(36)}${randomBytes(10).toString("hex")}`.slice(0, 40), float: () => Math.random() },
    tokens: new CatalogScreening(prices),
    routes: new OnChainRoutes(prices, rpcs),
    screening,
    deposits,
    signer,
    resolver: dnsResolver,
    webhooks: httpsWebhooks,
    payTo,
    checkXpub,
    ...(vaults ? { vaults } : {}),
  };
  const evmWatched = (Object.keys(cfg.xpubs) as ChainId[]).filter((c) => CHAINS[c].family === "evm" && rpcs[c] && cfg.hotWallets[c]);
  const engine = new CovantoEngine(ports, { pepper: cfg.pepper, checkoutBase: cfg.checkoutOrigin, routers: cfg.routers, hotWallets: cfg.hotWallets, livemode: cfg.production }, store);
  const payouts = new PayoutService(engine, ports, store, payoutStore, { pepper: cfg.pepper, hotWallets: cfg.hotWallets });

  // Which tokens can be priced right now (two or more agreeing live sources). Refreshed every 10 minutes.
  let priceable = new Set<string>();
  const refreshPriceable = async () => {
    const symbols = [...new Set((await import("@covanto/core")).VERIFIED_TOKENS.filter((t) => t.class !== "usd-stable").map((t) => t.symbol))];
    const next = new Set<string>();
    await Promise.all(symbols.map(async (sym) => ((await prices.price(sym).catch(() => ({ ok: false }))).ok ? next.add(sym) : null)));
    priceable = next;
    console.log(`[covanto] priceable now: ${[...next].sort().join(", ")}`);
  };
  await refreshPriceable();
  setInterval(() => void refreshPriceable(), 600_000);

  // Onboarding over HTTP is off unless asked for: projects are added with the CLI (pnpm covanto projects add).
  const adminToken = !cfg.allowOnboarding ? null : (process.env.COVANTO_ADMIN_TOKEN ?? (cfg.production ? null : randomBytes(24).toString("base64url")));
  const app = buildServer({
    engine,
    payouts,
    prices,
    checkoutOrigin: cfg.checkoutOrigin,
    depositChains: evmWatched,
    walletChains: Object.keys(cfg.routers) as ChainId[],
    priceable: () => priceable,
    slippageBps: 50,
    adminToken,
    production: cfg.production,
    checkoutDist: process.env.COVANTO_CHECKOUT_DIST ?? new URL("../../../apps/covanto-checkout/dist", import.meta.url).pathname,
    trustProxy: cfg.trustProxy,
    logger: true,
  });
  await app.listen({ port: cfg.port, host: cfg.production ? "0.0.0.0" : "127.0.0.1" });
  if (adminToken && !cfg.production) console.log(`[covanto] development admin token (merchant onboarding): ${adminToken}`);
  if (!adminToken) console.log("[covanto] onboarding over HTTP is off; add projects with: pnpm covanto projects add");
  console.log(`[covanto] receiving on: ${evmWatched.join(", ") || "none"}; wallet payments on: ${Object.keys(cfg.routers).join(", ") || "none (router not deployed)"}`);

  /* ---------- owner dashboard (its own origin; the listener stays on this machine) ---------- */
  let admin: Awaited<ReturnType<typeof buildAdminServer>> | null = null;
  if ((await owner.list()).length) {
    const alerts = cfg.admin.smtpUrl && cfg.admin.alertFrom ? smtpNotifier(cfg.admin.smtpUrl, cfg.admin.alertFrom) : NO_ALERTS;
    if (alerts === NO_ALERTS) console.log("[covanto] sign-in alerts by email are off (set COVANTO_SMTP_URL and COVANTO_ALERT_FROM)");
    admin = buildAdminServer({
      engine,
      payouts,
      auth: new OwnerAuth(owner, { origin: cfg.admin.origin, rpID: cfg.admin.rpID, rpName: "Covanto" }, alerts),
      owner,
      dist: process.env.COVANTO_ADMIN_DIST || new URL("../../../apps/covanto-admin/dist", import.meta.url).pathname,
      publicUrl: process.env.COVANTO_PUBLIC_URL || cfg.checkoutOrigin,
      trustProxy: cfg.trustProxy,
      allowIps: cfg.admin.allowIps,
      alertsOn: alerts !== NO_ALERTS,
      logger: true,
    });
    await admin.listen({ port: cfg.admin.port, host: cfg.admin.host });
    console.log(`[covanto] owner dashboard listening on ${cfg.admin.host}:${cfg.admin.port}, opened at ${cfg.admin.origin}/admin/`);
  } else console.log("[covanto] owner dashboard is off until you add an owner: pnpm covanto owner add --email you@example.com");

  /* ---------- background loop ---------- */
  let running = false;
  const loop = async () => {
    if (running) return;
    running = true;
    try {
      await watchIncoming();
      await confirmOutgoing();
      await engine.tick();
      await payouts.tick();
    } catch (err) {
      console.error("[covanto] loop error", err);
    } finally {
      running = false;
    }
  };

  /**
   * One watcher per chain: reads new blocks once (from a cursor) and follows
   * found transfers until they're final. In private mode nodes are only asked
   * about whole tokens and block numbers, never about our addresses.
   */
  const watchers = new Map(
    evmWatched.map((chain) => [
      chain,
      new ChainWatcher(rpcs[chain]!, chain, {
        tokens: VERIFIED_TOKENS.filter((t) => t.chain === chain && t.address !== NATIVE).map((t) => t.address),
        private: cfg.privateWatch,
        startWindow: Math.min(1_900, CHAINS[chain].confirmations * 2 + 50),
        finalDepth: CHAINS[chain].confirmations * 2,
      }),
    ]),
  );
  async function watchIncoming() {
    const keys = [...(await engine.watchedDepositKeys()), ...(await payoutStore.topUpKeys())];
    for (const [chain, w] of watchers) {
      const mine = keys.filter((k) => k.startsWith(`${chain}:`)).map((k) => k.slice(chain.length + 1));
      const transfers = await w.poll(mine).catch((err) => (console.error(`[covanto] watching ${chain}`, (err as Error).message), []));
      for (const t of transfers) {
        await engine.ingestDeposit(chain, t.to, t);
        await payouts.ingestTopUp(chain, t.to, t);
      }
    }
  }

  /** Our own conversions, forwards and payouts, confirmed by transaction hash. */
  async function confirmOutgoing() {
    for (const id of await store.openSessionIds(500)) {
      const s = (await store.getSession(id))?.value;
      if (!s) continue;
      const chain = s.settlementToken.chain;
      const rpc = rpcs[chain];
      if (!rpc) continue;
      if (s.state === "converting") {
        for (const h of s.conversion?.hashes ?? []) {
          const ts = await transfersInTx(rpc, chain, h).catch(() => []);
          const out = ts.find((t) => sameAddress(chain, t.token, s.settlementToken.address) && sameAddress(chain, t.to, engine.walletFor(chain, s.vault) ?? ""));
          if (out) await engine.ingestConversionResult(id, { txHash: h, outAmount: out.amount, depth: out.depth, canonical: out.canonical, succeeded: out.succeeded });
        }
      }
      if (s.state === "forwarding") {
        for (const h of s.forward?.hashes ?? []) for (const t of await transfersInTx(rpc, chain, h).catch(() => [])) await engine.ingestForwardTransfer(id, t);
      }
    }
    for (const id of await payoutStore.openPayouts(200)) {
      const p = (await payoutStore.getPayout(id))?.value;
      const rpc = p ? rpcs[p.chain] : undefined;
      if (!p || p.status !== "sent" || !rpc) continue;
      for (const h of p.hashes) for (const t of await transfersInTx(rpc, p.chain, h).catch(() => [])) await payouts.ingestPayoutTransfer(id, t);
    }
  }

  setInterval(() => void loop(), 4_000);
  const stop = async () => {
    await app.close();
    await admin?.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

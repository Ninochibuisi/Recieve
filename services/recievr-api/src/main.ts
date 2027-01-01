/**
 * Starts the Recievr API and its background loop:
 *   every few seconds: advance payments, send payouts, watch the chain for
 *   deposits and top-ups, and confirm our own outgoing transfers by hash.
 */
import { LocalPrices } from "./local-prices.js";
import { mkdir } from "node:fs/promises";
import { parseBackupKeys } from "./backup.js";
import { newestBackup, runBackup } from "./backup-schedule.js";
import { randomBytes } from "node:crypto";
import { CHAINS, FailureGuard, FallbackFailureStore, NATIVE, RECEIVING_CHAINS, SIGN_IN_RULES, VERIFIED_TOKENS, type ChainId, type DepositAddressPort, type Token, type WebhookEventType } from "@recievr/core";
import { SignerAddresses, SolanaNode, SolanaWatcher, checkSolanaNodes, CatalogScreening, Esplora, JsonRpc, UtxoWatcher, tokenHoldings, DEFAULT_ENDPOINTS, LivePrices, OnChainRoutes, ChainWatcher, NativeWatcher, RouterWatcher, XpubAddresses, buildFlushTx, buildSwap, buildWalletTx, defaultRpcs, forwarderAddress, quoteExactIn, transfersInTx, treasuryProblems, WitnessGate, witnessedTransfersInTx } from "@recievr/chain";
import { Outflows, PayoutService, Reconciler, RecievrEngine, RevenueService, SqlRevenueStore, SandboxChain, SandboxSimulator, confirmOutgoing as confirmSession, sandboxScreening, sandboxTokens, guardSigner, type TransactionReader } from "@recievr/engine";
import { BlocklistScreening, HttpSigner, RefusingSigner, dnsResolver, httpsWebhooks, signerFetch } from "./adapters.js";
import { openRuntime, withMigrationLock } from "./runtime.js";
import { SHIELD, Shield } from "./shield.js";
import { Alarms, observeSigner } from "./alarms.js";
import { PgLeader, soleLeader } from "./leader.js";
import { runBillingJob } from "./billing.js";
import { buildAdminServer } from "./admin-server.js";
import { buildAppServer } from "./app-server.js";
import { Accounts, AccountStore } from "./accounts.js";
import { NO_ALERTS, OwnerAuth } from "./owner.js";
import { MerchantAlerts } from "./merchant-alerts.js";
import { pushAlerts, smtpNotifier } from "./alerts.js";
import { smtpReceipts } from "./receipt-mail.js";
import { engineSettings, loadConfig, parseAnchor, witnessProblems } from "./config.js";
import { buildServer } from "./server.js";
import { CardDesk, Mollie, SqlCardStore, Stripe } from "@recievr/cards";
import { CardService } from "./cards.js";

async function main() {
  const cfg = loadConfig();
  const { migrating, db, sealer, store, payoutStore, controls, counter, owner, failures, payTo, checkXpub, vaults, where, encrypted } = await openRuntime(cfg);
  console.log(`[recievr] records in ${where}; encrypted at rest: ${encrypted ? "yes" : "no (set RECIEVR_DATA_KEY)"}`);
  // Any number of servers answer requests; one at a time runs the timed jobs (see leader.ts).
  let onLeadership: (leading: boolean) => void = () => {};
  const leader = cfg.databaseUrl
    ? PgLeader.fromUrl(cfg.databaseUrl, (leading) => {
        console.log(leading ? "[recievr] this server now runs the timed jobs" : "[recievr] another server runs the timed jobs; this one answers requests");
        onLeadership(leading);
      })
    : soleLeader();
  if (!(await leader.check())) console.log("[recievr] another server runs the timed jobs; this one answers requests and stands by");
  setInterval(() => void leader.check(), 5_000).unref();
  /** Runs a timed job only on the server that holds the jobs lock, checked with Postgres just before. */
  const onLeader = (job: () => Promise<unknown> | unknown) => async () => {
    if (await leader.check()) await job();
  };
  // The sandbox: a simulated chain and signer. Nothing in it can reach a real wallet or a real network's money.
  const sandboxChain = cfg.sandbox ? new SandboxChain(cfg.hotWallets) : null;
  if (sandboxChain) console.warn("[recievr] SANDBOX: test keys only; payments are simulated; no signer; real networks are not watched for deposits");

  const rpcs = defaultRpcs({ ...DEFAULT_ENDPOINTS, ...cfg.rpcs });
  const now = () => new Date(Date.now() + cfg.dev.clockOffsetMs);
  if (cfg.dev.clockOffsetMs) console.warn(`[recievr] REHEARSAL: clock moved by ${cfg.dev.clockOffsetMs / 3600_000} hours`);
  if (cfg.dev.webhookSink) console.warn(`[recievr] REHEARSAL: every webhook goes to ${cfg.dev.webhookSink}`);
  const sink = cfg.dev.webhookSink;
  const webhooks = sink
    ? {
        async post(url: URL, _ip: string, headers: Record<string, string>, body: string) {
          const r = await fetch(sink, { method: "POST", headers: { ...headers, "x-rehearsal-original-url": url.toString() }, body }).catch(() => null);
          return r?.status ?? 0;
        },
      }
    : httpsWebhooks;
  const resolver = sink ? { resolve: async () => ["93.184.215.14"] } : dnsResolver;
  const prices = new LivePrices(rpcs);
  const verified = await prices.init();
  console.log(`[recievr] price feeds verified on chain: ${verified.verified}${verified.dropped.length ? `; dropped: ${verified.dropped.join("; ")}` : ""}`);

  const xpubAddresses = new XpubAddresses(cfg.xpubs, (c) => counter.next(c));
  let solanaAddresses: SignerAddresses | null = null;
  const deposits: DepositAddressPort = {
    allocate: (chain) => {
      if (chain !== "solana") return xpubAddresses.allocate(chain);
      if (!solanaAddresses) throw new Error("Solana isn't on");
      return solanaAddresses.allocate();
    },
    addressAt: (chain, index) => xpubAddresses.addressAt(chain, index),
  };
  // Conversions: the exact swap is built from a fresh live quote, never below the agreed minimum, paying the company's own wallet.
  const prepareSwap = async (r: { chain: ChainId; from: Token; to: Token; amountIn: bigint; minOut: bigint; recipient: string }) => {
    const rpc = rpcs[r.chain];
    const hot = r.recipient;
    if (!rpc || !hot) throw new Error(`no node or wallet on ${r.chain}`);
    const q = await quoteExactIn(rpc, r.chain, r.from, r.to, r.amountIn);
    if (!q) throw new Error("no live route for this conversion right now");
    return buildSwap({ chain: r.chain, from: r.from, to: r.to, amountIn: r.amountIn, quote: q, slippageBps: 50, recipient: hot, deadline: Math.floor(Date.now() / 1000) + 180, floor: r.minOut });
  };
  // Tunnel pushes: the factory's flush, or flushSwap on a fresh live route never below the agreed minimum.
  const prepareFlush = async (r: Parameters<typeof buildFlushTx>[2]) => {
    const rpc = rpcs[r.chain];
    const factory = cfg.tunnels[r.chain];
    if (!rpc || !factory) throw new Error(`no node or tunnel on ${r.chain}`);
    return buildFlushTx(rpc, factory, r);
  };
  const rawSigner = sandboxChain ? sandboxChain.signer : cfg.signerUrl && cfg.signerKey ? new HttpSigner(cfg.signerUrl, cfg.signerKey, cfg.signerTls ? signerFetch(cfg.signerTls) : fetch, prepareSwap, prepareFlush) : new RefusingSigner();
  // Owners hear about anything that touches money going out, by email when it's set up and always in the log.
  // Every owner alert by email, and to the owner's phone when RECIEVR_ALERT_PUSH_URL is set.
  const ownerMail = pushAlerts(cfg.admin.smtpUrl && cfg.admin.alertFrom ? smtpNotifier(cfg.admin.smtpUrl, cfg.admin.alertFrom) : NO_ALERTS, cfg.admin.alertPushUrl);
  const alertOwners = (subject: string, text: string) => {
    console.error(`[recievr] ALERT: ${subject}\n${text}`);
    void owner
      .list()
      .then((all) => {
        const to = [...new Set(all.flatMap((o) => [o.email, o.recoveryEmail].filter((x): x is string => !!x)))];
        return to.length ? ownerMail.send(to, subject, text) : undefined;
      })
      .catch(() => {});
  };
  const alarms = new Alarms(alertOwners);
  // Held payments: a disagreement is told to owners at once; a witness that's behind or down, after 15 minutes.
  const heldSince = new Map<string, { since: number; told: boolean }>();
  const witnessFor = (chain: ChainId) => {
    const urls = cfg.witnessRpcs[chain];
    if (!urls?.length) return {};
    return {
      witness: {
        rpc: new JsonRpc(urls, { maxBytes: 8_000_000 }),
        countAt: CHAINS[chain].confirmations,
        held: (x: { key: string; blockNumber: number; verdict: string }) => {
          const k = `${chain}:${x.key}`;
          const h = heldSince.get(k) ?? { since: Date.now(), told: false };
          heldSince.set(k, h);
          if (heldSince.size > 10_000) heldSince.delete(heldSince.keys().next().value as string);
          if (h.told || (x.verdict !== "disagrees" && Date.now() - h.since < 15 * 60_000)) return;
          h.told = true;
          alertOwners(
            x.verdict === "disagrees" ? `Recievr: node providers disagree about a payment on ${chain}` : `Recievr: a payment on ${chain} is waiting for the second node provider`,
            x.verdict === "disagrees"
              ? `The main node reports a payment in block ${x.blockNumber} (transaction and position ${x.key}) that the second provider does not show the same way. It is not counted. One of the two providers is wrong or has been tampered with: check both against a block explorer before doing anything else.`
              : `The second provider has been ${x.verdict === "behind" ? "behind" : "unreachable"} for 15 minutes, so a payment in block ${x.blockNumber} (${x.key}) is waiting to count. Check RECIEVR_WITNESS_RPC_${chain.toUpperCase()}.`,
          );
        },
      },
    };
  };

  // Our own transfers out (payouts, forwards, fee moves) and transactions customers report count only once the
  // second provider agrees too; without one (development, sandbox) the main node's word is used.
  const outGates = new Map<ChainId, WitnessGate>();
  const readOurTx = async (chain: ChainId, hash: string) => {
    const rpc = rpcs[chain];
    if (!rpc || CHAINS[chain].family !== "evm") return [];
    const w = witnessFor(chain).witness;
    if (!w) return transfersInTx(rpc, chain, hash);
    const gate = outGates.get(chain) ?? outGates.set(chain, new WitnessGate(w)).get(chain)!;
    return witnessedTransfersInTx(rpc, gate, chain, hash);
  };

  // Every request to move money passes the outflow switch first; anything the signer refuses is told to the owners.
  const outflows = new Outflows(controls, { now, alert: alertOwners });
  const signer = observeSigner(guardSigner(rawSigner, outflows), alarms);
  const tunnel = {
    address: (chain: ChainId, intent: { ref: string; merchant: string; token: string }) => (cfg.tunnels[chain] && rpcs[chain] ? forwarderAddress(cfg.tunnels[chain] as string, intent) : null),
    factory: (chain: ChainId) => cfg.tunnels[chain] ?? null,
  };
  const blocklist = new BlocklistScreening(cfg.blocklistFile, 3_600_000, (reason) => alertOwners("Recievr kept the old sanctions list", `The refreshed sanctions list wasn't used: ${reason}. Payments are still screened against the previous list. Look at the job that writes ${cfg.blocklistFile}.`));
  const screening = sandboxChain ? sandboxScreening(blocklist) : blocklist;
  if (blocklist.size === 0 && !sandboxChain) {
    if (cfg.livemode) throw new Error("refusing to start: the sanctions list in RECIEVR_BLOCKLIST_FILE is empty");
    console.warn("[recievr] no sanctions list loaded (RECIEVR_BLOCKLIST_FILE)");
  }

  /*
   * Solana: the signer makes and proves each address, two providers must agree on each payment, and the signer pays
   * the business straight from that address. It is on only when both providers answer from the main network and the
   * signer proves an address now; otherwise it isn't offered.
   */
  let solanaWatcher: SolanaWatcher | null = null;
  if (cfg.solana && !sandboxChain) {
    try {
      const [primary, witness] = cfg.solana.rpcs.map((u) => new SolanaNode(new JsonRpc([u], { maxBytes: 8_000_000 }))) as [SolanaNode, SolanaNode];
      await checkSolanaNodes(primary, witness);
      if (!(rawSigner instanceof HttpSigner)) throw new Error("no signer");
      const http = rawSigner;
      const made = new SignerAddresses(cfg.solana.signerKey, (i) => http.solanaAddress(i), () => counter.next("solana:signer"));
      await made.allocate();
      const w = new SolanaWatcher(primary, witness, {
        now,
        held: (x) => {
          console.warn(`[recievr] solana: ${x.txid} held: ${x.reason}`);
          const h = heldSince.get(`solana:${x.txid}`) ?? { since: Date.now(), told: false };
          heldSince.set(`solana:${x.txid}`, h);
          if (heldSince.size > 10_000) heldSince.delete(heldSince.keys().next().value as string);
          const urgent = /differently|flooded/.test(x.reason);
          if (h.told || (!urgent && Date.now() - h.since < 15 * 60_000)) return;
          h.told = true;
          alertOwners("Recievr: a Solana payment is being held", `${x.txid}: ${x.reason}. It is not counted. Check both providers in RECIEVR_SOLANA_RPC against a block explorer before doing anything else.`);
        },
      });
      if (!(await w.isWallet(cfg.solana.feeWallet))) throw new Error("RECIEVR_HOT_SOLANA isn't a wallet both providers can see");
      solanaAddresses = made;
      solanaWatcher = w;
    } catch (err) {
      console.warn(`[recievr] solana is off: ${(err as Error).message}`);
    }
  }

  const ports = {
    clock: { now },
    random: { id: (p: string) => `${p}_${Date.now().toString(36)}${randomBytes(10).toString("hex")}`.slice(0, 40), float: () => Math.random() },
    tokens: sandboxChain ? sandboxTokens(new CatalogScreening(prices)) : new CatalogScreening(prices),
    routes: new OnChainRoutes(prices, rpcs, { clock: now }),
    screening,
    deposits,
    signer,
    resolver,
    webhooks,
    payTo,
    checkXpub,
    ...(vaults ? { vaults } : {}),
    walletExists: async (chain: ChainId, address: string) => chain === "solana" && !!solanaWatcher && (await solanaWatcher.isWallet(address)),
    ...(Object.keys(cfg.tunnels).length ? { tunnel } : {}),
    ...(cfg.receipts ? { receipts: smtpReceipts(cfg.receipts.smtpUrl, cfg.receipts.from) } : {}),
    // A customer's reported transaction, read from our own nodes. Networks we can't read go to a person.
    txLookup: async (chain: ChainId, hash: string) => {
      if (chain === "solana") return solanaWatcher ? solanaWatcher.transfersInTx(hash) : null;
      return rpcs[chain] && CHAINS[chain].family === "evm" ? readOurTx(chain, hash) : null;
    },
  };
  const evmReceiving = ([...new Set([...Object.keys(cfg.xpubs), ...Object.keys(cfg.tunnels)])] as ChainId[]).filter((c) => RECEIVING_CHAINS.includes(c) && rpcs[c] && (cfg.hotWallets[c] || cfg.tunnels[c]));
  /*
   * A network's own coin goes to an ordinary deposit address (never a forwarder), read by balance. That needs an
   * xpub and a company wallet on the network, private watching off, and nodes that answer for recent blocks:
   * each is checked here, and a network that fails one takes tokens only.
   */
  const nativeReceiving: ChainId[] = [];
  if (cfg.nativeCoins && !sandboxChain) {
    if (cfg.privateWatch) console.warn("[recievr] native coins are off: they need RECIEVR_PRIVATE_WATCH=0 (run your own nodes for privacy)");
    else
      for (const c of evmReceiving) {
        if (!cfg.xpubs[c] || !cfg.hotWallets[c]) continue;
        try {
          const head = Number(BigInt(await rpcs[c]!.call<string>("eth_blockNumber", [])));
          await rpcs[c]!.call<string>("eth_getBalance", [cfg.hotWallets[c], `0x${Math.max(0, head - Math.min(1_900, CHAINS[c].confirmations * 2 + 50)).toString(16)}`]);
          nativeReceiving.push(c);
        } catch (err) {
          console.warn(`[recievr] ${c}: native coins are off: the nodes don't answer for recent blocks (${(err as Error).message})`);
        }
      }
  }
  /*
   * Bitcoin: paid to a fresh address from the signer's Bitcoin xpub, read from two independent data services that
   * must agree, and paid out to the business in the same coin. Needs both services to answer now.
   */
  let bitcoinWatcher: UtxoWatcher | null = null;
  if (!sandboxChain && cfg.xpubs.bitcoin && cfg.hotWallets.bitcoin && cfg.bitcoinEsplora.length >= 2 && cfg.privateWatch) {
    // Asking a data service about an address tells it the address is ours, as with native coins.
    console.warn("[recievr] bitcoin is off: it needs RECIEVR_PRIVATE_WATCH=0 (run your own Bitcoin data services for privacy)");
  } else if (!sandboxChain && cfg.xpubs.bitcoin && cfg.hotWallets.bitcoin && cfg.bitcoinEsplora.length >= 2) {
    try {
      const [primary, witness] = cfg.bitcoinEsplora.map((u) => new Esplora(u)) as [Esplora, Esplora];
      const [a, b] = await Promise.all([primary.tipHeight(), witness.tipHeight()]);
      if (Math.abs(a - b) > 3) throw new Error(`the two data services are ${Math.abs(a - b)} blocks apart`);
      bitcoinWatcher = new UtxoWatcher(primary, "bitcoin", {
        witness,
        finalDepth: CHAINS.bitcoin.confirmations * 2,
        held: (x) => console.warn(`[recievr] bitcoin: payment ${x.txid} held: ${x.reason}`),
      });
    } catch (err) {
      console.warn(`[recievr] bitcoin is off: ${(err as Error).message}`);
    }
  }
  const bitcoinReceiving: ChainId[] = bitcoinWatcher ? ["bitcoin"] : [];
  const depositChains: ChainId[] = [...evmReceiving, ...bitcoinReceiving, ...(solanaWatcher ? (["solana"] as const) : [])];
  const coinDepositChains: ChainId[] = [...nativeReceiving, ...bitcoinReceiving];
  // The sandbox receives only simulated payments, so it watches no real network for deposits.
  const evmWatched = sandboxChain ? [] : evmReceiving;
  /* A second provider per chain must agree before a payment counts. Required on a live server. */
  const routerEntries = (Object.entries(cfg.routers) as [ChainId, string][]).filter(([c]) => rpcs[c] && !sandboxChain);
  const routerChains = routerEntries.map(([c]) => c);
  // Chains we send from count too: a payout is confirmed only when both providers agree.
  const sendingChains = sandboxChain ? [] : (Object.keys(cfg.hotWallets) as ChainId[]).filter((c) => CHAINS[c].family === "evm" && rpcs[c]);
  const watchedChains = [...new Set([...evmWatched, ...routerChains, ...sendingChains])];
  const witnessIssues = witnessProblems(watchedChains, Object.fromEntries(watchedChains.map((c) => [c, rpcs[c]!.endpoints])), cfg.witnessRpcs);
  if (witnessIssues.length) {
    if (cfg.livemode) throw new Error(`refusing to start: a payment must be confirmed by two node providers.\n  ${witnessIssues.join("\n  ")}`);
    console.warn(`[recievr] payments count on one node provider's word: ${witnessIssues.join("; ")}`);
  }
  // Set once merchant accounts are up, below: emails to the people running each business.
  let merchantAlerts: MerchantAlerts | null = null;
  const tell = (m: string, type: WebhookEventType, data: Record<string, unknown>) => {
    alarms.event(m, type, data);
    void merchantAlerts?.event(m, type, data).catch((e) => console.error(`[recievr] couldn't send a business alert: ${(e as Error).message}`));
  };
  // Card payments already made are followed even when nothing new is offered, so refunds and disputes still show.
  const cardStore = new SqlCardStore(db, sealer);
  await withMigrationLock(cfg.migrate ? cfg.databaseUrl : null, () => (cfg.migrate ? cardStore.migrate() : Promise.resolve()));
  const publicUrl = process.env.RECIEVR_PUBLIC_URL || cfg.checkoutOrigin;
  const cardDesk: CardDesk = new CardDesk({
    store: cardStore,
    providers: [new Stripe(fetch), new Mollie(fetch)],
    live: cfg.livemode,
    now,
    returnTo: (id) => `${cfg.checkoutOrigin}/?session=${id}`,
    ...(publicUrl.startsWith("https://") ? { pingUrl: (id: string) => `${publicUrl.replace(/[/]+$/, "")}/v1/cards/ping/${id}` } : {}),
    tell: (sessionId, news) => engine.cardPaid(sessionId, news),
    alert: alertOwners,
  });
  const coinPorts = {
    cardHeld: (id: string) => cardDesk.held(id),
    // A coin's price in millionths of a dollar, only when two independent sources agree.
    coinPrice: async (symbol: string) => {
      const r = await prices.price(symbol).catch(() => null);
      return r && r.ok ? r.microUsd : null;
    },
    // Our own Bitcoin payouts, confirmed only when both data services agree on the block.
    txDepth: async (chain: ChainId, txid: string) => (chain === "bitcoin" && bitcoinWatcher ? bitcoinWatcher.txDepth(txid) : null),
  };
  const engine = new RecievrEngine({ ...ports, ...coinPorts }, {
    decoyKeyIds: cfg.decoyKeyIds,
    onWebhookGaveUp: (m) => void merchantAlerts?.webhookGaveUp(m).catch((e) => console.error(`[recievr] couldn't send a business alert: ${(e as Error).message}`)),
    onDecoy: (keyId) => void outflows.pause(`a decoy API key (${keyId}) was used: a key has leaked from wherever it was planted`, "decoy key"),
    onEvent: tell,
    ...engineSettings(cfg),
    ...(solanaWatcher && cfg.solana ? { hotWallets: { ...cfg.hotWallets, solana: cfg.solana.feeWallet } } : {}),
    // Addresses only where a watcher reads deposits: the same list the checkout offers. Native coins: none yet.
    ...(sandboxChain ? {} : { depositChains }),
    nativeDepositChains: coinDepositChains,
  }, store);
  const cards = new CardService(engine, cardDesk, cfg.cards);
  const payouts = new PayoutService(engine, ports, store, payoutStore, { pepper: cfg.pepper, hotWallets: cfg.hotWallets, onEvent: tell, onUnusual: (u) => alarms.unusualPayout(u) });

  /* ---------- revenue: Recievr's fees, recorded per payment and moved to the treasury ---------- */
  // The payment contracts were deployed paying a treasury they can never change: check it is the one we expect, and a multisig.
  if (!sandboxChain) {
    const issues: string[] = [];
    for (const c of new Set([...Object.keys(cfg.routers), ...Object.keys(cfg.tunnels)]) as Set<ChainId>) {
      const rpc = rpcs[c];
      const t = cfg.treasuries[c];
      if (!rpc || !t) continue;
      const contracts = [...(cfg.routers[c] ? [{ name: "router", address: cfg.routers[c] as string }] : []), ...(cfg.tunnels[c] ? [{ name: "forwarder factory", address: cfg.tunnels[c] as string }] : [])];
      issues.push(...(await treasuryProblems(rpc, c, t, contracts).catch((err: Error) => [`${c}: couldn't check the treasury (${err.message})`])));
    }
    if (issues.length) {
      if (cfg.livemode) throw new Error(`refusing to start: fees would not reach the treasury safely.\n  ${issues.join("\n  ")}`);
      console.warn(`[recievr] treasury: ${issues.join("; ")}`);
    }
  }
  const revenueStore = new SqlRevenueStore(db, sealer);
  await withMigrationLock(cfg.migrate ? cfg.databaseUrl : null, () => (cfg.migrate ? revenueStore.migrate() : Promise.resolve()));
  const revenue = new RevenueService(store, revenueStore, signer, {
    treasuries: cfg.treasuries,
    hotWallets: cfg.hotWallets,
    minimumDollars: cfg.revenueMinimumDollars,
    maxSignerAttempts: 5,
    now,
    id: () => `swp_${randomBytes(9).toString("hex")}`,
    lookup: async (chain, hash) => {
      if (sandboxChain) return sandboxChain.transfersInTx(chain, hash);
      return readOurTx(chain, hash);
    },
    onFailed: (sw) => alertOwners("Recievr couldn't move fees to the treasury", `A transfer of ${RevenueService.amount(sw.amount, sw.decimals)} ${sw.symbol} on ${sw.chain} to the treasury failed ${sw.attempts} times (${sw.failure ?? "no reason given"}). The fees stay where they are and will be tried again.`),
  });
  const revenueRun = async () => {
    await revenue.sync();
    await revenue.start();
    await revenue.tick();
  };
  void onLeader(revenueRun)().catch((err) => console.error("[recievr] revenue run failed", err));
  setInterval(() => void onLeader(revenueRun)().catch((err) => console.error("[recievr] revenue run failed", err)), 10 * 60_000).unref();

  /* ---------- reconciliation: the books against themselves and the chain, every 10 minutes ---------- */
  const reconcileNodes = Object.fromEntries(
    (Object.keys(cfg.hotWallets) as ChainId[]).flatMap((c) => {
      const own = cfg.reconcileRpcs[c];
      if (own?.length) return [[c, new JsonRpc(own)]];
      // Without nodes of its own, it only asks the watching nodes when they may already know our addresses.
      return !cfg.privateWatch && rpcs[c] ? [[c, rpcs[c]!]] : [];
    }),
  ) as Partial<Record<ChainId, JsonRpc>>;
  const reconciler = new Reconciler({
    store: payoutStore,
    outflows,
    hotWallets: cfg.hotWallets,
    now,
    anchor: async () => parseAnchor(cfg.ledgerAnchor),
    holdings: async (chain, token, holders) => {
      if (sandboxChain) return { block: 0, total: holders.reduce((s, h) => s + sandboxChain.balanceOf(chain, token, h), 0n) };
      const rpc = reconcileNodes[chain];
      if (!rpc || CHAINS[chain].family !== "evm") throw new Error("no node of our own to read holdings from (set RECIEVR_RECONCILE_RPC_" + chain.toUpperCase() + ")");
      return tokenHoldings(rpc, token, holders, CHAINS[chain].confirmations);
    },
  });
  const reconcile = () =>
    reconciler
      .run()
      .then((r) => {
        if (r.skipped.length) console.warn(`[recievr] reconciliation skipped: ${r.skipped.join("; ")}`);
        if (!r.ok) console.error(`[recievr] reconciliation found differences: ${r.problems.join("; ")}`);
      })
      .catch((err) => console.error("[recievr] reconciliation couldn't run", err));
  void onLeader(reconcile)();
  setInterval(() => void onLeader(reconcile)(), 10 * 60_000).unref();

  // Buyers' addresses don't outlive their use.
  const forget = async () => {
    const n = await engine.forgetDeliveries();
    if (n) console.log(`[recievr] deleted ${n} old delivery addresses`);
  };
  setInterval(() => void onLeader(forget)().catch((err) => console.error("[recievr] deleting old delivery addresses failed", (err as Error).message)), 60 * 60_000).unref();
  // Once a day the ledger's head goes to every owner, off this machine. Kept, it proves later that nothing before it was rewritten.
  const sendHead = async () => {
    const h = await payoutStore.ledgerHead();
    if (h.n > 0) alertOwners("Recievr ledger checkpoint", `Keep this line somewhere off the server. It lets anyone check later that the ledger up to here was never rewritten (recievr ledger verify --anchor <line>).\n\n${h.n}:${h.hash}`);
  };
  setInterval(() => void onLeader(sendHead)().catch(() => {}), 24 * 60 * 60_000).unref();
  // The sanctions list must be fresh: alert once a day while the file on disk is more than 36 hours old.
  if (cfg.blocklistFile && !sandboxChain) {
    let warnedAt = 0;
    const listFresh = async () => {
      const age = blocklist.ageHours();
      if (age === null || age <= 36 || Date.now() - warnedAt < 24 * 3_600_000) return;
      warnedAt = Date.now();
      alertOwners("Recievr's sanctions list is out of date", `The sanctions list at ${cfg.blocklistFile} ${Number.isFinite(age) ? `was last updated ${Math.round(age)} hours ago` : "can't be read"}. Payments are being screened against old data. Look at the job that refreshes it.`);
    };
    void onLeader(listFresh)().catch(() => {});
    setInterval(() => void onLeader(listFresh)().catch(() => {}), 60 * 60_000).unref();
  }
  // Once a day, a sealed backup; a copy goes off this machine when storage is set up. Any failure reaches the owners.
  if (cfg.backups && cfg.databaseUrl) {
    const b = cfg.backups;
    const keys = parseBackupKeys(process.env.RECIEVR_BACKUP_KEY);
    await mkdir(b.dir, { recursive: true, mode: 0o700 });
    const dailyBackup = async () => {
      const last = await newestBackup(b.dir);
      if (last && last.hours < 23) return;
      try {
        const r = await runBackup({ databaseUrl: cfg.databaseUrl!, key: keys[0]!, dir: b.dir, keep: b.keep, ...(b.offsite ? { offsite: b.offsite } : {}) });
        console.log(`[recievr] backup written: ${r.file}${r.uploaded ? ", copy sent off the server" : ""}`);
      } catch (err) {
        alertOwners("Recievr's daily backup failed", `Tonight's backup didn't finish: ${(err as Error).message}. Take one by hand (pnpm recievr backup) and look at the server's disk and backup storage.`);
      }
    };
    void onLeader(dailyBackup)().catch(() => {});
    setInterval(() => void onLeader(dailyBackup)().catch(() => {}), 60 * 60_000).unref();
  }


  // Which tokens can be priced right now (two or more agreeing live sources). Refreshed every 10 minutes.
  let priceable = new Set<string>();
  const refreshPriceable = async () => {
    const symbols = [...new Set((await import("@recievr/core")).VERIFIED_TOKENS.filter((t) => t.class !== "usd-stable").map((t) => t.symbol))];
    const next = new Set<string>();
    await Promise.all(symbols.map(async (sym) => ((await prices.price(sym).catch(() => ({ ok: false }))).ok ? next.add(sym) : null)));
    priceable = next;
    console.log(`[recievr] priceable now: ${[...next].sort().join(", ")}`);
  };
  await refreshPriceable();
  setInterval(() => void refreshPriceable(), 600_000);

  // Approximate local prices on the checkout. A failed read costs nothing: the line just isn't shown.
  const localPrices = cfg.localPrices ? new LocalPrices() : null;
  if (localPrices) {
    void localPrices.refresh();
    setInterval(() => void localPrices.refresh(), 3 * 60 * 60_000).unref();
  }

  // Onboarding over HTTP is off unless asked for: projects are added with the CLI (pnpm recievr projects add).
  const adminToken = !cfg.allowOnboarding ? null : (process.env.RECIEVR_ADMIN_TOKEN ?? (cfg.production ? null : randomBytes(24).toString("base64url")));
  const app = buildServer({
    ...(cfg.aml.countryHeader ? { geo: { header: cfg.aml.countryHeader, blocked: cfg.aml.blockedCountries } } : {}),
    // Ready to take traffic: the database answers and this process's loop is alive. A load balancer stops sending to it otherwise.
    ready: async () => {
      const problems: string[] = [];
      if (stopping) problems.push("stopping");
      await db.query("select 1").catch(() => problems.push("database unreachable"));
      if (Date.now() - lastLoopAt > 60_000) problems.push("background loop stalled");
      return problems;
    },
    engine,
    payouts,
    prices,
    ...(localPrices ? { localRates: () => localPrices.current() } : {}),
    cards,
    checkoutOrigin: cfg.checkoutOrigin,
    depositChains,
    nativeDepositChains: coinDepositChains,
    walletChains: sandboxChain ? [] : (Object.keys(cfg.routers) as ChainId[]).filter((c) => rpcs[c]),
    walletTx: async (p) => {
      const rpc = rpcs[p.chain];
      if (!rpc) throw new Error(`no node on ${p.chain}`);
      return buildWalletTx(rpc, p);
    },
    priceable: () => priceable,
    slippageBps: 50,
    adminToken,
    production: cfg.production,
    ...(cfg.siteUrl ? { siteOrigin: new URL(cfg.siteUrl).origin } : {}),
    checkoutDist: process.env.RECIEVR_CHECKOUT_DIST ?? new URL("../../../apps/recievr-checkout/dist", import.meta.url).pathname,
    trustProxy: cfg.trustProxy,
    logger: true,
    ...(sandboxChain ? { sandbox: new SandboxSimulator(engine, sandboxChain, now) } : {}),
  });
  await app.listen({ port: cfg.port, host: cfg.production ? "0.0.0.0" : "127.0.0.1" });
  if (adminToken && !cfg.production) console.log(`[recievr] development admin token (merchant onboarding): ${adminToken}`);
  if (!adminToken) console.log("[recievr] onboarding over HTTP is off; add projects with: pnpm recievr projects add");
  console.log(`[recievr] receiving on: ${evmWatched.join(", ") || "none"}; native coins on: ${nativeReceiving.join(", ") || "none"}; bitcoin: ${bitcoinWatcher ? "on" : "off"}; solana: ${solanaWatcher ? "on" : "off"}; wallet payments on: ${Object.keys(cfg.routers).join(", ") || "none (router not deployed)"}`);

  /* ---------- sign-in limits shared by every server; local memory if the database can't be reached ---------- */
  let lastLimitError = 0;
  const signInGuard = new FailureGuard(
    new FallbackFailureStore(failures, undefined, (e) => {
      if (Date.now() - lastLimitError > 60_000) console.error("[recievr] shared sign-in limits unreachable; limiting from this server's memory", e);
      lastLimitError = Date.now();
    }),
    SIGN_IN_RULES,
  );
  setInterval(() => void onLeader(() => failures.prune(Date.now(), 24 * 60 * 60_000))().catch(() => {}), 60 * 60_000).unref();

  /* ---------- owner dashboard (its own origin; the listener stays on this machine) ---------- */
  /* ---------- merchant accounts (needed by the owner dashboard's business reviews on the live server) ---------- */
  let accounts: Accounts | null = null;
  if (cfg.app.origin && cfg.app.rpID) {
    if (!cfg.app.mailUrl || !cfg.app.mailFrom) throw new Error("refusing to start: the merchant dashboard needs email for sign-up codes (RECIEVR_APP_SMTP_URL and RECIEVR_APP_MAIL_FROM)");
    const accountStore = new AccountStore(db, sealer, cfg.pepper);
    if (migrating) await withMigrationLock(cfg.databaseUrl, () => accountStore.migrate());
    setInterval(() => void onLeader(() => accountStore.sweep(Date.now()))().catch(() => {}), 10 * 60_000).unref();
    const appMail = smtpNotifier(cfg.app.mailUrl, cfg.app.mailFrom);
    accounts = new Accounts(accountStore, { origin: cfg.app.origin, rpID: cfg.app.rpID, rpName: "Recievr" }, appMail, Date.now, signInGuard, cfg.sandbox ? "test" : "live");
    merchantAlerts = new MerchantAlerts(accountStore, appMail, { appOrigin: cfg.app.origin, live: cfg.livemode && !cfg.sandbox, projectName: async (id) => (await engine.merchant(id)).name });
  }

  let admin: Awaited<ReturnType<typeof buildAdminServer>> | null = null;
  if ((await owner.list()).length) {
    const alerts = ownerMail;
    if (alerts === NO_ALERTS) console.log("[recievr] sign-in alerts are off (set RECIEVR_SMTP_URL and RECIEVR_ALERT_FROM, or RECIEVR_ALERT_PUSH_URL)");
    admin = buildAdminServer({
      engine,
      payouts,
      auth: new OwnerAuth(owner, { origin: cfg.admin.origin, rpID: cfg.admin.rpID, rpName: "Recievr" }, alerts, Date.now, signInGuard),
      owner,
      dist: process.env.RECIEVR_ADMIN_DIST || new URL("../../../apps/recievr-admin/dist", import.meta.url).pathname,
      publicUrl: process.env.RECIEVR_PUBLIC_URL || cfg.checkoutOrigin,
      trustProxy: cfg.trustProxy,
      allowIps: cfg.admin.allowIps,
      alertsOn: alerts !== NO_ALERTS,
      logger: true,
      ...(rawSigner instanceof HttpSigner ? { signer: rawSigner } : {}),
      outflows,
      reconciler,
      revenue,
      approverSite: { origin: cfg.admin.origin, rpId: cfg.admin.rpID },
      sandbox: cfg.sandbox,
      ...(accounts && accounts.mode === "live" ? { accounts } : {}),
    });
    await admin.listen({ port: cfg.admin.port, host: cfg.admin.host });
    console.log(`[recievr] owner dashboard listening on ${cfg.admin.host}:${cfg.admin.port}, opened at ${cfg.admin.origin}/admin/`);
  } else console.log("[recievr] owner dashboard is off until you add an owner (pnpm recievr owner add --email you@example.com), then restart the server");

  /* ---------- merchant dashboard: sign-up and sign-in ---------- */
  // On the sandbox server accounts open in test mode. On the live server (the live dashboard) an organisation
  // can do nothing with money until it has sent its business details and an owner has approved them in the
  // owner dashboard. The two dashboards share nothing: separate databases, accounts and passkey records.
  let merchantApp: ReturnType<typeof buildAppServer> | null = null;
  if (cfg.app.origin && cfg.app.rpID) {
    if (!accounts) throw new Error("merchant accounts weren't set up");
    merchantApp = buildAppServer({
      engine,
      payouts,
      accounts,
      cards,
      ...(cfg.app.otherDashboard ? { otherDashboard: cfg.app.otherDashboard } : {}),
      ...(cfg.app.testLink ? { testLink: cfg.app.testLink } : {}),
      // Every server signs challenges and device marks with the same key, so an
      // answer or a mark from one is good at the next behind the load balancer.
      shield: new Shield(Date.now, Buffer.from(sealer.tag("recievr shield v1")), SHIELD, { surge: (n) => alarms.signInSurge("merchant dashboard", n) }),
      dist: process.env.RECIEVR_APP_DIST || new URL("../../../apps/recievr-app/dist", import.meta.url).pathname,
      // Always set: sale, invoice and refund links are copied from here, and without it they would have no address.
      publicUrl: process.env.RECIEVR_PUBLIC_URL || cfg.checkoutOrigin,
      trustProxy: cfg.trustProxy,
      logger: true,
    });
    await merchantApp.listen({ port: cfg.app.port, host: cfg.app.host });
    console.log(`[recievr] merchant dashboard listening on ${cfg.app.host}:${cfg.app.port}, opened at ${cfg.app.origin}`);
  }

  // Card payments, on a timer of their own: a slow provider must never hold up watching the networks.
  let askingCards = false;
  const askCards = async () => {
    if (askingCards || stopping) return;
    askingCards = true;
    await cardDesk.tick().finally(() => (askingCards = false));
  };
  setInterval(() => void onLeader(askCards)().catch((err) => console.error("[recievr] card payments", (err as Error).message)), 10_000).unref();

  // Billing plans: each due invoice made once and emailed, and sent ones marked paid or overdue.
  const billing = async () => {
    const r = await runBillingJob(engine, accounts, process.env.RECIEVR_PUBLIC_URL || cfg.checkoutOrigin);
    if (r.issued || r.paid || r.overdue || r.reminded) console.log(`[recievr] billing: ${r.issued} invoices sent (${r.emailed} emailed), ${r.paid} paid, ${r.overdue} overdue, ${r.reminded} reminded`);
  };
  setInterval(() => void onLeader(billing)().catch((err) => console.error("[recievr] billing run failed", err)), 5 * 60_000).unref();

  /* ---------- background loop ---------- */
  let running = false;
  let stopping = false;
  let lastLoopAt = Date.now();
  const loop = async () => {
    lastLoopAt = Date.now();
    if (stopping || running || !(await leader.check())) return;
    running = true;
    try {
      await watchIncoming();
      await confirmOutgoing();
      await engine.tick();
      await payouts.tick();
    } catch (err) {
      console.error("[recievr] loop error", err);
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
        ...witnessFor(chain),
      }),
    ]),
  );
  /** Each network's own coin, read by balance, followed until final. */
  const nativeWatchers = new Map(
    nativeReceiving.map((chain) => [
      chain,
      new NativeWatcher(rpcs[chain]!, chain, {
        startWindow: Math.min(1_900, CHAINS[chain].confirmations * 2 + 50),
        finalDepth: CHAINS[chain].confirmations * 2,
        // Few blocks per read: every block in range may be read for a balance on a node with limited history.
        maxBlocksPerPoll: 120,
        ...witnessFor(chain),
      }),
    ]),
  );
  /** Wallet payments: the router's Paid events, followed until final. */
  const routerWatchers = routerEntries.map(([chain, router]) => new RouterWatcher(rpcs[chain]!, chain, router, { startWindow: Math.min(1_900, CHAINS[chain].confirmations * 2 + 50), finalDepth: CHAINS[chain].confirmations * 2, ...witnessFor(chain) }));

  // Carry on from where the watchers had read to, so payments made while the server was down are found.
  // Again whenever this server takes the jobs back: another server may have moved the saved places on.
  let resumed = false;
  onLeadership = (leading) => {
    if (!leading) resumed = false;
  };
  const save = async (name: string, at: number | null, before: number | null) => {
    if (at !== null && at !== before) await store.setCursor(name, at);
  };
  /** Owners hear when a chain hasn't been read for 10 minutes, or watching is more than 15 minutes of blocks behind. */
  const seen = (chain: ChainId, ok: boolean, w: { head: number | null; position: number | null }) => {
    alarms.watched(chain, ok);
    if (ok && w.head !== null && w.position !== null) alarms.behind(chain, w.head - 2 - w.position, Math.ceil(900 / CHAINS[chain].blockSeconds));
  };
  async function watchIncoming() {
    if (!resumed) {
      for (const [i, w] of routerWatchers.entries()) {
        const at = await store.getCursor(`router:${routerChains[i]}`);
        if (at !== null) w.resume(at);
      }
      for (const [chain, w] of watchers) {
        const at = await store.getCursor(`deposits:${chain}`);
        if (at !== null) w.resume(at);
      }
      for (const [chain, w] of nativeWatchers) {
        const at = await store.getCursor(`native:${chain}`);
        if (at !== null) w.resume(at);
      }
      resumed = true;
    }
    for (const [i, w] of routerWatchers.entries()) {
      const before = w.position;
      let ok = true;
      const events = await w.poll().catch((err) => ((ok = false), console.error("[recievr] watching payments", (err as Error).message), []));
      seen(routerChains[i] as ChainId, ok, w);
      for (const e of events) await engine.ingestRouterEvent(e);
      await save(`router:${routerChains[i]}`, w.position, before);
    }
    const keys = [...(await engine.watchedDepositKeys()), ...(await payoutStore.topUpKeys())];
    for (const [chain, w] of watchers) {
      const mine = keys.filter((k) => k.startsWith(`${chain}:`)).map((k) => k.slice(chain.length + 1));
      const before = w.position;
      let ok = true;
      const transfers = await w.poll(mine).catch((err) => ((ok = false), console.error(`[recievr] watching ${chain}`, (err as Error).message), []));
      seen(chain, ok, w);
      for (const t of transfers) {
        await engine.ingestDeposit(chain, t.to, t);
        await payouts.ingestTopUp(chain, t.to, t);
      }
      // Saved only after everything found up to here is recorded.
      await save(`deposits:${chain}`, w.position, before);
    }
    // Native coins: only checkouts' deposit addresses (company top-ups come in tokens).
    const deposits = await engine.watchedDepositKeys();
    for (const [chain, w] of nativeWatchers) {
      const mine = deposits.filter((k) => k.startsWith(`${chain}:`)).map((k) => k.slice(chain.length + 1));
      const before = w.position;
      let ok = true;
      const transfers = await w.poll(mine).catch((err) => ((ok = false), console.error(`[recievr] watching ${chain} coin`, (err as Error).message), []));
      seen(chain, ok, w);
      for (const t of transfers) await engine.ingestDeposit(chain, t.to, t);
      await save(`native:${chain}`, w.position, before);
    }
    // Bitcoin: each open checkout's address, read on both data services every 30 seconds (a block is ten minutes).
    if (bitcoinWatcher && Date.now() - lastBitcoinPoll >= 30_000) {
      lastBitcoinPoll = Date.now();
      const mine = deposits.filter((k) => k.startsWith("bitcoin:")).map((k) => k.slice("bitcoin:".length));
      let ok = true;
      const transfers = await bitcoinWatcher.poll(mine).catch((err) => ((ok = false), console.error("[recievr] watching bitcoin", (err as Error).message), []));
      alarms.watched("bitcoin", ok);
      for (const t of transfers) await engine.ingestDeposit("bitcoin", t.to, t);
    }
    // Solana: final in about 13 seconds, read every 8.
    if (solanaWatcher && Date.now() - lastSolanaPoll >= 8_000) {
      lastSolanaPoll = Date.now();
      const mine = deposits.filter((k) => k.startsWith("solana:")).map((k) => k.slice("solana:".length));
      let ok = true;
      const transfers = await solanaWatcher.poll(mine).catch((err) => ((ok = false), console.error("[recievr] watching solana", (err as Error).message), []));
      alarms.watched("solana", ok);
      for (const t of transfers) await engine.ingestDeposit("solana", t.to, t);
    }
  }
  let lastBitcoinPoll = 0;
  let lastSolanaPoll = 0;

  /** Our own conversions, forwards and payouts, confirmed by transaction hash: from our nodes, or the sandbox's chain. */
  const readTx: TransactionReader = sandboxChain
    ? sandboxChain.transfersInTx
    : async (chain, hash) => (chain === "solana" ? (solanaWatcher?.transfersInTx(hash) ?? []) : readOurTx(chain, hash));
  async function confirmOutgoing() {
    for (const id of await store.openSessionIds(500)) {
      const s = (await store.getSession(id))?.value;
      if (s && (sandboxChain || rpcs[s.settlementToken.chain] || (solanaWatcher && s.settlementToken.chain === "solana"))) await confirmSession(engine, s, readTx);
    }
    for (const id of await payoutStore.openPayouts(200)) {
      const p = (await payoutStore.getPayout(id))?.value;
      const rpc = p ? rpcs[p.chain] : undefined;
      if (!p || p.status !== "sent" || !rpc) continue;
      for (const h of p.hashes) for (const t of await readTx(p.chain, h).catch(() => [])) await payouts.ingestPayoutTransfer(id, t);
    }
  }

  const loopTimer = setInterval(() => void loop(), 4_000);
  // A stop (a deploy or a restart) takes no new work, lets a pass that is moving money finish, then lets go of the jobs.
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log("[recievr] stopping: finishing work in progress");
    clearInterval(loopTimer);
    const until = Date.now() + 25_000;
    while (running && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    await Promise.allSettled([app.close(), admin?.close(), merchantApp?.close()]);
    await leader.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

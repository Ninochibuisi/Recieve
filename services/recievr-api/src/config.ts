/**
 * Configuration from the environment. Production refuses to start without
 * the pieces that keep money safe; development fills in clearly marked
 * stand-ins (in-process database, public test keys, a refusing signer).
 */
import { existsSync } from "node:fs";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { isOnCurve } from "@recievr/chain";
import { CHAINS, RECEIVING_CHAINS, SAME_COIN_CHAINS, isSolanaAddress, isValidPayoutAddress, type ChainId } from "@recievr/core";
import type { EngineConfig } from "@recievr/engine";

/** The shared wallet test mode uses on a network that has none set: a public test address that never holds real money. */
export const SANDBOX_SHARED_WALLET = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";

export type Config = {
  production: boolean;
  /**
   * The hosted sandbox (RECIEVR_SANDBOX=1): test keys only, simulated payments, no real signer and no
   * watching of real networks for deposits. In production it keeps every other startup check.
   */
  sandbox: boolean;
  /** Real money: production and not the sandbox. */
  livemode: boolean;
  port: number;
  databaseUrl: string | null;
  pepper: string;
  checkoutOrigin: string;
  /** Recievr's public site; the checkout footer links there with each shop's referral code. */
  siteUrl: string | null;
  xpubs: Partial<Record<ChainId, string>>;
  hotWallets: Partial<Record<ChainId, string>>;
  /**
   * Public keys of the signer's company-wallet branch, per chain. Company n's
   * own wallet is child n: payments are converted into it and paid out from
   * it, so no two companies' money ever meets on chain.
   */
  vaultXpubs: Partial<Record<ChainId, string>>;
  routers: Partial<Record<ChainId, string>>;
  /**
   * Tunnel forwarder factory per chain. Where set, address payments go to a
   * one-time forwarder that can only pay the merchant, and Recievr never
   * holds the money.
   */
  tunnels: Partial<Record<ChainId, string>>;
  /** Your own chain nodes per chain (comma separated, tried in order). Unset chains use public nodes. */
  rpcs: Partial<Record<ChainId, string[]>>;
  /**
   * Nodes for reconciliation, which asks what Recievr's own addresses hold.
   * Kept apart from the watching nodes so those never learn our addresses;
   * point these at nodes you run. RECIEVR_RECONCILE_RPC_<CHAIN>, comma separated.
   */
  reconcileRpcs: Partial<Record<ChainId, string[]>>;
  /**
   * A second node provider per chain that must agree before a payment counts
   * (RECIEVR_WITNESS_RPC_<CHAIN>, comma separated). Required on a live server
   * for every chain it watches, from a different provider than RECIEVR_RPC_<CHAIN>.
   */
  witnessRpcs: Partial<Record<ChainId, string[]>>;
  /** Decoy API key ids (RECIEVR_DECOY_KEY_IDS): any use pauses money going out. Make them with: recievr decoy-key new */
  decoyKeyIds: string[];
  /** Run schema changes at start (RECIEVR_DB_MIGRATE, default on). Off when the server has its own restricted login. */
  migrate: boolean;
  /** The ledger's head as kept off this machine (RECIEVR_LEDGER_ANCHOR, "<row>:<hash>" from: recievr ledger head). */
  ledgerAnchor?: string;
  /**
   * Launch limits, in cents: the most one checkout may ask for, and a project's checkouts in any 24 hours.
   * On by default for a live server ($5,000 and $25,000); RECIEVR_LIMIT_CHECKOUT_CENTS and
   * RECIEVR_LIMIT_DAILY_CENTS change them, and 0 turns one off. Off elsewhere unless set.
   */
  limits: { maxCheckoutCents?: number; dailyCheckoutCents?: number };
  /** Anti-money-laundering rules at the checkout: the payer-details line and blocked countries. */
  aml: { payerDetailsCents: number; blockedCountries: string[]; countryHeader: string | null };
  /**
   * Where Recievr's fees go, per chain (RECIEVR_TREASURY_<CHAIN>): a multisig the owners control. The payment
   * contracts were deployed paying it; fees left in Recievr's wallets are moved there once a wallet holds
   * `revenueMinimumDollars` (RECIEVR_REVENUE_MIN_DOLLARS, default 100) of them.
   */
  treasuries: Partial<Record<ChainId, string>>;
  revenueMinimumDollars: number;
  /**
   * Daily backups by the server holding the timed jobs (RECIEVR_BACKUP_DIR; needs RECIEVR_BACKUP_KEY). Keeps the
   * newest RECIEVR_BACKUP_KEEP (default 14) and, with RECIEVR_BACKUP_S3_URL, REGION, KEY_ID and SECRET, sends a
   * copy of each sealed file to storage off this machine.
   */
  backups?: { dir: string; keep: number; offsite?: { url: string; region: string; keyId: string; secret: string } };
  /** Random wait before a company's payments are paid out together, in seconds. */
  forwardDelaySeconds: [number, number] | null;
  /**
   * Development and rehearsal only; production refuses to start with either.
   * `webhookSink` delivers every webhook to one local receiver instead of the
   * merchant (the real URL checks still run on the merchant's address).
   * `clockOffsetMs` moves the server's clock, to rehearse waits like the
   * 24-hour address lock without waiting.
   */
  dev: { webhookSink: string | null; clockOffsetMs: number };
  signerUrl: string | null;
  signerKey: string | null;
  /**
   * Files for mutual TLS with the signer: this server's client certificate
   * and key, and the authority that signed the signer's certificate
   * (RECIEVR_SIGNER_CLIENT_CERT, RECIEVR_SIGNER_CLIENT_KEY, RECIEVR_SIGNER_CA).
   * Required for real money; the signer refuses callers without one.
   */
  signerTls: { cert: string; key: string; ca: string } | null;
  blocklistFile: string | null;
  trustProxy: boolean;
  /** Local database folder (single-server mode, no Postgres). */
  dataDir: string | null;
  /** Data keys for encrypting records at rest, newest first: [keyId, 32-byte key]. */
  dataKeys: [string, Buffer][];
  /** Whether merchants may be added over HTTP. Off by default: projects are added with the CLI. */
  allowOnboarding: boolean;
  /** Ask nodes for whole-token activity and match our addresses locally. */
  privateWatch: boolean;
  /**
   * Receive each watched network's own coin (ETH, BNB, POL, AVAX) as well as tokens. Needs private watching off:
   * a coin's balance can't be read without naming the address, so run your own nodes for it. On unless
   * RECIEVR_NATIVE_COINS=0.
   */
  nativeCoins: boolean;
  /** Show an approximate local price beside the dollar price. */
  localPrices: boolean;
  /**
   * Bitcoin: two independent data services in the Esplora format (RECIEVR_BITCOIN_ESPLORA, comma separated). Every
   * payment must be seen on both. Bitcoin is received only with these, RECIEVR_XPUB_BITCOIN (the signer's Bitcoin
   * branch) and RECIEVR_HOT_BITCOIN (Recievr's own Bitcoin fee address, the same one the signer is set to pay).
   */
  bitcoinEsplora: string[];
  /** Businesses may connect their own card accounts and take cards. Off unless RECIEVR_CARDS=1. */
  cards: boolean;
  /**
   * Solana: two independent providers (RECIEVR_SOLANA_RPC, comma separated), the signer's pinned address key
   * (RECIEVR_SOLANA_SIGNER_KEY) and Recievr's fee address (RECIEVR_HOT_SOLANA). Null, and Solana isn't offered,
   * unless RECIEVR_SOLANA=1.
   */
  solana: { rpcs: [string, string]; signerKey: string; /** Kept out of hotWallets on purpose: nothing is ever paid out from it. */ feeWallet: string } | null;
  /**
   * Owner dashboard. `origin` is the exact address owners open (a hidden
   * subdomain in production, https only); passkeys are bound to its host name.
   * The listener stays on this machine; a reverse proxy serves the origin.
   */
  /** `alertPushUrl` (RECIEVR_ALERT_PUSH_URL): an ntfy topic, Telegram bot or chat webhook that gets every owner alert too. */
  admin: { port: number; host: string; origin: string; rpID: string; allowIps: string[]; smtpUrl: string | null; alertFrom: string | null; alertPushUrl: string | null };
  /**
   * Merchant dashboard (sign-up and sign-in). Off unless RECIEVR_APP_ORIGIN is
   * set. On the sandbox server accounts open in test mode; on the live server
   * (a different address, such as live.recievr.com) a business can take live
   * payments only after an owner approves its details.
   * Sign-up codes go out by email through `mailUrl` (SMTP) from `mailFrom`.
   */
  app: { port: number; host: string; origin: string | null; rpID: string | null; mailUrl: string | null; mailFrom: string | null; otherDashboard: string | null; testLink: { url?: string; secret: string } | null };
  /**
   * Emailed receipts for customers who ask for one at checkout. Off unless an
   * SMTP address and a sender are set: RECIEVR_RECEIPT_SMTP_URL (or the
   * server's other SMTP setting) and RECIEVR_RECEIPT_FROM, e.g.
   * "receipts@recievr.com". Each receipt shows the shop's name as the sender.
   */
  receipts: { smtpUrl: string; from: string } | null;
  /** Smallest fee per payment Recievr pays out itself, in cents. RECIEVR_FEE_MIN_CENTS; default 25. */
  feeMinCents: number | null;
};

/** RECIEVR_DATA_KEY="k2:<base64 32 bytes>,k1:<base64 32 bytes>": newest first; older keys only read. */
export function parseDataKeys(v: string | undefined): [string, Buffer][] {
  if (!v?.trim()) return [];
  return v.split(",").map((part) => {
    const [id, b64] = part.trim().split(":");
    const key = Buffer.from(b64 ?? "", "base64");
    if (!id || !/^[a-z0-9_-]{1,16}$/i.test(id) || key.length !== 32) throw new Error("RECIEVR_DATA_KEY must be id:base64 pairs of 32-byte keys, e.g. k1:$(openssl rand -base64 32)");
    return [id, key];
  });
}

const CHAIN_ENV: ChainId[] = ["ethereum", "arbitrum", "base", "optimism", "polygon", "bsc", "avalanche", "tron", "bitcoin", "litecoin", "dogecoin"];
const DEV_MNEMONIC = "test test test test test test test test test test test junk"; // public; never fund

/** A comma separated list, trimmed, empty entries dropped. */
function splitList(v: string | undefined): string[] {
  return (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === "production";
  const sandbox = env.RECIEVR_SANDBOX === "1";
  const per = (prefix: string) => {
    const out: Partial<Record<ChainId, string>> = {};
    for (const c of CHAIN_ENV) {
      const v = env[`${prefix}_${c.toUpperCase()}`]?.trim();
      if (v) out[c] = v;
    }
    return out;
  };
  const problems: string[] = [];
  let pepper = env.RECIEVR_PEPPER ?? "";
  let xpubs = per("RECIEVR_XPUB");
  let hotWallets = per("RECIEVR_HOT");
  let vaultXpubs = per("RECIEVR_VAULT_XPUB");

  if (sandbox) {
    // The sandbox must never be able to reach real money: no signer, no live contracts.
    if (env.RECIEVR_SIGNER_URL || env.RECIEVR_SIGNER_KEY || env.RECIEVR_SIGNER_CLIENT_CERT) problems.push("the sandbox never talks to a signer: remove RECIEVR_SIGNER_URL, RECIEVR_SIGNER_KEY and the RECIEVR_SIGNER_ certificate files");
    if (Object.keys(per("RECIEVR_ROUTER")).length || Object.keys(per("RECIEVR_TUNNEL_FACTORY")).length) problems.push("the sandbox uses no live contracts: remove RECIEVR_ROUTER_* and RECIEVR_TUNNEL_FACTORY_*");
    if (env.RECIEVR_SANDBOX_CONFIRM !== "no-real-money") problems.push('set RECIEVR_SANDBOX_CONFIRM=no-real-money to confirm this server is the sandbox');
  }
  if (production) {
    if (pepper.length < 32) problems.push("RECIEVR_PEPPER must be at least 32 characters");
    if (!env.DATABASE_URL && !env.RECIEVR_DATA_DIR) problems.push("DATABASE_URL or RECIEVR_DATA_DIR is required");
    if (parseDataKeys(env.RECIEVR_DATA_KEY).length === 0) problems.push("RECIEVR_DATA_KEY is required so records are encrypted at rest");
    if (Object.keys(xpubs).length === 0) problems.push("at least one RECIEVR_XPUB_<CHAIN> is required");
    for (const c of Object.keys(hotWallets)) if (!SAME_COIN_CHAINS.includes(c as ChainId) && !vaultXpubs[c as ChainId]) problems.push(`RECIEVR_VAULT_XPUB_${c.toUpperCase()} is required so each company has its own wallet on ${c}`);
    if (!sandbox && (!env.RECIEVR_SIGNER_URL || !env.RECIEVR_SIGNER_KEY)) problems.push("RECIEVR_SIGNER_URL and RECIEVR_SIGNER_KEY are required");
    if (!sandbox) {
      const files = ["RECIEVR_SIGNER_CLIENT_CERT", "RECIEVR_SIGNER_CLIENT_KEY", "RECIEVR_SIGNER_CA"] as const;
      const missing = files.filter((k) => !env[k]);
      if (missing.length) problems.push(`${missing.join(", ")} required: the signer only answers callers with a client certificate`);
      else for (const k of files) if (!existsSync(env[k]!)) problems.push(`${k}: no file at ${env[k]}`);
    }
    if (!sandbox && !env.RECIEVR_BLOCKLIST_FILE) problems.push("RECIEVR_BLOCKLIST_FILE is required: a sanctions list of addresses, refreshed at least daily");
    if (!/^https:\/\//.test(env.RECIEVR_CHECKOUT_ORIGIN ?? "")) problems.push("RECIEVR_CHECKOUT_ORIGIN must be an https origin");
    if (!/^https:\/\/[a-z0-9.-]+$/.test(env.RECIEVR_DASHBOARD_ORIGIN ?? "")) problems.push("RECIEVR_DASHBOARD_ORIGIN must be the dashboard's https origin, e.g. https://desk-7k2.recievr.com");
    if (!sandbox) for (const c of new Set([...Object.keys(per("RECIEVR_ROUTER")), ...Object.keys(per("RECIEVR_TUNNEL_FACTORY"))])) if (!per("RECIEVR_TREASURY")[c as ChainId]) problems.push(`RECIEVR_TREASURY_${c.toUpperCase()} is required: the treasury the ${c} payment contracts were deployed to pay`);
    if (!sandbox && xpubs.bitcoin) {
      const urls = splitList(env.RECIEVR_BITCOIN_ESPLORA);
      if (urls.length < 2 || new Set(urls.map((u) => (URL.canParse(u) ? new URL(u).host : u))).size < 2) problems.push("RECIEVR_BITCOIN_ESPLORA needs two Bitcoin data services on different hosts, so a payment is never counted on one service's word");
      if (!hotWallets.bitcoin) problems.push("RECIEVR_HOT_BITCOIN is required: Recievr's own Bitcoin fee address, the one the signer is set to pay");
    }
    if (env.RECIEVR_DEV_WEBHOOK_SINK || env.RECIEVR_DEV_CLOCK_OFFSET_MS) problems.push("RECIEVR_DEV_WEBHOOK_SINK and RECIEVR_DEV_CLOCK_OFFSET_MS are for rehearsals only; remove them");
  }
  // Solana is asked for by name, and then every piece must be there: a half-set network must never take a payment.
  let solana: Config["solana"] = null;
  if (env.RECIEVR_SOLANA === "1") {
    const urls = splitList(env.RECIEVR_SOLANA_RPC);
    const key = env.RECIEVR_SOLANA_SIGNER_KEY?.trim() ?? "";
    const fee = env.RECIEVR_HOT_SOLANA?.trim() ?? "";
    const before = problems.length;
    if (sandbox) problems.push("the sandbox doesn't simulate Solana yet: remove RECIEVR_SOLANA");
    if (urls.length !== 2 || new Set(urls.map((u) => (URL.canParse(u) ? new URL(u).host : u))).size !== 2) problems.push("RECIEVR_SOLANA_RPC needs exactly two Solana providers on different hosts, so a payment is never counted on one provider's word");
    if (!isSolanaAddress(key) || !isOnCurve(key)) problems.push("RECIEVR_SOLANA_SIGNER_KEY is required: the public key the signer signs Solana deposit addresses with");
    if (!isSolanaAddress(fee) || !isOnCurve(fee)) problems.push("RECIEVR_HOT_SOLANA is required: Recievr's own Solana fee wallet, the one the signer is set to pay");
    if (key && key === fee) problems.push("RECIEVR_SOLANA_SIGNER_KEY and RECIEVR_HOT_SOLANA must be different keys");
    if (env.RECIEVR_PRIVATE_WATCH !== "0") problems.push("Solana needs RECIEVR_PRIVATE_WATCH=0: finding a payment names its address to the provider (use your own node for the first one)");
    if (!env.RECIEVR_SIGNER_URL || !env.RECIEVR_SIGNER_KEY) problems.push("Solana needs the signer: RECIEVR_SIGNER_URL and RECIEVR_SIGNER_KEY");
    if (problems.length === before) {
      solana = { rpcs: [urls[0]!, urls[1]!], signerKey: key, feeWallet: fee };
    }
  }
  const cards = env.RECIEVR_CARDS === "1";
  if (cards && !env.RECIEVR_DATA_KEY) problems.push("RECIEVR_CARDS needs RECIEVR_DATA_KEY: it keeps businesses' card account keys, and they must be encrypted");
  if (problems.length) throw new Error(`refusing to start:\n - ${problems.join("\n - ")}`);
  if (sandbox) {
    // Test mode moves nothing real: a network that receives payments but has no shared wallet set uses a
    // made-up one, so a simulated payout always has a sender. (It is a public test address; nothing is sent.)
    for (const c of Object.keys(xpubs) as ChainId[]) if (!hotWallets[c] && CHAINS[c].family === "evm") hotWallets = { ...hotWallets, [c]: SANDBOX_SHARED_WALLET };
  }
  if (!production) {
    if (pepper.length < 32) pepper = "dev-only-pepper-not-secret-0123456789abcdef";
    if (Object.keys(xpubs).length === 0) {
      // Development only: the public test mnemonic. Anyone can spend these; never send real funds.
      const root = HDKey.fromMasterSeed(mnemonicToSeedSync(DEV_MNEMONIC));
      const evm = root.derive("m/44'/60'/0'/1").publicExtendedKey;
      xpubs = { arbitrum: evm, base: evm, ethereum: evm, tron: root.derive("m/44'/195'/0'/1").publicExtendedKey, bitcoin: root.derive("m/84'/0'/0'/1").publicExtendedKey };
    }
    if (Object.keys(hotWallets).length === 0) {
      const hot = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
      hotWallets = { arbitrum: hot, base: hot, ethereum: hot, tron: "TPxHkrhCkT8gqx6k6MsVK6UvpFJuhKkkv9", bitcoin: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" };
    }
    if (Object.keys(vaultXpubs).length === 0) {
      // Development only: company wallets on the public test mnemonic. Never send real funds.
      const root = HDKey.fromMasterSeed(mnemonicToSeedSync(DEV_MNEMONIC));
      const evm = root.derive("m/44'/60'/0'/2").publicExtendedKey;
      vaultXpubs = { arbitrum: evm, base: evm, ethereum: evm, tron: root.derive("m/44'/195'/0'/2").publicExtendedKey, bitcoin: root.derive("m/84'/0'/0'/2").publicExtendedKey };
    }
  }
  for (const [c, x] of Object.entries(xpubs)) if (/^[xtyz]prv/.test(x)) throw new Error(`RECIEVR_XPUB_${c.toUpperCase()} is a private key: give the server an xpub only`);
  for (const [k, v] of [...Object.entries(per("RECIEVR_ROUTER")), ...Object.entries(per("RECIEVR_TUNNEL_FACTORY"))]) if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`the contract address for ${k} must be a 0x address`);
  for (const [c, x] of Object.entries(vaultXpubs)) if (/^[xtyz]prv/.test(x)) throw new Error(`RECIEVR_VAULT_XPUB_${c.toUpperCase()} is a private key: give the server an xpub only`);
  return {
    production,
    sandbox,
    livemode: production && !sandbox,
    port: Number(env.PORT ?? 8787),
    databaseUrl: env.DATABASE_URL || null,
    pepper,
    checkoutOrigin: env.RECIEVR_CHECKOUT_ORIGIN ?? "http://localhost:5173",
    siteUrl: env.RECIEVR_SITE_URL && /^https:\/\/[a-z0-9.-]+(\/.*)?$/i.test(env.RECIEVR_SITE_URL) ? env.RECIEVR_SITE_URL : null,
    xpubs,
    hotWallets,
    vaultXpubs,
    rpcs: Object.fromEntries(Object.entries(per("RECIEVR_RPC")).map(([c, v]) => [c, v.split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u))])),
    migrate: env.RECIEVR_DB_MIGRATE !== "0",
    decoyKeyIds: (env.RECIEVR_DECOY_KEY_IDS ?? "").split(",").map((x) => x.trim()).filter((x) => /^[A-Za-z0-9]{12}$/.test(x)),
    ...(env.RECIEVR_LEDGER_ANCHOR?.trim() ? { ledgerAnchor: env.RECIEVR_LEDGER_ANCHOR.trim() } : {}),
    witnessRpcs: Object.fromEntries(Object.entries(per("RECIEVR_WITNESS_RPC")).map(([c, v]) => [c, v.split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u))])),
    reconcileRpcs: Object.fromEntries(Object.entries(per("RECIEVR_RECONCILE_RPC")).map(([c, v]) => [c, v.split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u))])),
    treasuries: (() => {
      const t = per("RECIEVR_TREASURY");
      for (const [c, a] of Object.entries(t)) {
        if (!isValidPayoutAddress(c as ChainId, a)) throw new Error(`RECIEVR_TREASURY_${c.toUpperCase()} isn't a valid ${c} address (check its capital letters)`);
        const hot = hotWallets[c as ChainId];
        if (hot && hot.toLowerCase() === a.toLowerCase()) throw new Error(`RECIEVR_TREASURY_${c.toUpperCase()} can't be the hot wallet: fees must leave the wallet that sends payouts`);
      }
      return t;
    })(),
    revenueMinimumDollars: (() => {
      const v = Number(env.RECIEVR_REVENUE_MIN_DOLLARS ?? 100);
      if (!Number.isSafeInteger(v) || v < 1) throw new Error("RECIEVR_REVENUE_MIN_DOLLARS must be a whole number of dollars, at least 1");
      return v;
    })(),
    ...(() => {
      const dir = env.RECIEVR_BACKUP_DIR?.trim();
      if (!dir) return {};
      if (!env.RECIEVR_BACKUP_KEY?.trim()) throw new Error("RECIEVR_BACKUP_DIR is set but RECIEVR_BACKUP_KEY isn't: backups are sealed with it");
      const keep = Number(env.RECIEVR_BACKUP_KEEP ?? 14);
      if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("RECIEVR_BACKUP_KEEP must be a whole number, at least 1");
      const url = env.RECIEVR_BACKUP_S3_URL?.trim();
      if (!url) return { backups: { dir, keep } };
      if (!/^https:\/\//.test(url)) throw new Error("RECIEVR_BACKUP_S3_URL must start with https://");
      const region = env.RECIEVR_BACKUP_S3_REGION?.trim(), keyId = env.RECIEVR_BACKUP_S3_KEY_ID?.trim(), secret = env.RECIEVR_BACKUP_S3_SECRET?.trim();
      if (!region || !keyId || !secret) throw new Error("RECIEVR_BACKUP_S3_URL needs RECIEVR_BACKUP_S3_REGION, RECIEVR_BACKUP_S3_KEY_ID and RECIEVR_BACKUP_S3_SECRET");
      return { backups: { dir, keep, offsite: { url: url.replace(/\/+$/, ""), region, keyId, secret } } };
    })(),
    limits: (() => {
      const live = production && !sandbox;
      const read = (name: string, liveDefault: number) => {
        const raw = env[name]?.trim();
        const v = raw ? Number(raw) : live ? liveDefault : 0;
        if (!Number.isSafeInteger(v) || v < 0) throw new Error(`${name} must be a whole number of cents (0 turns it off)`);
        return v || undefined;
      };
      const max = read("RECIEVR_LIMIT_CHECKOUT_CENTS", 500_000);
      const daily = read("RECIEVR_LIMIT_DAILY_CENTS", 2_500_000);
      return { ...(max ? { maxCheckoutCents: max } : {}), ...(daily ? { dailyCheckoutCents: daily } : {}) };
    })(),
    aml: (() => {
      const raw = env.RECIEVR_PAYER_DETAILS_CENTS?.trim();
      const payerDetailsCents = raw ? Number(raw) : 100_000;
      if (!Number.isSafeInteger(payerDetailsCents) || payerDetailsCents < 0) throw new Error("RECIEVR_PAYER_DETAILS_CENTS must be a whole number of cents (0 turns it off)");
      const list = (env.RECIEVR_BLOCKED_COUNTRIES ?? "CU,IR,KP,SY").split(",").map((c) => c.trim().toUpperCase()).filter(Boolean);
      if (list.some((c) => !/^[A-Z]{2}$/.test(c))) throw new Error("RECIEVR_BLOCKED_COUNTRIES is a comma-separated list of two-letter country codes");
      const header = env.RECIEVR_COUNTRY_HEADER?.trim().toLowerCase() || null;
      return { payerDetailsCents, blockedCountries: list, countryHeader: header };
    })(),
    forwardDelaySeconds: (() => {
      const v = env.RECIEVR_FORWARD_DELAY_SECONDS?.trim();
      if (!v) return null;
      const [a, b] = v.split(",").map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b) || (a as number) < 0 || (b as number) < (a as number)) throw new Error("RECIEVR_FORWARD_DELAY_SECONDS must be min,max in whole seconds");
      return [a, b] as [number, number];
    })(),
    dev: {
      webhookSink: production ? null : env.RECIEVR_DEV_WEBHOOK_SINK || null,
      clockOffsetMs: production ? 0 : Number(env.RECIEVR_DEV_CLOCK_OFFSET_MS ?? 0) || 0,
    },
    routers: per("RECIEVR_ROUTER"),
    tunnels: per("RECIEVR_TUNNEL_FACTORY"),
    signerUrl: env.RECIEVR_SIGNER_URL || null,
    signerKey: env.RECIEVR_SIGNER_KEY || null,
    signerTls:
      env.RECIEVR_SIGNER_CLIENT_CERT && env.RECIEVR_SIGNER_CLIENT_KEY && env.RECIEVR_SIGNER_CA
        ? { cert: env.RECIEVR_SIGNER_CLIENT_CERT, key: env.RECIEVR_SIGNER_CLIENT_KEY, ca: env.RECIEVR_SIGNER_CA }
        : null,
    blocklistFile: env.RECIEVR_BLOCKLIST_FILE || null,
    trustProxy: env.RECIEVR_TRUST_PROXY === "1",
    dataDir: env.RECIEVR_DATA_DIR || null,
    dataKeys: parseDataKeys(env.RECIEVR_DATA_KEY),
    allowOnboarding: env.RECIEVR_ALLOW_ONBOARDING === "1",
    privateWatch: env.RECIEVR_PRIVATE_WATCH !== "0",
    nativeCoins: env.RECIEVR_NATIVE_COINS !== "0",
    localPrices: env.RECIEVR_LOCAL_PRICES !== "0",
    bitcoinEsplora: splitList(env.RECIEVR_BITCOIN_ESPLORA),
    solana,
    cards,
    admin: (() => {
      const port = Number(env.RECIEVR_ADMIN_PORT ?? 8788);
      const origin = (env.RECIEVR_DASHBOARD_ORIGIN || `http://localhost:${port}`).replace(/\/+$/, "");
      return {
        port,
        host: env.RECIEVR_ADMIN_HOST || "127.0.0.1",
        origin,
        rpID: new URL(origin).hostname,
        allowIps: (env.RECIEVR_ADMIN_ALLOW_IPS ?? "").split(",").map((x) => x.trim()).filter(Boolean),
        smtpUrl: env.RECIEVR_SMTP_URL || null,
        alertFrom: env.RECIEVR_ALERT_FROM || null,
        alertPushUrl: env.RECIEVR_ALERT_PUSH_URL?.trim() || null,
      };
    })(),
    app: (() => {
      const origin = env.RECIEVR_APP_ORIGIN ? env.RECIEVR_APP_ORIGIN.replace(/\/+$/, "") : null;
      return {
        port: Number(env.RECIEVR_APP_PORT ?? 8789),
        host: env.RECIEVR_APP_HOST || "127.0.0.1",
        origin,
        rpID: origin ? new URL(origin).hostname : null,
        mailUrl: env.RECIEVR_APP_SMTP_URL || env.RECIEVR_SMTP_URL || null,
        mailFrom: env.RECIEVR_APP_MAIL_FROM || null,
        /** The other merchant dashboard (live from the sandbox, test from live), for the switch at the top. */
        otherDashboard: env.RECIEVR_APP_OTHER_URL ? env.RECIEVR_APP_OTHER_URL.replace(/\/+$/, "") : null,
        // One account for both dashboards: the live server opens test mode through this private link.
        // Live sets the URL (inside the private network) and the secret; the test server sets the secret only.
        testLink: (() => {
          const secret = env.RECIEVR_TEST_LINK_SECRET || "";
          if (!secret) return null;
          if (secret.length < 32) throw new Error("RECIEVR_TEST_LINK_SECRET must be at least 32 characters");
          const url = env.RECIEVR_TEST_LINK_URL ? env.RECIEVR_TEST_LINK_URL.replace(/\/+$/, "") : undefined;
          return url ? { url, secret } : { secret };
        })(),
      };
    })(),
    receipts: (() => {
      const smtpUrl = env.RECIEVR_RECEIPT_SMTP_URL || env.RECIEVR_SMTP_URL || env.RECIEVR_APP_SMTP_URL || "";
      const from = (env.RECIEVR_RECEIPT_FROM ?? "").trim();
      if (!smtpUrl || !from) return null;
      if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(from)) throw new Error("RECIEVR_RECEIPT_FROM must be a plain email address, e.g. receipts@recievr.com");
      return { smtpUrl, from };
    })(),
    feeMinCents: (() => {
      const v = env.RECIEVR_FEE_MIN_CENTS;
      if (v === undefined || v === "") return null;
      if (!/^\d{1,4}$/.test(v)) throw new Error("RECIEVR_FEE_MIN_CENTS must be whole cents, 0 to 9999");
      return Number(v);
    })(),
  };
}

/** "<row>:<hash>" as printed by `recievr ledger head`. */
export function parseAnchor(v: string | undefined): { n: number; hash: string } | null {
  const m = v ? /^(\d+):([0-9a-f]{64}|genesis)$/.exec(v.trim()) : null;
  if (v && !m) throw new Error("a ledger anchor is <row number>:<hash>, as printed by: recievr ledger head");
  return m ? { n: Number(m[1]), hash: m[2] as string } : null;
}

/** The provider behind a node address: its last two host labels (eu.alchemy.com and us.alchemy.com are one provider). */
export function providerOf(url: string): string {
  const host = new URL(url).hostname.toLowerCase();
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host === "localhost" ? host : host.split(".").slice(-2).join(".");
}

/** Why the witnesses aren't enough for these chains, if they aren't: none set, or the same provider as the main nodes. */
export function witnessProblems(chains: ChainId[], main: Partial<Record<ChainId, readonly string[]>>, witness: Partial<Record<ChainId, readonly string[]>>): string[] {
  const out: string[] = [];
  for (const c of chains) {
    const w = witness[c] ?? [];
    if (!w.length) {
      out.push(`${c}: no second provider (RECIEVR_WITNESS_RPC_${c.toUpperCase()})`);
      continue;
    }
    const mainProviders = new Set((main[c] ?? []).map(providerOf));
    const shared = [...new Set(w.map(providerOf))].filter((p) => mainProviders.has(p));
    if (shared.length) out.push(`${c}: the second provider must be a different company from the main nodes (both use ${shared.join(", ")})`);
  }
  return out;
}

/**
 * The engine settings that follow from this server's configuration. The server and the owner's
 * command-line tool both build their engine from here, so a project added from the command line
 * gets the same rules as one added over HTTP (in test mode: no wait on a new payout address).
 */
export function engineSettings(cfg: Config): Pick<EngineConfig, "pepper" | "checkoutBase" | "routers" | "hotWallets"> & Partial<EngineConfig> {
  return {
    pepper: cfg.pepper,
    checkoutBase: cfg.checkoutOrigin,
    routers: cfg.routers,
    hotWallets: cfg.hotWallets,
    livemode: cfg.livemode,
    sandbox: cfg.sandbox,
    // The sandbox's simulated chain is the only thing it receives on: its company-wallet networks. A real
    // server is given the networks it actually watches when it starts (main.ts); until then, none.
    depositChains: cfg.sandbox ? (Object.keys(cfg.hotWallets) as ChainId[]).filter((c) => RECEIVING_CHAINS.includes(c)) : [],
    ...cfg.limits,
    payerDetailsCents: cfg.aml.payerDetailsCents,
    blockedCountries: cfg.aml.blockedCountries,
    ...(cfg.siteUrl ? { siteUrl: cfg.siteUrl } : {}),
    ...(cfg.feeMinCents !== null ? { feeMinCents: cfg.feeMinCents } : {}),
    ...(cfg.sandbox ? { forwardDelayMinSeconds: 0, forwardDelayMaxSeconds: 0 } : cfg.forwardDelaySeconds ? { forwardDelayMinSeconds: cfg.forwardDelaySeconds[0], forwardDelayMaxSeconds: cfg.forwardDelaySeconds[1] } : {}),
  };
}

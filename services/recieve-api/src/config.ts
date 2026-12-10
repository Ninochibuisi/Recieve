/**
 * Configuration from the environment. Production refuses to start without
 * the pieces that keep money safe; development fills in clearly marked
 * stand-ins (in-process database, public test keys, a refusing signer).
 */
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { isValidPayoutAddress, type ChainId } from "@recieve/core";

export type Config = {
  production: boolean;
  /**
   * The hosted sandbox (RECIEVE_SANDBOX=1): test keys only, simulated payments, no real signer and no
   * watching of real networks for deposits. In production it keeps every other startup check.
   */
  sandbox: boolean;
  /** Real money: production and not the sandbox. */
  livemode: boolean;
  port: number;
  databaseUrl: string | null;
  pepper: string;
  checkoutOrigin: string;
  /** Recieve's public site; the checkout footer links there with each shop's referral code. */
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
   * one-time forwarder that can only pay the merchant, and Recieve never
   * holds the money.
   */
  tunnels: Partial<Record<ChainId, string>>;
  /** Your own chain nodes per chain (comma separated, tried in order). Unset chains use public nodes. */
  rpcs: Partial<Record<ChainId, string[]>>;
  /**
   * Nodes for reconciliation, which asks what Recieve's own addresses hold.
   * Kept apart from the watching nodes so those never learn our addresses;
   * point these at nodes you run. RECIEVE_RECONCILE_RPC_<CHAIN>, comma separated.
   */
  reconcileRpcs: Partial<Record<ChainId, string[]>>;
  /**
   * A second node provider per chain that must agree before a payment counts
   * (RECIEVE_WITNESS_RPC_<CHAIN>, comma separated). Required on a live server
   * for every chain it watches, from a different provider than RECIEVE_RPC_<CHAIN>.
   */
  witnessRpcs: Partial<Record<ChainId, string[]>>;
  /** Decoy API key ids (RECIEVE_DECOY_KEY_IDS): any use pauses money going out. Make them with: recieve decoy-key new */
  decoyKeyIds: string[];
  /** Run schema changes at start (RECIEVE_DB_MIGRATE, default on). Off when the server has its own restricted login. */
  migrate: boolean;
  /** The ledger's head as kept off this machine (RECIEVE_LEDGER_ANCHOR, "<row>:<hash>" from: recieve ledger head). */
  ledgerAnchor?: string;
  /**
   * Launch limits, in cents: the most one checkout may ask for, and a project's checkouts in any 24 hours.
   * On by default for a live server ($5,000 and $25,000); RECIEVE_LIMIT_CHECKOUT_CENTS and
   * RECIEVE_LIMIT_DAILY_CENTS change them, and 0 turns one off. Off elsewhere unless set.
   */
  limits: { maxCheckoutCents?: number; dailyCheckoutCents?: number };
  /**
   * Where Recieve's fees go, per chain (RECIEVE_TREASURY_<CHAIN>): a multisig the owners control. The payment
   * contracts were deployed paying it; fees left in Recieve's wallets are moved there once a wallet holds
   * `revenueMinimumDollars` (RECIEVE_REVENUE_MIN_DOLLARS, default 100) of them.
   */
  treasuries: Partial<Record<ChainId, string>>;
  revenueMinimumDollars: number;
  /**
   * Daily backups by the server holding the timed jobs (RECIEVE_BACKUP_DIR; needs RECIEVE_BACKUP_KEY). Keeps the
   * newest RECIEVE_BACKUP_KEEP (default 14) and, with RECIEVE_BACKUP_S3_URL, REGION, KEY_ID and SECRET, sends a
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
   * Owner dashboard. `origin` is the exact address owners open (a hidden
   * subdomain in production, https only); passkeys are bound to its host name.
   * The listener stays on this machine; a reverse proxy serves the origin.
   */
  admin: { port: number; host: string; origin: string; rpID: string; allowIps: string[]; smtpUrl: string | null; alertFrom: string | null };
  /**
   * Merchant dashboard (sign-up and sign-in). Off unless RECIEVE_APP_ORIGIN is
   * set, and only on the sandbox server: new accounts open in test mode.
   * Sign-up codes go out by email through `mailUrl` (SMTP) from `mailFrom`.
   */
  app: { port: number; host: string; origin: string | null; rpID: string | null; mailUrl: string | null; mailFrom: string | null };
};

/** RECIEVE_DATA_KEY="k2:<base64 32 bytes>,k1:<base64 32 bytes>": newest first; older keys only read. */
export function parseDataKeys(v: string | undefined): [string, Buffer][] {
  if (!v?.trim()) return [];
  return v.split(",").map((part) => {
    const [id, b64] = part.trim().split(":");
    const key = Buffer.from(b64 ?? "", "base64");
    if (!id || !/^[a-z0-9_-]{1,16}$/i.test(id) || key.length !== 32) throw new Error("RECIEVE_DATA_KEY must be id:base64 pairs of 32-byte keys, e.g. k1:$(openssl rand -base64 32)");
    return [id, key];
  });
}

const CHAIN_ENV: ChainId[] = ["ethereum", "arbitrum", "base", "optimism", "polygon", "bsc", "avalanche", "tron", "bitcoin", "litecoin", "dogecoin"];
const DEV_MNEMONIC = "test test test test test test test test test test test junk"; // public; never fund

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === "production";
  const sandbox = env.RECIEVE_SANDBOX === "1";
  const per = (prefix: string) => {
    const out: Partial<Record<ChainId, string>> = {};
    for (const c of CHAIN_ENV) {
      const v = env[`${prefix}_${c.toUpperCase()}`]?.trim();
      if (v) out[c] = v;
    }
    return out;
  };
  const problems: string[] = [];
  let pepper = env.RECIEVE_PEPPER ?? "";
  let xpubs = per("RECIEVE_XPUB");
  let hotWallets = per("RECIEVE_HOT");
  let vaultXpubs = per("RECIEVE_VAULT_XPUB");

  if (sandbox) {
    // The sandbox must never be able to reach real money: no signer, no live contracts.
    if (env.RECIEVE_SIGNER_URL || env.RECIEVE_SIGNER_KEY) problems.push("the sandbox never talks to a signer: remove RECIEVE_SIGNER_URL and RECIEVE_SIGNER_KEY");
    if (Object.keys(per("RECIEVE_ROUTER")).length || Object.keys(per("RECIEVE_TUNNEL_FACTORY")).length) problems.push("the sandbox uses no live contracts: remove RECIEVE_ROUTER_* and RECIEVE_TUNNEL_FACTORY_*");
    if (env.RECIEVE_SANDBOX_CONFIRM !== "no-real-money") problems.push('set RECIEVE_SANDBOX_CONFIRM=no-real-money to confirm this server is the sandbox');
  }
  if (production) {
    if (pepper.length < 32) problems.push("RECIEVE_PEPPER must be at least 32 characters");
    if (!env.DATABASE_URL && !env.RECIEVE_DATA_DIR) problems.push("DATABASE_URL or RECIEVE_DATA_DIR is required");
    if (parseDataKeys(env.RECIEVE_DATA_KEY).length === 0) problems.push("RECIEVE_DATA_KEY is required so records are encrypted at rest");
    if (Object.keys(xpubs).length === 0) problems.push("at least one RECIEVE_XPUB_<CHAIN> is required");
    for (const c of Object.keys(hotWallets)) if (!vaultXpubs[c as ChainId]) problems.push(`RECIEVE_VAULT_XPUB_${c.toUpperCase()} is required so each company has its own wallet on ${c}`);
    if (!sandbox && (!env.RECIEVE_SIGNER_URL || !env.RECIEVE_SIGNER_KEY)) problems.push("RECIEVE_SIGNER_URL and RECIEVE_SIGNER_KEY are required");
    if (!sandbox && !env.RECIEVE_BLOCKLIST_FILE) problems.push("RECIEVE_BLOCKLIST_FILE is required: a sanctions list of addresses, refreshed at least daily");
    if (!/^https:\/\//.test(env.RECIEVE_CHECKOUT_ORIGIN ?? "")) problems.push("RECIEVE_CHECKOUT_ORIGIN must be an https origin");
    if (!/^https:\/\/[a-z0-9.-]+$/.test(env.RECIEVE_DASHBOARD_ORIGIN ?? "")) problems.push("RECIEVE_DASHBOARD_ORIGIN must be the dashboard's https origin, e.g. https://desk-7k2.senfive.com");
    if (!sandbox) for (const c of new Set([...Object.keys(per("RECIEVE_ROUTER")), ...Object.keys(per("RECIEVE_TUNNEL_FACTORY"))])) if (!per("RECIEVE_TREASURY")[c as ChainId]) problems.push(`RECIEVE_TREASURY_${c.toUpperCase()} is required: the treasury the ${c} payment contracts were deployed to pay`);
    if (env.RECIEVE_DEV_WEBHOOK_SINK || env.RECIEVE_DEV_CLOCK_OFFSET_MS) problems.push("RECIEVE_DEV_WEBHOOK_SINK and RECIEVE_DEV_CLOCK_OFFSET_MS are for rehearsals only; remove them");
  }
  if (problems.length) throw new Error(`refusing to start:\n - ${problems.join("\n - ")}`);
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
  for (const [c, x] of Object.entries(xpubs)) if (/^[xtyz]prv/.test(x)) throw new Error(`RECIEVE_XPUB_${c.toUpperCase()} is a private key: give the server an xpub only`);
  for (const [k, v] of [...Object.entries(per("RECIEVE_ROUTER")), ...Object.entries(per("RECIEVE_TUNNEL_FACTORY"))]) if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`the contract address for ${k} must be a 0x address`);
  for (const [c, x] of Object.entries(vaultXpubs)) if (/^[xtyz]prv/.test(x)) throw new Error(`RECIEVE_VAULT_XPUB_${c.toUpperCase()} is a private key: give the server an xpub only`);
  return {
    production,
    sandbox,
    livemode: production && !sandbox,
    port: Number(env.PORT ?? 8787),
    databaseUrl: env.DATABASE_URL || null,
    pepper,
    checkoutOrigin: env.RECIEVE_CHECKOUT_ORIGIN ?? "http://localhost:5173",
    siteUrl: env.RECIEVE_SITE_URL && /^https:\/\/[a-z0-9.-]+(\/.*)?$/i.test(env.RECIEVE_SITE_URL) ? env.RECIEVE_SITE_URL : null,
    xpubs,
    hotWallets,
    vaultXpubs,
    rpcs: Object.fromEntries(Object.entries(per("RECIEVE_RPC")).map(([c, v]) => [c, v.split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u))])),
    migrate: env.RECIEVE_DB_MIGRATE !== "0",
    decoyKeyIds: (env.RECIEVE_DECOY_KEY_IDS ?? "").split(",").map((x) => x.trim()).filter((x) => /^[A-Za-z0-9]{12}$/.test(x)),
    ...(env.RECIEVE_LEDGER_ANCHOR?.trim() ? { ledgerAnchor: env.RECIEVE_LEDGER_ANCHOR.trim() } : {}),
    witnessRpcs: Object.fromEntries(Object.entries(per("RECIEVE_WITNESS_RPC")).map(([c, v]) => [c, v.split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u))])),
    reconcileRpcs: Object.fromEntries(Object.entries(per("RECIEVE_RECONCILE_RPC")).map(([c, v]) => [c, v.split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u))])),
    treasuries: (() => {
      const t = per("RECIEVE_TREASURY");
      for (const [c, a] of Object.entries(t)) {
        if (!isValidPayoutAddress(c as ChainId, a)) throw new Error(`RECIEVE_TREASURY_${c.toUpperCase()} isn't a valid ${c} address (check its capital letters)`);
        const hot = hotWallets[c as ChainId];
        if (hot && hot.toLowerCase() === a.toLowerCase()) throw new Error(`RECIEVE_TREASURY_${c.toUpperCase()} can't be the hot wallet: fees must leave the wallet that sends payouts`);
      }
      return t;
    })(),
    revenueMinimumDollars: (() => {
      const v = Number(env.RECIEVE_REVENUE_MIN_DOLLARS ?? 100);
      if (!Number.isSafeInteger(v) || v < 1) throw new Error("RECIEVE_REVENUE_MIN_DOLLARS must be a whole number of dollars, at least 1");
      return v;
    })(),
    ...(() => {
      const dir = env.RECIEVE_BACKUP_DIR?.trim();
      if (!dir) return {};
      if (!env.RECIEVE_BACKUP_KEY?.trim()) throw new Error("RECIEVE_BACKUP_DIR is set but RECIEVE_BACKUP_KEY isn't: backups are sealed with it");
      const keep = Number(env.RECIEVE_BACKUP_KEEP ?? 14);
      if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("RECIEVE_BACKUP_KEEP must be a whole number, at least 1");
      const url = env.RECIEVE_BACKUP_S3_URL?.trim();
      if (!url) return { backups: { dir, keep } };
      if (!/^https:\/\//.test(url)) throw new Error("RECIEVE_BACKUP_S3_URL must start with https://");
      const region = env.RECIEVE_BACKUP_S3_REGION?.trim(), keyId = env.RECIEVE_BACKUP_S3_KEY_ID?.trim(), secret = env.RECIEVE_BACKUP_S3_SECRET?.trim();
      if (!region || !keyId || !secret) throw new Error("RECIEVE_BACKUP_S3_URL needs RECIEVE_BACKUP_S3_REGION, RECIEVE_BACKUP_S3_KEY_ID and RECIEVE_BACKUP_S3_SECRET");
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
      const max = read("RECIEVE_LIMIT_CHECKOUT_CENTS", 500_000);
      const daily = read("RECIEVE_LIMIT_DAILY_CENTS", 2_500_000);
      return { ...(max ? { maxCheckoutCents: max } : {}), ...(daily ? { dailyCheckoutCents: daily } : {}) };
    })(),
    forwardDelaySeconds: (() => {
      const v = env.RECIEVE_FORWARD_DELAY_SECONDS?.trim();
      if (!v) return null;
      const [a, b] = v.split(",").map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b) || (a as number) < 0 || (b as number) < (a as number)) throw new Error("RECIEVE_FORWARD_DELAY_SECONDS must be min,max in whole seconds");
      return [a, b] as [number, number];
    })(),
    dev: {
      webhookSink: production ? null : env.RECIEVE_DEV_WEBHOOK_SINK || null,
      clockOffsetMs: production ? 0 : Number(env.RECIEVE_DEV_CLOCK_OFFSET_MS ?? 0) || 0,
    },
    routers: per("RECIEVE_ROUTER"),
    tunnels: per("RECIEVE_TUNNEL_FACTORY"),
    signerUrl: env.RECIEVE_SIGNER_URL || null,
    signerKey: env.RECIEVE_SIGNER_KEY || null,
    blocklistFile: env.RECIEVE_BLOCKLIST_FILE || null,
    trustProxy: env.RECIEVE_TRUST_PROXY === "1",
    dataDir: env.RECIEVE_DATA_DIR || null,
    dataKeys: parseDataKeys(env.RECIEVE_DATA_KEY),
    allowOnboarding: env.RECIEVE_ALLOW_ONBOARDING === "1",
    privateWatch: env.RECIEVE_PRIVATE_WATCH !== "0",
    admin: (() => {
      const port = Number(env.RECIEVE_ADMIN_PORT ?? 8788);
      const origin = (env.RECIEVE_DASHBOARD_ORIGIN || `http://localhost:${port}`).replace(/\/+$/, "");
      return {
        port,
        host: env.RECIEVE_ADMIN_HOST || "127.0.0.1",
        origin,
        rpID: new URL(origin).hostname,
        allowIps: (env.RECIEVE_ADMIN_ALLOW_IPS ?? "").split(",").map((x) => x.trim()).filter(Boolean),
        smtpUrl: env.RECIEVE_SMTP_URL || null,
        alertFrom: env.RECIEVE_ALERT_FROM || null,
      };
    })(),
    app: (() => {
      const origin = env.RECIEVE_APP_ORIGIN ? env.RECIEVE_APP_ORIGIN.replace(/\/+$/, "") : null;
      return {
        port: Number(env.RECIEVE_APP_PORT ?? 8789),
        host: env.RECIEVE_APP_HOST || "127.0.0.1",
        origin,
        rpID: origin ? new URL(origin).hostname : null,
        mailUrl: env.RECIEVE_APP_SMTP_URL || env.RECIEVE_SMTP_URL || null,
        mailFrom: env.RECIEVE_APP_MAIL_FROM || null,
      };
    })(),
  };
}

/** "<row>:<hash>" as printed by `recieve ledger head`. */
export function parseAnchor(v: string | undefined): { n: number; hash: string } | null {
  const m = v ? /^(\d+):([0-9a-f]{64}|genesis)$/.exec(v.trim()) : null;
  if (v && !m) throw new Error("a ledger anchor is <row number>:<hash>, as printed by: recieve ledger head");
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
      out.push(`${c}: no second provider (RECIEVE_WITNESS_RPC_${c.toUpperCase()})`);
      continue;
    }
    const mainProviders = new Set((main[c] ?? []).map(providerOf));
    const shared = [...new Set(w.map(providerOf))].filter((p) => mainProviders.has(p));
    if (shared.length) out.push(`${c}: the second provider must be a different company from the main nodes (both use ${shared.join(", ")})`);
  }
  return out;
}

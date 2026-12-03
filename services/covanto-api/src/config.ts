/**
 * Configuration from the environment. Production refuses to start without
 * the pieces that keep money safe; development fills in clearly marked
 * stand-ins (in-process database, public test keys, a refusing signer).
 */
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import type { ChainId } from "@covanto/core";

export type Config = {
  production: boolean;
  port: number;
  databaseUrl: string | null;
  pepper: string;
  checkoutOrigin: string;
  xpubs: Partial<Record<ChainId, string>>;
  hotWallets: Partial<Record<ChainId, string>>;
  /**
   * Public keys of the signer's company-wallet branch, per chain. Company n's
   * own wallet is child n: payments are converted into it and paid out from
   * it, so no two companies' money ever meets on chain.
   */
  vaultXpubs: Partial<Record<ChainId, string>>;
  routers: Partial<Record<ChainId, string>>;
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
};

/** COVANTO_DATA_KEY="k2:<base64 32 bytes>,k1:<base64 32 bytes>": newest first; older keys only read. */
export function parseDataKeys(v: string | undefined): [string, Buffer][] {
  if (!v?.trim()) return [];
  return v.split(",").map((part) => {
    const [id, b64] = part.trim().split(":");
    const key = Buffer.from(b64 ?? "", "base64");
    if (!id || !/^[a-z0-9_-]{1,16}$/i.test(id) || key.length !== 32) throw new Error("COVANTO_DATA_KEY must be id:base64 pairs of 32-byte keys, e.g. k1:$(openssl rand -base64 32)");
    return [id, key];
  });
}

const CHAIN_ENV: ChainId[] = ["ethereum", "arbitrum", "base", "optimism", "polygon", "bsc", "avalanche", "tron", "bitcoin", "litecoin", "dogecoin"];
const DEV_MNEMONIC = "test test test test test test test test test test test junk"; // public; never fund

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === "production";
  const per = (prefix: string) => {
    const out: Partial<Record<ChainId, string>> = {};
    for (const c of CHAIN_ENV) {
      const v = env[`${prefix}_${c.toUpperCase()}`]?.trim();
      if (v) out[c] = v;
    }
    return out;
  };
  const problems: string[] = [];
  let pepper = env.COVANTO_PEPPER ?? "";
  let xpubs = per("COVANTO_XPUB");
  let hotWallets = per("COVANTO_HOT");
  let vaultXpubs = per("COVANTO_VAULT_XPUB");

  if (production) {
    if (pepper.length < 32) problems.push("COVANTO_PEPPER must be at least 32 characters");
    if (!env.DATABASE_URL && !env.COVANTO_DATA_DIR) problems.push("DATABASE_URL or COVANTO_DATA_DIR is required");
    if (parseDataKeys(env.COVANTO_DATA_KEY).length === 0) problems.push("COVANTO_DATA_KEY is required so records are encrypted at rest");
    if (Object.keys(xpubs).length === 0) problems.push("at least one COVANTO_XPUB_<CHAIN> is required");
    for (const c of Object.keys(hotWallets)) if (!vaultXpubs[c as ChainId]) problems.push(`COVANTO_VAULT_XPUB_${c.toUpperCase()} is required so each company has its own wallet on ${c}`);
    if (!env.COVANTO_SIGNER_URL || !env.COVANTO_SIGNER_KEY) problems.push("COVANTO_SIGNER_URL and COVANTO_SIGNER_KEY are required");
    if (!/^https:\/\//.test(env.COVANTO_CHECKOUT_ORIGIN ?? "")) problems.push("COVANTO_CHECKOUT_ORIGIN must be an https origin");
    if (!/^https:\/\/[a-z0-9.-]+$/.test(env.COVANTO_DASHBOARD_ORIGIN ?? "")) problems.push("COVANTO_DASHBOARD_ORIGIN must be the dashboard's https origin, e.g. https://desk-7k2.senfive.com");
    if (problems.length) throw new Error(`refusing to start:\n - ${problems.join("\n - ")}`);
  } else {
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
  for (const [c, x] of Object.entries(xpubs)) if (/^[xtyz]prv/.test(x)) throw new Error(`COVANTO_XPUB_${c.toUpperCase()} is a private key: give the server an xpub only`);
  for (const [c, x] of Object.entries(vaultXpubs)) if (/^[xtyz]prv/.test(x)) throw new Error(`COVANTO_VAULT_XPUB_${c.toUpperCase()} is a private key: give the server an xpub only`);
  return {
    production,
    port: Number(env.PORT ?? 8787),
    databaseUrl: env.DATABASE_URL || null,
    pepper,
    checkoutOrigin: env.COVANTO_CHECKOUT_ORIGIN ?? "http://localhost:5173",
    xpubs,
    hotWallets,
    vaultXpubs,
    routers: per("COVANTO_ROUTER"),
    signerUrl: env.COVANTO_SIGNER_URL || null,
    signerKey: env.COVANTO_SIGNER_KEY || null,
    blocklistFile: env.COVANTO_BLOCKLIST_FILE || null,
    trustProxy: env.COVANTO_TRUST_PROXY === "1",
    dataDir: env.COVANTO_DATA_DIR || null,
    dataKeys: parseDataKeys(env.COVANTO_DATA_KEY),
    allowOnboarding: env.COVANTO_ALLOW_ONBOARDING === "1",
    privateWatch: env.COVANTO_PRIVATE_WATCH !== "0",
    admin: (() => {
      const port = Number(env.COVANTO_ADMIN_PORT ?? 8788);
      const origin = (env.COVANTO_DASHBOARD_ORIGIN || `http://localhost:${port}`).replace(/\/+$/, "");
      return {
        port,
        host: env.COVANTO_ADMIN_HOST || "127.0.0.1",
        origin,
        rpID: new URL(origin).hostname,
        allowIps: (env.COVANTO_ADMIN_ALLOW_IPS ?? "").split(",").map((x) => x.trim()).filter(Boolean),
        smtpUrl: env.COVANTO_SMTP_URL || null,
        alertFrom: env.COVANTO_ALERT_FROM || null,
      };
    })(),
  };
}

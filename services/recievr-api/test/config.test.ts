import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HDKey } from "@scure/bip32";
import { loadConfig } from "../src/config.js";

const tlsDir = mkdtempSync(join(tmpdir(), "recievr-signer-tls-"));
const tlsFile = (name: string) => {
  const p = join(tlsDir, name);
  writeFileSync(p, "placeholder");
  return p;
};

const root = HDKey.fromMasterSeed(new Uint8Array(32).fill(7));
const prod = {
  NODE_ENV: "production",
  RECIEVR_PEPPER: "x".repeat(40),
  DATABASE_URL: "postgres://localhost/recievr",
  RECIEVR_DATA_KEY: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
  RECIEVR_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/1").publicExtendedKey,
  RECIEVR_HOT_ARBITRUM: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
  RECIEVR_SIGNER_URL: "https://signer.internal",
  RECIEVR_SIGNER_KEY: "s".repeat(40),
  RECIEVR_SIGNER_CLIENT_CERT: tlsFile("client.crt"),
  RECIEVR_SIGNER_CLIENT_KEY: tlsFile("client.key"),
  RECIEVR_SIGNER_CA: tlsFile("signer-ca.crt"),
  RECIEVR_BLOCKLIST_FILE: "/etc/recievr/sanctions.json",
  RECIEVR_CHECKOUT_ORIGIN: "https://pay.example.com",
  RECIEVR_DASHBOARD_ORIGIN: "https://desk.example.com",
};

test("production refuses to start without a wallet branch for each company on every network it pays out on", () => {
  assert.throws(() => loadConfig(prod), /RECIEVR_VAULT_XPUB_ARBITRUM is required/);
  const cfg = loadConfig({ ...prod, RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey });
  assert.ok(cfg.vaultXpubs.arbitrum?.startsWith("xpub"));
});

test("a private key given as the company wallet branch is refused", () => {
  assert.throws(() => loadConfig({ ...prod, RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").privateExtendedKey }), /private key/);
});

test("development fills in public test wallets, clearly not for real funds", () => {
  const cfg = loadConfig({});
  assert.ok(Object.keys(cfg.vaultXpubs).length > 0);
});

test("production refuses to start without a sanctions list", () => {
  const env = { ...prod } as Record<string, string | undefined>;
  delete env.RECIEVR_BLOCKLIST_FILE;
  assert.throws(() => loadConfig(env as NodeJS.ProcessEnv), /RECIEVR_BLOCKLIST_FILE is required/);
});

const sandboxEnv = (() => {
  const env: Record<string, string | undefined> = { ...prod, RECIEVR_SANDBOX: "1", RECIEVR_SANDBOX_CONFIRM: "no-real-money", RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey };
  delete env.RECIEVR_SIGNER_URL;
  delete env.RECIEVR_SIGNER_KEY;
  delete env.RECIEVR_SIGNER_CLIENT_CERT;
  delete env.RECIEVR_SIGNER_CLIENT_KEY;
  delete env.RECIEVR_SIGNER_CA;
  delete env.RECIEVR_BLOCKLIST_FILE;
  return env as NodeJS.ProcessEnv;
})();

test("the hosted sandbox keeps production's checks but is never live", () => {
  const cfg = loadConfig(sandboxEnv);
  assert.equal(cfg.production, true);
  assert.equal(cfg.sandbox, true);
  assert.equal(cfg.livemode, false);
  assert.throws(() => loadConfig({ ...sandboxEnv, DATABASE_URL: "" }), /DATABASE_URL or RECIEVR_DATA_DIR is required/);
  assert.throws(() => loadConfig({ ...sandboxEnv, RECIEVR_DATA_KEY: "" }), /encrypted at rest/);
});

test("the sandbox refuses a signer, live contracts, and starting without saying it is the sandbox", () => {
  assert.throws(() => loadConfig({ ...sandboxEnv, RECIEVR_SIGNER_URL: "https://signer.internal" }), /never talks to a signer/);
  assert.throws(() => loadConfig({ ...sandboxEnv, RECIEVR_SIGNER_KEY: "s".repeat(40) }), /never talks to a signer/);
  assert.throws(() => loadConfig({ ...sandboxEnv, RECIEVR_ROUTER_ARBITRUM: "0x5FbDB2315678afecb367f032d93F642f64180aa3" }), /no live contracts/);
  assert.throws(() => loadConfig({ ...sandboxEnv, RECIEVR_SANDBOX_CONFIRM: undefined }), /RECIEVR_SANDBOX_CONFIRM=no-real-money/);
  // Development sandbox, too.
  assert.throws(() => loadConfig({ RECIEVR_SANDBOX: "1" }), /RECIEVR_SANDBOX_CONFIRM/);
  assert.equal(loadConfig({ RECIEVR_SANDBOX: "1", RECIEVR_SANDBOX_CONFIRM: "no-real-money" }).livemode, false);
});

test("live is production without the sandbox", () => {
  const live = loadConfig({ ...prod, RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey });
  assert.equal(live.livemode, true);
  assert.equal(live.sandbox, false);
  assert.equal(loadConfig({}).livemode, false, "development is never live");
});

test("a database used by one kind of server refuses every other kind", async () => {
  const { claimEnvironment, environmentOf } = await import("../src/runtime.js");
  const cursors = new Map<string, number>();
  const store = { getCursor: async (n: string) => cursors.get(n) ?? null, setCursor: async (n: string, v: number) => void cursors.set(n, v) };
  await claimEnvironment(store, "sandbox");
  await claimEnvironment(store, "sandbox"); // the same kind starts again
  await assert.rejects(() => claimEnvironment(store, "live"), /belongs to the sandbox server, and this is the live server/);
  await assert.rejects(() => claimEnvironment(store, "development"), /belongs to the sandbox server/);
  assert.equal(environmentOf({ livemode: true, sandbox: false }), "live");
  assert.equal(environmentOf({ livemode: false, sandbox: true }), "sandbox");
  assert.equal(environmentOf({ livemode: false, sandbox: false }), "development");
});

test("a payment needs a second node provider from a different company", async () => {
  const { providerOf, witnessProblems } = await import("../src/config.js");
  assert.equal(providerOf("https://arb-mainnet.g.alchemy.com/v2/x"), "alchemy.com");
  assert.equal(providerOf("http://127.0.0.1:8545"), "127.0.0.1");
  const main = { arbitrum: ["https://arb-mainnet.g.alchemy.com/v2/x"], base: ["https://base.publicnode.com"] };
  assert.deepEqual(witnessProblems(["arbitrum"], main, { arbitrum: ["https://arbitrum.quiknode.pro/y"] }), []);
  assert.match(witnessProblems(["arbitrum"], main, {}).join(), /no second provider \(RECIEVR_WITNESS_RPC_ARBITRUM\)/);
  assert.match(witnessProblems(["arbitrum"], main, { arbitrum: ["https://eu.alchemy.com/z"] }).join(), /different company.*alchemy\.com/);
  assert.equal(witnessProblems(["arbitrum", "base"], main, { arbitrum: ["https://arbitrum.quiknode.pro/y"] }).length, 1, "every watched chain");
});

test("a live server has launch limits on by default; they can be changed or turned off", () => {
  const live = { ...prod, RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey };
  assert.deepEqual(loadConfig(live).limits, { maxCheckoutCents: 500_000, dailyCheckoutCents: 2_500_000 });
  assert.deepEqual(loadConfig({ ...live, RECIEVR_LIMIT_CHECKOUT_CENTS: "1000000", RECIEVR_LIMIT_DAILY_CENTS: "0" }).limits, { maxCheckoutCents: 1_000_000 });
  assert.throws(() => loadConfig({ ...live, RECIEVR_LIMIT_DAILY_CENTS: "25k" }), /whole number of cents/);
  assert.deepEqual(loadConfig({}).limits, {}, "off in development unless set");
});

test("the treasury: required with live contracts, a valid address, never the hot wallet", () => {
  const live = { ...prod, RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey, RECIEVR_ROUTER_ARBITRUM: "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f" };
  assert.throws(() => loadConfig(live), /RECIEVR_TREASURY_ARBITRUM is required/);
  assert.equal(loadConfig({ ...live, RECIEVR_TREASURY_ARBITRUM: "0x976EA74026E726554dB657fA54763abd0C3a0aa9" }).treasuries.arbitrum, "0x976EA74026E726554dB657fA54763abd0C3a0aa9");
  assert.throws(() => loadConfig({ ...live, RECIEVR_TREASURY_ARBITRUM: "0x976ea74026E726554dB657fA54763abd0C3a0aa9" }), /isn't a valid arbitrum address/);
  assert.throws(() => loadConfig({ ...live, RECIEVR_TREASURY_ARBITRUM: prod.RECIEVR_HOT_ARBITRUM }), /can't be the hot wallet/);
  assert.equal(loadConfig({}).revenueMinimumDollars, 100);
});

test("real money needs a client certificate for the signer, and the files must be there", () => {
  const live = { ...prod, RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey };
  assert.deepEqual(loadConfig(live).signerTls, { cert: prod.RECIEVR_SIGNER_CLIENT_CERT, key: prod.RECIEVR_SIGNER_CLIENT_KEY, ca: prod.RECIEVR_SIGNER_CA });
  const env = { ...live } as Record<string, string | undefined>;
  delete env.RECIEVR_SIGNER_CA;
  assert.throws(() => loadConfig(env as NodeJS.ProcessEnv), /RECIEVR_SIGNER_CA required: the signer only answers callers with a client certificate/);
  assert.throws(() => loadConfig({ ...live, RECIEVR_SIGNER_CLIENT_KEY: join(tlsDir, "missing.key") }), /RECIEVR_SIGNER_CLIENT_KEY: no file/);
  assert.throws(() => loadConfig({ ...sandboxEnv, RECIEVR_SIGNER_CLIENT_CERT: prod.RECIEVR_SIGNER_CLIENT_CERT }), /never talks to a signer/);
});

test("Bitcoin in production needs two data services on different hosts and Recievr's own fee address", () => {
  const base = { ...prod, RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey, RECIEVR_XPUB_BITCOIN: root.derive("m/84'/0'/0'/0").publicExtendedKey };
  assert.throws(() => loadConfig(base), /RECIEVR_BITCOIN_ESPLORA needs two/);
  assert.throws(() => loadConfig({ ...base, RECIEVR_BITCOIN_ESPLORA: "https://one.example/api" }), /needs two/);
  assert.throws(() => loadConfig({ ...base, RECIEVR_BITCOIN_ESPLORA: "https://one.example/api,https://one.example/other" }), /different hosts/);
  assert.throws(() => loadConfig({ ...base, RECIEVR_BITCOIN_ESPLORA: "https://one.example/api,https://two.example/api" }), /RECIEVR_HOT_BITCOIN is required/);
  // Paid out in the same coin: no company wallet branch is needed for Bitcoin.
  const cfg = loadConfig({ ...base, RECIEVR_BITCOIN_ESPLORA: "https://one.example/api, https://two.example/api", RECIEVR_HOT_BITCOIN: "bc1qm34lsc65zpw79lxes69zkqmk6ee3ewf0j77s3h" });
  assert.deepEqual(cfg.bitcoinEsplora, ["https://one.example/api", "https://two.example/api"]);
});

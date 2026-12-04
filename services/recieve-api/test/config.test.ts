import assert from "node:assert/strict";
import { test } from "node:test";
import { HDKey } from "@scure/bip32";
import { loadConfig } from "../src/config.js";

const root = HDKey.fromMasterSeed(new Uint8Array(32).fill(7));
const prod = {
  NODE_ENV: "production",
  RECIEVE_PEPPER: "x".repeat(40),
  DATABASE_URL: "postgres://localhost/recieve",
  RECIEVE_DATA_KEY: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
  RECIEVE_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/1").publicExtendedKey,
  RECIEVE_HOT_ARBITRUM: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
  RECIEVE_SIGNER_URL: "https://signer.internal",
  RECIEVE_SIGNER_KEY: "s".repeat(40),
  RECIEVE_BLOCKLIST_FILE: "/etc/recieve/sanctions.json",
  RECIEVE_CHECKOUT_ORIGIN: "https://pay.example.com",
  RECIEVE_DASHBOARD_ORIGIN: "https://desk.example.com",
};

test("production refuses to start without a wallet branch for each company on every network it pays out on", () => {
  assert.throws(() => loadConfig(prod), /RECIEVE_VAULT_XPUB_ARBITRUM is required/);
  const cfg = loadConfig({ ...prod, RECIEVE_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey });
  assert.ok(cfg.vaultXpubs.arbitrum?.startsWith("xpub"));
});

test("a private key given as the company wallet branch is refused", () => {
  assert.throws(() => loadConfig({ ...prod, RECIEVE_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").privateExtendedKey }), /private key/);
});

test("development fills in public test wallets, clearly not for real funds", () => {
  const cfg = loadConfig({});
  assert.ok(Object.keys(cfg.vaultXpubs).length > 0);
});

test("production refuses to start without a sanctions list", () => {
  const env = { ...prod } as Record<string, string | undefined>;
  delete env.RECIEVE_BLOCKLIST_FILE;
  assert.throws(() => loadConfig(env as NodeJS.ProcessEnv), /RECIEVE_BLOCKLIST_FILE is required/);
});

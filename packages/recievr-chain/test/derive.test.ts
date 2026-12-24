import assert from "node:assert/strict";
import { test } from "node:test";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { isValidAddress } from "@recievr/core";
import { XpubAddresses } from "../src/index.js";

// The well-known public test mnemonic (Hardhat, Foundry). Never fund these.
const seed = mnemonicToSeedSync("test test test test test test test test test test test junk");
const root = HDKey.fromMasterSeed(seed);
const xpub = (path: string) => root.derive(path).publicExtendedKey;

test("EVM addresses derived from an xpub match the standard test accounts", () => {
  const a = new XpubAddresses({ arbitrum: xpub("m/44'/60'/0'/0") }, async () => 0);
  assert.equal(a.derive("arbitrum", 0), "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
  assert.equal(a.derive("arbitrum", 1), "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
  assert.equal(a.derive("arbitrum", 2), "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC");
});

test("Tron, Bitcoin, Litecoin and Dogecoin addresses are valid for their networks", () => {
  const a = new XpubAddresses(
    { tron: xpub("m/44'/195'/0'/0"), bitcoin: xpub("m/84'/0'/0'/0"), litecoin: xpub("m/84'/2'/0'/0"), dogecoin: xpub("m/44'/3'/0'/0") },
    async () => 0,
  );
  for (const chain of ["tron", "bitcoin", "litecoin", "dogecoin"] as const) {
    const addr = a.derive(chain, 7);
    assert.ok(isValidAddress(chain, addr), `${chain}: ${addr}`);
  }
  assert.match(a.derive("bitcoin", 0), /^bc1q/);
  assert.match(a.derive("tron", 0), /^T/);
});

test("Bitcoin native segwit derivation matches the BIP-84 test vector", () => {
  // BIP-84 vector: mnemonic "abandon ... about", m/84'/0'/0'/0/0 -> bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu
  const s = mnemonicToSeedSync("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
  const a = new XpubAddresses({ bitcoin: HDKey.fromMasterSeed(s).derive("m/84'/0'/0'/0").publicExtendedKey }, async () => 0);
  assert.equal(a.derive("bitcoin", 0), "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu");
});

test("a private extended key is refused: the server must only ever hold xpubs", () => {
  assert.throws(() => new XpubAddresses({ arbitrum: root.derive("m/44'/60'/0'/0").privateExtendedKey }, async () => 0), /private/);
});

test("allocation never reuses an index", async () => {
  let n = 0;
  const a = new XpubAddresses({ base: xpub("m/44'/60'/0'/0") }, async () => n++);
  const x = await a.allocate("base");
  const y = await a.allocate("base");
  assert.notEqual(x.address, y.address);
  assert.deepEqual([x.derivationIndex, y.derivationIndex], [0, 1]);
});

test("chains sharing an xpub share one counter, so no address is handed to two customers", async () => {
  const counters = new Map<string, number>();
  const next = async (k: string) => {
    const v = counters.get(k) ?? 0;
    counters.set(k, v + 1);
    return v;
  };
  const evm = xpub("m/44'/60'/0'/1");
  const a = new XpubAddresses({ arbitrum: evm, base: evm, ethereum: evm, tron: xpub("m/44'/195'/0'/1") }, next);
  const seen = new Set<string>();
  for (const chain of ["arbitrum", "base", "ethereum", "arbitrum", "base"] as const) {
    const { address } = await a.allocate(chain);
    assert.ok(!seen.has(address.toLowerCase()), `${address} handed out twice`);
    seen.add(address.toLowerCase());
  }
  await a.allocate("tron");
  assert.equal(counters.size, 2, "one counter for the shared EVM xpub, one for Tron's");
});

test("the signer accepts a company wallet only at its own index on its own branch", async () => {
  const { isVaultAddress } = await import("../src/index.js");
  const branch = xpub("m/44'/60'/0'/2");
  const a = new XpubAddresses({ arbitrum: branch }, async () => 0);
  const one = a.derive("arbitrum", 1);
  assert.equal(isVaultAddress("arbitrum", branch, 1, one), true);
  assert.equal(isVaultAddress("arbitrum", branch, 2, one), false, "another company's index");
  assert.equal(isVaultAddress("arbitrum", xpub("m/44'/60'/0'/0"), 1, one), false, "another branch");
  assert.equal(isVaultAddress("arbitrum", branch, -1, one), false);
});

/* ---------- a merchant's own xpub must be their payout wallet ---------- */

test("a merchant's xpub is accepted only when it makes the payout address they gave", async () => {
  const { settlementXpubFor, XpubAddresses: X } = await import("../src/index.js");
  const { HDKey: K } = await import("@scure/bip32");
  // BIP32 test vector 1: an account-level key (what most wallets export) and its receiving branch.
  const account = "xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8";
  const receiving = K.fromExtendedKey(account).deriveChild(0).publicExtendedKey;
  const walletAddress = (key: string, i: number) => new X({ base: key }, async () => 0).derive("base", i);

  // The receiving branch, with its first address or its fifth: stored as given.
  assert.equal(settlementXpubFor("base", receiving, walletAddress(receiving, 0)), receiving);
  assert.equal(settlementXpubFor("base", receiving, walletAddress(receiving, 4).toLowerCase()), receiving, "case doesn't matter on EVM");
  // The account key: the receiving branch is found and that is what gets stored, so payouts land where the wallet looks.
  assert.equal(settlementXpubFor("base", account, walletAddress(receiving, 0)), receiving);
  // A key that isn't this wallet's: refused, so no payment goes to addresses the merchant never sees.
  assert.equal(settlementXpubFor("base", account, "0x90F79bf6EB2c4f870365E785982E1f101E93b906"), null);
  // An address deeper than the wallet shows: refused too.
  assert.equal(settlementXpubFor("base", receiving, walletAddress(receiving, 25)), null);
  // A private key is never taken.
  const priv = K.fromMasterSeed(new Uint8Array(32).fill(1)).privateExtendedKey;
  assert.throws(() => settlementXpubFor("base", priv, walletAddress(receiving, 0)), /private key/);
  assert.throws(() => settlementXpubFor("base", "xpub-not-a-key", walletAddress(receiving, 0)));
});

test("Bitcoin deposit addresses from the xpub match the ones the signer derives and can spend from", () => {
  // From the signer's own test (services/signer/internal/utxo, branch m/84'/0'/0'/0 of its fixed seed).
  const xpub = "xpub6EQ7XX1C8JCieD2tBQTX6FuAsxTHzrCAnTr7XzY5F2f185g7ZsLs4LDcxRxTcjgVP4csKgbowj7Xkk5GJzbXx5ocZrJRbdxQnB9ycDTVHbp";
  const x = new XpubAddresses({ bitcoin: xpub }, async () => 0);
  assert.equal(x.derive("bitcoin", 0), "bc1qvx4y0qycukdpmg0ftrz9zjt377ra8nfpgdqk9c");
  assert.equal(x.derive("bitcoin", 7), "bc1qp05t84qa4xq7v7quyl8f0amxpljlhdj3zaq5pw");
});

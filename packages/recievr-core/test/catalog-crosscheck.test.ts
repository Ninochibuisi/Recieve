import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { CHAINS, NATIVE, VERIFIED_TOKENS } from "../src/index.js";

// Second, independent source for contract addresses: a pinned public token list.
const require = createRequire(import.meta.url);
const list = require("@uniswap/default-token-list") as { tokens: { chainId: number; address: string; decimals: number; symbol: string }[] };

/** Entries the list does not carry. Checked by checksum only; confirm with the issuer before launch. */
const NOT_IN_LIST = new Set(["tron:USDT"]);
const SOLANA_ID = 501000101;

test("every catalog token matches an independent token list, address and decimals", () => {
  for (const tok of VERIFIED_TOKENS) {
    if (tok.address === NATIVE || NOT_IN_LIST.has(`${tok.chain}:${tok.symbol}`)) continue;
    const id = tok.chain === "solana" ? SOLANA_ID : CHAINS[tok.chain].evmChainId;
    const hit = list.tokens.find((x) => x.chainId === id && x.address === tok.address);
    assert.ok(hit, `${tok.symbol} on ${tok.chain} (${tok.address}) not found in the token list`);
    assert.equal(hit.decimals, tok.decimals, `${tok.symbol} on ${tok.chain} decimals`);
  }
});

test("tokens are unique per network by address and by symbol", () => {
  const byAddr = new Set<string>();
  const bySym = new Set<string>();
  for (const t of VERIFIED_TOKENS) {
    const a = `${t.chain}:${t.address.toLowerCase()}`;
    const s = `${t.chain}:${t.symbol}`;
    assert.ok(!byAddr.has(a), `duplicate address ${a}`);
    assert.ok(!bySym.has(s), `duplicate symbol ${s}: customers could not tell them apart`);
    byAddr.add(a);
    bySym.add(s);
  }
});

test("test-network coins: checksummed, one per test network, and never accepted live", async () => {
  const { TESTNETS, TESTNET_TOKENS, SETTLEMENT_ASSETS, isEvmAddress, isTestnetToken, findVerified, testnetFor } = await import("../src/index.js");
  const ids = new Set(TESTNETS.map((t) => t.id));
  assert.equal(ids.size, TESTNETS.length);
  const mainIds = new Set(Object.values(CHAINS).map((c) => c.evmChainId));
  for (const n of TESTNETS) {
    assert.ok(!mainIds.has(n.evmChainId), `${n.name} shares a chain id with a main network`);
    assert.equal(CHAINS[n.mirrors].family, "evm");
    assert.equal(testnetFor(n.mirrors), n);
  }
  for (const t of TESTNET_TOKENS) {
    assert.ok(ids.has(t.testnet), t.testnet);
    assert.ok(isEvmAddress(t.address, true), `${t.testnet} USDC address fails its checksum`);
    assert.ok(isTestnetToken(t.address) && isTestnetToken(t.address.toLowerCase()));
    for (const c of Object.keys(CHAINS)) assert.equal(findVerified(c as never, t.address), undefined, `${t.address} is verified on ${c}`);
    assert.ok(!SETTLEMENT_ASSETS.some((s) => s.address.toLowerCase() === t.address.toLowerCase()));
  }
  assert.equal(new Set(TESTNET_TOKENS.map((t) => t.testnet)).size, TESTNET_TOKENS.length);
});

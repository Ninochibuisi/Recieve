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

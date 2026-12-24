import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE } from "@recievr/core";
import { checkoutOptions } from "../src/server.js";

test("the checkout offers a network's own coin only where it's watched, and never where only tokens are", () => {
  const tokensOnly = checkoutOptions({ depositChains: ["arbitrum"], walletChains: [] });
  assert.ok(tokensOnly.some((o) => o.chain === "arbitrum" && o.symbol === "USDC"), "tokens are offered");
  assert.ok(!tokensOnly.some((o) => o.address === NATIVE), "no native coin while nothing reads its balance");
  const withCoin = checkoutOptions({ depositChains: ["arbitrum", "base"], nativeDepositChains: ["arbitrum"], walletChains: [] });
  const eth = withCoin.find((o) => o.chain === "arbitrum" && o.address === NATIVE);
  assert.ok(eth, "ETH on Arbitrum is offered");
  assert.deepEqual(eth.modes, ["deposit"]);
  assert.ok(!withCoin.some((o) => o.chain === "base" && o.address === NATIVE), "Base's coin isn't watched, so it isn't offered");
  // Nothing on a network that isn't watched at all, even if the native list names it.
  assert.ok(!checkoutOptions({ depositChains: [], nativeDepositChains: ["arbitrum"], walletChains: [] }).length);
});

test("networks Recievr can't receive on yet are never offered, whatever a server is told", () => {
  // Even a server wrongly configured to name them gets nothing on Tron, Solana, Litecoin or Dogecoin.
  const all = ["ethereum", "arbitrum", "base", "optimism", "polygon", "bsc", "avalanche", "tron", "solana", "bitcoin", "litecoin", "dogecoin"] as const;
  const opts = checkoutOptions({ depositChains: [...all], nativeDepositChains: [...all], walletChains: [] });
  for (const c of ["tron", "solana", "litecoin", "dogecoin"]) assert.ok(!opts.some((o) => o.chain === c), `${c} offered`);
  // Bitcoin only in the coin itself, never a token, and only when the server watches it.
  const btc = opts.filter((o) => o.chain === "bitcoin");
  assert.ok(btc.length > 0 && btc.every((o) => o.address === NATIVE && o.symbol === "BTC"));
  assert.ok(!checkoutOptions({ depositChains: ["arbitrum"], nativeDepositChains: ["arbitrum"], walletChains: [] }).some((o) => o.chain === "bitcoin"), "Bitcoin not offered on a server that doesn't watch it");
});

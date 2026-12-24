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

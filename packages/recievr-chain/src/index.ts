export * from "./rpc.js";
export * from "./abi.js";
export * from "./feeds.js";
export * from "./chainlink.js";
export * from "./uniswap.js";
export * from "./prices.js";
export * from "./routes.js";
export * from "./screening.js";
export * from "./derive.js";
export * from "./watcher.js";
export * from "./native-watcher.js";
export * from "./holdings.js";
export * from "./witness.js";

import type { ChainId } from "@recievr/core";
import { JsonRpc } from "./rpc.js";

/** Public nodes, two per chain where available, so one outage doesn't stop pricing. */
export const DEFAULT_ENDPOINTS: Partial<Record<ChainId, string[]>> = {
  ethereum: ["https://ethereum-rpc.publicnode.com"],
  arbitrum: ["https://arbitrum-one-rpc.publicnode.com", "https://arb1.arbitrum.io/rpc"],
  base: ["https://base-rpc.publicnode.com", "https://mainnet.base.org"],
};

export function defaultRpcs(endpoints = DEFAULT_ENDPOINTS): Partial<Record<ChainId, JsonRpc>> {
  return Object.fromEntries(Object.entries(endpoints).map(([c, e]) => [c, new JsonRpc(e as string[], { maxBytes: 8_000_000 })])) as Partial<Record<ChainId, JsonRpc>>;
}
export * from "./swap.js";
export * from "./tunnel.js";
export * from "./treasury.js";
export * from "./utxo-watcher.js";
export * from "./solana.js";
export * from "./local.js";
export * from "./hold.js";

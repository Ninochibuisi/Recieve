/**
 * Networks and tokens Recievr knows about.
 *
 * Tokens are identified by network plus contract address (or "native"),
 * never by symbol or name: anyone can deploy a contract called "USDT".
 * Confirmation depths are starting values; a payment counts only once its
 * block is that deep and still canonical.
 */
import { LISTED_TOKENS } from "./tokens.generated.js";

export type ChainId =
  | "ethereum"
  | "arbitrum"
  | "base"
  | "optimism"
  | "polygon"
  | "bsc"
  | "avalanche"
  | "unichain"
  | "tron"
  | "solana"
  | "bitcoin"
  | "litecoin"
  | "dogecoin";

export type ChainFamily = "evm" | "tron" | "solana" | "utxo";

export type Chain = {
  id: ChainId;
  family: ChainFamily;
  name: string;
  /** EIP-155 id for EVM chains. */
  evmChainId?: number;
  nativeSymbol: string;
  nativeName: string;
  nativeDecimals: number;
  /** Depth for ordinary payments. */
  confirmations: number;
  /** Deeper requirements for larger payments, ascending by threshold. */
  largeConfirmations?: readonly { aboveCents: number; confirmations: number }[];
  /** Approximate seconds per block. For time estimates on screen only. */
  blockSeconds: number;
  /** Addresses carry a checksum, so a typo is caught. Solana's don't. */
  checksummedAddresses: boolean;
  /** The Recievr router can run here, so customers can pay from a connected wallet. */
  walletMode: boolean;
  /** URI scheme for payment QR codes. */
  uriScheme?: "ethereum" | "solana" | "bitcoin" | "litecoin" | "dogecoin";
};

const evm = (id: ChainId, name: string, evmChainId: number, nativeSymbol: string, nativeName: string, confirmations: number, blockSeconds: number): Chain => ({
  id,
  family: "evm",
  name,
  evmChainId,
  nativeSymbol,
  nativeName,
  nativeDecimals: 18,
  confirmations,
  blockSeconds,
  checksummedAddresses: true,
  walletMode: true,
  uriScheme: "ethereum",
});

export const CHAINS: Readonly<Record<ChainId, Chain>> = Object.freeze({
  ethereum: evm("ethereum", "Ethereum", 1, "ETH", "Ether", 64, 12),
  arbitrum: evm("arbitrum", "Arbitrum", 42161, "ETH", "Ether", 240, 0.25),
  base: evm("base", "Base", 8453, "ETH", "Ether", 64, 2),
  optimism: evm("optimism", "Optimism", 10, "ETH", "Ether", 64, 2),
  polygon: evm("polygon", "Polygon", 137, "POL", "Polygon", 128, 2),
  bsc: evm("bsc", "BNB Chain", 56, "BNB", "BNB", 15, 1),
  avalanche: evm("avalanche", "Avalanche", 43114, "AVAX", "Avalanche", 12, 2),
  unichain: evm("unichain", "Unichain", 130, "ETH", "Ether", 64, 1),
  tron: { id: "tron", family: "tron", name: "Tron", nativeSymbol: "TRX", nativeName: "Tron", nativeDecimals: 6, confirmations: 20, blockSeconds: 3, checksummedAddresses: true, walletMode: false },
  solana: { id: "solana", family: "solana", name: "Solana", nativeSymbol: "SOL", nativeName: "Solana", nativeDecimals: 9, confirmations: 32, blockSeconds: 0.4, checksummedAddresses: false, walletMode: false, uriScheme: "solana" },
  bitcoin: {
    id: "bitcoin",
    family: "utxo",
    name: "Bitcoin",
    nativeSymbol: "BTC",
    nativeName: "Bitcoin",
    nativeDecimals: 8,
    confirmations: 2,
    largeConfirmations: [
      { aboveCents: 100_000, confirmations: 3 },
      { aboveCents: 5_000_000, confirmations: 6 },
    ],
    blockSeconds: 600,
    checksummedAddresses: true,
    walletMode: false,
    uriScheme: "bitcoin",
  },
  litecoin: {
    id: "litecoin",
    family: "utxo",
    name: "Litecoin",
    nativeSymbol: "LTC",
    nativeName: "Litecoin",
    nativeDecimals: 8,
    confirmations: 6,
    largeConfirmations: [{ aboveCents: 100_000, confirmations: 12 }],
    blockSeconds: 150,
    checksummedAddresses: true,
    walletMode: false,
    uriScheme: "litecoin",
  },
  dogecoin: {
    id: "dogecoin",
    family: "utxo",
    name: "Dogecoin",
    nativeSymbol: "DOGE",
    nativeName: "Dogecoin",
    nativeDecimals: 8,
    confirmations: 20,
    largeConfirmations: [{ aboveCents: 100_000, confirmations: 40 }],
    blockSeconds: 60,
    checksummedAddresses: true,
    walletMode: false,
    uriScheme: "dogecoin",
  },
});

export const CHAIN_IDS = Object.keys(CHAINS) as ChainId[];

/** Where anyone can look a transaction up, by chain: the transaction hash goes on the end. For people checking a payment. */
export const TX_EXPLORERS: Readonly<Record<ChainId, string>> = Object.freeze({
  ethereum: "https://etherscan.io/tx/",
  arbitrum: "https://arbiscan.io/tx/",
  base: "https://basescan.org/tx/",
  optimism: "https://optimistic.etherscan.io/tx/",
  polygon: "https://polygonscan.com/tx/",
  bsc: "https://bscscan.com/tx/",
  avalanche: "https://snowtrace.io/tx/",
  unichain: "https://uniscan.xyz/tx/",
  tron: "https://tronscan.org/#/transaction/",
  solana: "https://solscan.io/tx/",
  bitcoin: "https://mempool.space/tx/",
  litecoin: "https://litecoinspace.org/tx/",
  dogecoin: "https://blockchair.com/dogecoin/transaction/",
});

/**
 * Networks customers may pay on. Each has years of operation without long
 * outages, withdrawals from the large exchanges, and deep dollar stablecoin
 * liquidity. Unichain (too new) and Dogecoin (little payment use, long
 * confirmation times) stay in the catalog but are not offered.
 * Change the list here and nowhere else.
 */
/**
 * Networks paid out in their own coin, to an address the business gives for that network: no safe swap exists
 * off them. A checkout offers one only where the server watches it and the business has an address there.
 */
export const SAME_COIN_CHAINS: readonly ChainId[] = Object.freeze(["bitcoin"] as ChainId[]);
/** The smallest payment on a same-coin network, so the network fee can never eat it. */
export const SAME_COIN_MIN_CENTS = 2_000;
/** The most of a payment the network fee for paying it out may take, in basis points. Above it, the payout waits. */
export const SAME_COIN_MAX_NETWORK_FEE_BPS = 1_000;
/**
 * The smallest transfer of a network's own coin that counts as a payment, in its smallest unit. Anything less costs
 * more in network fees to spend than it is worth, so counting it would only let a stranger slow a payout down.
 */
export const MIN_COUNTED_COIN: Readonly<Partial<Record<ChainId, bigint>>> = Object.freeze({ bitcoin: 1_000n });
/** Transfers recorded per checkout. One checkout never legitimately gets more; beyond it a person looks. */
export const MAX_TRANSFERS_PER_CHECKOUT = 50;

export const CHECKOUT_CHAINS: readonly ChainId[] = Object.freeze(["ethereum", "arbitrum", "base", "optimism", "polygon", "bsc", "avalanche", "tron", "solana", "bitcoin", "litecoin"] as ChainId[]);

/**
 * The EVM checkout networks this software can watch for deposits: tokens from their Transfer logs, and each
 * network's own coin by balance where a server turns that on. Bitcoin is received separately, as a same-coin
 * network (SAME_COIN_CHAINS), when a server has its data services. Tron and Litecoin have no deposit
 * watcher yet, so they are never given an address or offered at checkout. Solana is paid out directly (see the
 * engine's paysDirect), where a server turns it on. A server still only receives on the
 * networks it has nodes and keys for; this is the most it may claim.
 */
export const RECEIVING_CHAINS: readonly ChainId[] = Object.freeze(CHECKOUT_CHAINS.filter((c) => CHAINS[c].family === "evm"));

export function isCheckoutChain(id: string): id is ChainId {
  return (CHECKOUT_CHAINS as readonly string[]).includes(id);
}

/** What sending on this network usually costs the customer, from a wallet or an exchange. Display only. */
export const FEE_LEVEL: Readonly<Record<ChainId, "low" | "medium" | "high">> = Object.freeze({
  ethereum: "high",
  arbitrum: "low",
  base: "low",
  optimism: "low",
  polygon: "low",
  bsc: "low",
  avalanche: "low",
  unichain: "low",
  tron: "medium",
  solana: "low",
  bitcoin: "medium",
  litecoin: "low",
  dogecoin: "low",
});

export function chain(id: string): Chain {
  const c = (CHAINS as Record<string, Chain | undefined>)[id];
  if (!c) throw new RangeError(`unknown chain ${id}`);
  return c;
}

/** Depth a payment of this size needs on this chain. Larger payments wait longer. */
export function confirmationsFor(chainId: ChainId, amountCents: number): number {
  const c = chain(chainId);
  let need = c.confirmations;
  for (const tier of c.largeConfirmations ?? []) if (amountCents > tier.aboveCents) need = tier.confirmations;
  return need;
}

/** Rough seconds until `remaining` more blocks arrive. Display only. */
export function etaSeconds(chainId: ChainId, remaining: number): number {
  return Math.max(0, Math.ceil(remaining * chain(chainId).blockSeconds));
}

/** "native" stands for the chain's own coin (ETH, BTC, SOL...). */
export const NATIVE = "native" as const;

export type TokenClass =
  | "usd-stable" // a dollar stablecoin, valued 1:1 while it holds parity
  | "native" // the chain's own coin
  | "major"; // a liquid token with a reliable market price

export type Token = {
  chain: ChainId;
  /** Contract or mint address, or "native". EVM addresses are EIP-55 checksummed. */
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  class: TokenClass;
};

const natives: Token[] = CHAIN_IDS.map((id) => {
  const c = CHAINS[id];
  return { chain: id, address: NATIVE, symbol: c.nativeSymbol, name: c.nativeName, decimals: c.nativeDecimals, class: "native" };
});

/**
 * Not in the pinned token list. Each was checked by checksum only; confirm
 * with the issuer before launch (see the cross-check test).
 */
const UNLISTED: Token[] = [{ chain: "tron", address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", symbol: "USDT", name: "Tether USD", decimals: 6, class: "usd-stable" }];

/**
 * Tokens reviewed and accepted everywhere, including deposit-address
 * payments. Other tokens can still be paid from a connected wallet if they
 * pass the token policy (see policy.ts), but never into a deposit address.
 */
export const VERIFIED_TOKENS: readonly Token[] = Object.freeze([...natives, ...UNLISTED, ...LISTED_TOKENS.map((r) => ({ ...r }))]);

/** Assets a merchant can be paid out in. Dollar stablecoins on networks with sound settlement. */
const SETTLEMENT_KEYS = new Set([
  "ethereum:USDC",
  "ethereum:USDT",
  "arbitrum:USDC",
  "arbitrum:USDT",
  "base:USDC",
  "optimism:USDC",
  "polygon:USDC",
  "polygon:USDT",
  "bsc:USDT",
  "bsc:USDC",
  "avalanche:USDC",
  "avalanche:USDT",
  "solana:USDC",
  "solana:USDT",
  "tron:USDT",
]);

export const SETTLEMENT_ASSETS: readonly Token[] = Object.freeze(VERIFIED_TOKENS.filter((x) => x.class === "usd-stable" && SETTLEMENT_KEYS.has(`${x.chain}:${x.symbol}`)));

const caseInsensitive = (chainId: ChainId): boolean => chain(chainId).family === "evm";
const sameAddr = (chainId: ChainId, a: string, b: string): boolean => (caseInsensitive(chainId) ? a.toLowerCase() === b.toLowerCase() : a === b);

export function findVerified(chainId: ChainId, address: string): Token | undefined {
  return VERIFIED_TOKENS.find((x) => x.chain === chainId && sameAddr(chainId, x.address, address));
}

export function settlementAsset(chainId: ChainId, symbol: string): Token {
  const s = SETTLEMENT_ASSETS.find((x) => x.chain === chainId && x.symbol === symbol);
  if (!s) throw new RangeError(`${symbol} on ${chainId} is not a settlement asset`);
  return s;
}

export function isSameToken(a: Pick<Token, "chain" | "address">, b: Pick<Token, "chain" | "address">): boolean {
  return a.chain === b.chain && sameAddr(a.chain, a.address, b.address);
}

/** Count of distinct assets (by symbol) and networks, for marketing copy. */
export function coverage(): { networks: number; tokens: number; assets: number } {
  return { networks: CHAIN_IDS.length, tokens: VERIFIED_TOKENS.length, assets: new Set(VERIFIED_TOKENS.map((t) => t.symbol)).size };
}

/**
 * Test networks, for the sandbox only. Their coins are worth nothing, and
 * nothing here is in VERIFIED_TOKENS or SETTLEMENT_ASSETS, so a live server
 * can't accept or pay out any of them. Each test network stands in for the
 * main network it mirrors.
 */
export type Testnet = { id: string; mirrors: ChainId; name: string; evmChainId: number; confirmations: number };

export const TESTNETS: readonly Testnet[] = Object.freeze([
  { id: "sepolia", mirrors: "ethereum", name: "Ethereum Sepolia", evmChainId: 11155111, confirmations: 3 },
  { id: "arbitrum-sepolia", mirrors: "arbitrum", name: "Arbitrum Sepolia", evmChainId: 421614, confirmations: 3 },
  { id: "base-sepolia", mirrors: "base", name: "Base Sepolia", evmChainId: 84532, confirmations: 3 },
  { id: "optimism-sepolia", mirrors: "optimism", name: "OP Sepolia", evmChainId: 11155420, confirmations: 3 },
  { id: "avalanche-fuji", mirrors: "avalanche", name: "Avalanche Fuji", evmChainId: 43113, confirmations: 3 },
] as Testnet[]);

export type TestnetToken = Omit<Token, "chain"> & { testnet: string; testnetOnly: true };

/**
 * The issuer's own test dollars. Addresses agree across two independent
 * copies of the issuer's published list; confirm against the issuer's page
 * before a public sandbox opens (docs/recievr-build-plan.md, M2).
 */
export const TESTNET_TOKENS: readonly TestnetToken[] = Object.freeze(
  (
    [
      ["sepolia", "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"],
      ["arbitrum-sepolia", "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d"],
      ["base-sepolia", "0x036CbD53842c5426634e7929541eC2318f3dCF7e"],
      ["optimism-sepolia", "0x5fd84259d66Cd46123540766Be93DFE6D43130D7"],
      ["avalanche-fuji", "0x5425890298aed601595a70AB815c96711a31Bc65"],
    ] as const
  ).map(([testnet, address]) => ({ testnet, address, symbol: "USDC", name: "USD Coin (test)", decimals: 6, class: "usd-stable" as const, testnetOnly: true as const })),
);

/** The test network a sandbox uses in place of a main network, if any. */
export function testnetFor(mainnet: ChainId): Testnet | undefined {
  return TESTNETS.find((t) => t.mirrors === mainnet);
}

/** True for any contract address on any test network. A live server refuses these outright. */
export function isTestnetToken(address: string): boolean {
  return TESTNET_TOKENS.some((t) => t.address.toLowerCase() === address.toLowerCase());
}

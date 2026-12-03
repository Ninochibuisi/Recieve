/**
 * Candidate Chainlink price feeds. A candidate is used only after the chain
 * confirms it (verifyFeeds): the contract must report exactly the expected
 * description and decimals, and a fresh, positive answer. Anything else is
 * dropped, so a wrong or retired address can never price a payment.
 */
import type { ChainId } from "@recieve/core";

export type FeedCandidate = {
  asset: string;
  chain: ChainId;
  address: string;
  description: string;
  /** Longest gap between updates the feed promises, in seconds. Older answers are not used. */
  heartbeat: number;
};

export const FEED_CANDIDATES: readonly FeedCandidate[] = [
  // Ethereum
  { asset: "ETH", chain: "ethereum", address: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", description: "ETH / USD", heartbeat: 3600 },
  { asset: "BTC", chain: "ethereum", address: "0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c", description: "BTC / USD", heartbeat: 3600 },
  { asset: "USDC", chain: "ethereum", address: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6", description: "USDC / USD", heartbeat: 86400 },
  { asset: "USDT", chain: "ethereum", address: "0x3E7d1eAB13ad0104d2750B8863b489D65364e32D", description: "USDT / USD", heartbeat: 86400 },
  { asset: "DAI", chain: "ethereum", address: "0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9", description: "DAI / USD", heartbeat: 3600 },
  { asset: "LINK", chain: "ethereum", address: "0x2c1d072e956AFFC0D435Cb7AC38EF18d24d9127c", description: "LINK / USD", heartbeat: 3600 },
  { asset: "SOL", chain: "ethereum", address: "0x4ffC43a60e009B551865A93d232E33Fce9f01507", description: "SOL / USD", heartbeat: 86400 },
  { asset: "BNB", chain: "ethereum", address: "0x14e613AC84a31f709eadbdF89C6CC390fDc9540A", description: "BNB / USD", heartbeat: 86400 },
  { asset: "AVAX", chain: "ethereum", address: "0xFF3EEb22B5E3dE6e705b44749C2559d704923FD7", description: "AVAX / USD", heartbeat: 86400 },
  { asset: "UNI", chain: "ethereum", address: "0x553303d460EE0afB37EdFf9bE42922D8FF63220e", description: "UNI / USD", heartbeat: 3600 },
  { asset: "AAVE", chain: "ethereum", address: "0x547a514d5e3769680Ce22B2361c10Ea13619e8a9", description: "AAVE / USD", heartbeat: 3600 },
  { asset: "POL", chain: "ethereum", address: "0x7bAC85A8a13A4BcD8abb3eB7d6b4d632c5a57676", description: "MATIC / USD", heartbeat: 86400 },
  // Arbitrum
  { asset: "ETH", chain: "arbitrum", address: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", description: "ETH / USD", heartbeat: 86400 },
  { asset: "BTC", chain: "arbitrum", address: "0x6ce185860a4963106506C203335A2910413708e9", description: "BTC / USD", heartbeat: 86400 },
  { asset: "USDC", chain: "arbitrum", address: "0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3", description: "USDC / USD", heartbeat: 86400 },
  { asset: "USDT", chain: "arbitrum", address: "0x3f3f5dF88dC9F13eac63DF89EC16ef6e7E25DdE7", description: "USDT / USD", heartbeat: 86400 },
  { asset: "ARB", chain: "arbitrum", address: "0xb2A824043730FE05F3DA2efaFa1CBbe83fa548D6", description: "ARB / USD", heartbeat: 86400 },
  { asset: "LINK", chain: "arbitrum", address: "0x86E53CF1B870786351Da77A57575e79CB55812CB", description: "LINK / USD", heartbeat: 86400 },
  { asset: "SOL", chain: "arbitrum", address: "0x24ceA4b8ce57cdA5058b924B9B9987992450590c", description: "SOL / USD", heartbeat: 86400 },
  { asset: "DOGE", chain: "arbitrum", address: "0x9A7FB1b3950837a8D9b40517626E11D4127C098C", description: "DOGE / USD", heartbeat: 86400 },
  { asset: "LTC", chain: "arbitrum", address: "0x5698690a7B7B84F6aa985ef7690A8A7288FBc9c8", description: "LTC / USD", heartbeat: 86400 },
  { asset: "AVAX", chain: "arbitrum", address: "0x8bf61728eeDCE2F32c456454d87B5d6eD6150208", description: "AVAX / USD", heartbeat: 86400 },
  { asset: "BNB", chain: "arbitrum", address: "0x6970460aabF80C5BE983C6b74e5D06dEDCA95D4A", description: "BNB / USD", heartbeat: 86400 },
  // Base
  { asset: "ETH", chain: "base", address: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", description: "ETH / USD", heartbeat: 86400 },
  { asset: "USDC", chain: "base", address: "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B", description: "USDC / USD", heartbeat: 86400 },
];

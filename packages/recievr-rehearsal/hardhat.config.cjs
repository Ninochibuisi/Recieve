/** Local copy of Arbitrum for the rehearsal. Nothing here touches the real chain except reads. */
module.exports = {
  networks: {
    hardhat: {
      chainId: 42161,
      forking: { url: process.env.FORK_URL || "https://arb1.arbitrum.io/rpc", ...(process.env.FORK_BLOCK ? { blockNumber: Number(process.env.FORK_BLOCK) } : {}) },
      chains: { 42161: { hardforkHistory: { cancun: 0 } } },
      mining: { auto: true },
      // The copied block allows near-unlimited gas; a call that loops until it runs out would eat all memory.
      blockGasLimit: 32_000_000,
      gas: 30_000_000,
      accounts: { count: 10 },
    },
  },
};

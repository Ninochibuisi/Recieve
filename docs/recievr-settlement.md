# How any token settles in another

A customer pays with whatever they hold (ETH, ARB, LINK, USDT...). You receive one asset you chose per project, for example USDC on Arbitrum. Between the two is a **swap on a decentralised exchange** (Uniswap v3), priced live and checked from both sides.

## The steps, deposit mode (built)

```
customer ──ETH──▶ deposit address ──(signer)──▶ exchange pool ──USDC──▶ your company wallet ──(signer)──▶ your wallet
             1. watched           3. swap, exact route,          4. confirmed           5. batched, random
                 until final         minimum, deadline              on chain                wait, less fee
```

1. **Quote.** The checkout prices the token from at least two agreeing live sources (on-chain oracles plus the exchange's own quoter). The customer is shown an exact amount, valid for a short time.
2. **Receive.** The watcher sees the transfer and waits until it is final (enough blocks, still in the canonical chain, transaction succeeded, from an unflagged sender).
3. **Convert.** The API asks the exchange's quoter what the amount is worth right now and builds the swap (`packages/recievr-chain/src/swap.ts`):
   - it follows the quoted route exactly: one pool, or two pools through the wrapped native coin;
   - it sets a **minimum out** that is never below what the customer's quote promised less the margin; if the market has moved below that, no swap is built and it retries later;
   - it pays the output **straight to the company's own wallet** (one per company, see `docs/recievr-privacy.md`);
   - it carries a **deadline** of three minutes, so it can't be held back and run later at a worse price;
   - tokens get an **exact** allowance for that one swap, never an unlimited one.
4. **The signer checks before signing** (`verifySwap`). It decodes the transaction and refuses anything that isn't: the known exchange router, one swap, the agreed tokens and amount, a minimum at or above the agreed one, a near deadline, output to that company's own wallet (derived by the signer from its own key at the named index), and an exact allowance. A compromised API still can't send funds elsewhere or accept a worse price.
5. **Confirm and forward.** The swap's own transfer to the company wallet is read from the chain by transaction hash. The payment then waits a random 30 minutes to 6 hours and leaves with the company's other waiting payments in one transfer, to your wallet, or to a fresh address of yours when the project has a settlement xpub. It counts as paid out only when the chain shows that transfer, from your company wallet, at depth.

**Proof on the live chain:** `packages/recievr-chain/test/live.test.ts` builds a real swap of 0.1 ETH to USDC on Arbitrum and runs it as a simulation against the current chain state. It returns exactly the quoted amount (for example 167.614155 USDC). The same transaction with a 3% better quote than reality reverts ("too little received"), and with a passed deadline reverts ("transaction too old").

## Wallet mode (needs the router contract)

When the customer pays from a connected wallet, the swap and the payment can happen in **one transaction**: a small router contract takes the customer's token, swaps it with the same minimum and deadline rules, and pays you, all atomically. If any part fails, the customer keeps their token. Nothing is held by us in between.

That contract is not deployed yet. It must have an external audit first, because it handles customer funds directly. Until then, wallet mode is off and every payment uses deposit mode.

## Paying on one chain, settling on another

A swap stays on one chain, so today you are paid on the network the customer paid on, at the payout address you set
there (`docs/recievr-networks.md` 2.1), and a network without one isn't offered. Settling on another network than the one
paid on is a design, not built. If a customer paid on Base and you settled on Arbitrum:

- the checkout prices it from the oracles with a cross-chain margin (shown to the customer as part of the price);
- the payment is converted on Base to USDC, then moved to Arbitrum by the signer from treasury: either through a native bridge (slow, cheapest) or by paying from an Arbitrum float and rebalancing in batches (fast).

The float approach is what lets settlement be immediate. It is a treasury decision: how much to keep on each chain.

## Coins without an exchange on their chain

Bitcoin, Litecoin, Dogecoin and Tron have no Uniswap. Their deposits are not offered until a conversion venue is chosen for them. Options are an exchange account (custodial, needs compliance work) or a cross-chain swap protocol (THORChain-style, non-custodial, wider spreads).

## What protects the conversion

| Risk | Protection |
| --- | --- |
| Price manipulated in a pool before our swap | Pool quotes must agree with two oracles (within 2%); the swap has a hard minimum |
| Swap front-run or sandwiched | Minimum out plus 0.5% slippage cap; short deadline |
| Transaction held and run later | Deadline enforced by the router |
| API compromised, sends the swap elsewhere | Signer decodes and checks every field before signing |
| Unlimited token approval later drained | Exact allowance per swap |
| Fee-on-transfer or rebasing token breaks the amounts | Such tokens are refused at the catalog |

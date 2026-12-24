# What stays private

Recievr settles on public blockchains. Anyone can read a public chain, so the honest goal is: **nothing links those public transfers to you, your projects or your totals, and your own records are readable only by you.**

## What a public chain always shows

A single transfer: the amount, the token, the time, the sending and receiving addresses. That can't be hidden on Ethereum, Arbitrum or Base. What can be controlled is whether anyone knows **whose** addresses those are, and whether they can be **added together**.

## What Recievr keeps private

| What | How | Where |
| --- | --- | --- |
| **Your records** (customers' references, amounts, projects, webhook secrets, payout destinations) | Encrypted at rest with AES-256-GCM before they reach the database. A copy of the database, a backup or a hosting provider sees only ciphertext. | `RECIEVR_DATA_KEY`; `packages/recievr-engine/src/store.ts` |
| **Lookup values** (deposit addresses, idempotency keys, top-up addresses) | Stored as keyed hashes, so they can be matched exactly but not read or listed | same |
| **Which addresses are yours, from the nodes we read** | Private watching: nodes are asked for every transfer of a token in a block range, and our addresses are matched on our own server. Receipts are fetched per block. The node operator never learns which addresses or transactions we care about. | `RECIEVR_PRIVATE_WATCH=1` (default); `ChainWatcher` |
| **Native coins (ETH, BNB, POL, AVAX)** | A coin sent straight to an address leaves no token record, so it can only be found by reading the address's balance, which names the address to the node. Native coins are therefore off in private mode. With `RECIEVR_PRIVATE_WATCH=0` they are read from Recievr's own nodes, which is where they should be read. | `RECIEVR_NATIVE_COINS`; `NativeWatcher` |
| **Bitcoin** | A Bitcoin payment is found by asking a data service about the checkout's address, which names it. Bitcoin is therefore off in private mode. With `RECIEVR_PRIVATE_WATCH=0` it is read from the two services in `RECIEVR_BITCOIN_ESPLORA`, which should be your own (electrs or mempool). Every checkout has its own address, so one payment's address says nothing about another's. | `RECIEVR_BITCOIN_ESPLORA`; `UtxoWatcher` |
| **Your revenue total** | A business gives one wallet address and nothing else. Every payment uses a fresh deposit address, and payouts leave the business's own wallet in batches at random times, so no customer's payment points straight at the business. For the most privacy a business pays out to a deposit address at an exchange (below), whose history isn't theirs alone. | Setup asks only for a wallet address |
| **Search engines** | Every page and reply from Recievr says `noindex, nofollow, noarchive`, so no business, payment link or checkout is ever listed. | `x-robots-tag` |
| **Which companies use Recievr, and how they relate** | Each company has its **own wallet**. Its payments are converted into it and paid out from it; no two companies' money ever passes through the same address. | `RECIEVR_VAULT_XPUB_<CHAIN>` |
| **Which payout belongs to which order** | Payouts wait a **random 30 minutes to 6 hours**, then a company's waiting payments go out **together in one transfer**. The amount on chain is a sum of several orders and the time matches none of them. | `forwardDelayMinSeconds`, `forwardDelayMaxSeconds` |
| **Who can create projects** | Nobody over the internet. Projects are added on the server with the CLI; HTTP onboarding is off. | `RECIEVR_ALLOW_ONBOARDING=0` (default) |
| **Data leaving the server** | No analytics, no third-party price APIs (prices come from chain), no external logging. Webhooks go only to your own projects. | |

The tests prove it: `privacy.test.ts` dumps every table after a full payment and checks that no reference, name, amount, address or secret appears; `watcher.test.ts` records everything sent to the node and checks our addresses never appear in it.

## Why every payment gets its own address, and why it expires

This is how BitPay, Coinbase Commerce and NOWPayments work too: an address per invoice, valid for a set window.

What it gives you:

- **Exact matching.** A payment is matched by the address it arrived at. No memo, no "send exactly 129.01" tricks, no mix-ups between two customers paying the same amount.
- **Customers don't see each other.** A customer who looks up their address on a block explorer sees their own payment only, not your other customers or your revenue.
- **Old copies can't be paid.** A screenshot, an old QR code or an address pasted into an exchange's address book stops being offered after an hour and is retired after a week. Nobody pays an expired price to an address that no longer belongs to an order.
- **Less to aim at.** Address-poisoning scams send tiny look-alike transfers to addresses that are in use. A short-lived address gives them little time, and look-alike senders are refused anyway.

What it doesn't give you:

- **It isn't anonymity.** Every transfer is still public. When funds move on from deposit addresses into a company's wallet, chain analysis firms can group those addresses together. Separate company wallets, random waits and batched payouts (below) make that much harder, not impossible.
- **A retired address is still yours.** Anything sent to it later sits in your wallet, not in an order. It is found when retired addresses are checked and handled as a refund.


## Each company's money, kept apart

```
customer ─▶ deposit address ─(signer)─▶ Company A's wallet ─(signer, batched, random wait)─▶ Company A
customer ─▶ deposit address ─(signer)─▶ Company B's wallet ─(signer, batched, random wait)─▶ Company B
```

- **Own wallet per company.** Company n's wallet is child n of the signer's company-wallet branch. Recievr holds only the public key of that branch, so it can name the address but never spend from it. Finding Company A's wallet tells nobody anything about Company B.
- **The signer checks the company.** Each swap and payout names the company index. The signer derives that wallet from its own key (`isVaultAddress` in `packages/recievr-chain/src/derive.ts`) and refuses a swap that pays anywhere else or a payout that leaves from anywhere else. A compromised API can't move one company's money through another's wallet.
- **No pile to watch.** A company's wallet empties to the company in every batch. Only Recievr's fee stays behind.
- **Batched, at random times.** A payment waits a random 30 minutes to 6 hours. When the first of a company's waiting payments is due, all of them leave in one transfer (at most 50). Your webhook still gets one `payout.settled` per order, with its own amount and the batch it went out in.
- **Batches are safe to retry.** Every payment in a batch records the batch before anything is sent, and the signer is asked with one key per batch. A retry or a restart sends that same batch again, never a second one.

## Settle into a custodian or exchange account

This is what most businesses do, and the strongest step on top of the above. Set a company's settlement address to its **deposit address at a regulated custodian or exchange** (owner dashboard, the project page, "Change the settlement address"). Those deposit addresses empty into the custodian's shared wallets, which hold many clients' money together, so from the chain nobody can tell which funds are yours or what you hold. Your balance then lives on the custodian's private books, not on a public chain.

- Use the custodian's address for that network and coin exactly. A wrong network can't be recovered.
- The usual 24-hour wait and first test transfer still apply when the address changes.
- The custodian address stays the same and that is fine, because its history isn't yours alone.

## What this can't hide, and shouldn't

- **Regulators and courts.** They can ask Recievr, custodians and banks for records, and those records exist. This setup keeps your business private from competitors and onlookers, not from lawful requests.
- **Mixers and privacy pools.** Recievr doesn't use them. USDC and USDT can be frozen by their issuers after touching one, exchanges flag or freeze such funds, and some have been sanctioned. One bad hop could lock a company's money.

## What can still link things

| Link | Why | What to do |
| --- | --- | --- |
| **Recievr's fee** | It stays in each company wallet; collecting it from every wallet to one place would link them | Collect rarely, into a custodian account, never all wallets at the same time |
| **Same address on every EVM chain** | One branch key for all EVM chains gives a company the same wallet address on each | Give each chain its own `RECIEVR_VAULT_XPUB_<CHAIN>` |
| **A company with few orders** | A batch of one is still one order's amount less the fee | Longer waits (`forwardDelayMaxSeconds`) let more payments gather |
| **Balance payouts** | Payouts from a Recievr balance still leave from the shared hot wallet | Use settlement payouts for routine income |
| **Where you spend it** | Moving settled funds to a named account links them to you | Settle into a custodian account (above) |
| **The nodes' view of us** | Private watching hides addresses; the node still sees our IP and which tokens we follow | Run your own node, or reach public nodes through a proxy |
| **Your checkout domain** | The domain is public; customers see it | Use a neutral domain if the checkout shouldn't name the business |

## Fully private chains

Chains like Monero or Zcash (shielded) hide amounts and addresses from everyone. Recievr doesn't support them today. Adding them is possible, but many exchanges and banks refuse funds that came through them, and some regions restrict them. Treat that as a business and legal decision, not a technical one.

## Keeping the key safe

- `RECIEVR_DATA_KEY` is the only way to read the records. Keep an offline copy. Lose it and the records are gone.
- To rotate: `pnpm recievr data-key new --id k2`, then set `RECIEVR_DATA_KEY=k2:...,k1:...`. New records use k2; old ones still read with k1.
- Without the key the server refuses to read encrypted records rather than showing garbage.

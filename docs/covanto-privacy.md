# What stays private

Covanto settles on public blockchains. Anyone can read a public chain, so the honest goal is: **nothing links those public transfers to you, your projects or your totals, and your own records are readable only by you.**

## What a public chain always shows

A single transfer: the amount, the token, the time, the sending and receiving addresses. That can't be hidden on Ethereum, Arbitrum or Base. What can be controlled is whether anyone knows **whose** addresses those are, and whether they can be **added together**.

## What Covanto keeps private

| What | How | Where |
| --- | --- | --- |
| **Your records** (customers' references, amounts, projects, webhook secrets, payout destinations) | Encrypted at rest with AES-256-GCM before they reach the database. A copy of the database, a backup or a hosting provider sees only ciphertext. | `COVANTO_DATA_KEY`; `packages/covanto-engine/src/store.ts` |
| **Lookup values** (deposit addresses, idempotency keys, top-up addresses) | Stored as keyed hashes, so they can be matched exactly but not read or listed | same |
| **Which addresses are yours, from the nodes we read** | Private watching: nodes are asked for every transfer of a token in a block range, and our addresses are matched on our own server. Receipts are fetched per block. The node operator never learns which addresses or transactions we care about. | `COVANTO_PRIVATE_WATCH=1` (default); `ChainWatcher` |
| **Your revenue total** | Every payment uses a fresh deposit address, and with a settlement xpub every payment also settles to a **fresh address of yours**. There is no single address whose history adds up to your revenue. | `--settle-xpub` |
| **Who can create projects** | Nobody over the internet. Projects are added on the server with the CLI; HTTP onboarding is off. | `COVANTO_ALLOW_ONBOARDING=0` (default) |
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

- **It isn't anonymity.** Every transfer is still public. When funds move on from deposit addresses into the hot wallet, chain analysis firms can group those addresses together. Spacing and batching forwards (below) makes that harder, not impossible.
- **A retired address is still yours.** Anything sent to it later sits in your wallet, not in an order. It is found when retired addresses are checked and handled as a refund.



| Link | Why | What to do |
| --- | --- | --- |
| The **hot wallet** | All conversions and forwards pass through it, so it is visible as a busy address | Use one hot wallet per project or rotate it; it never holds your name |
| **Forwarding patterns** | A deposit followed by a forward minutes later links the two addresses | Batch forwards (several payments in one transfer at set times), or sweep only when you need the money |
| **Where you spend it** | Moving settled funds to an exchange account in your name links them to you | Keep a buffer between settlement addresses and any named account |
| **The nodes' view of us** | Private watching hides addresses; the node still sees our IP and which tokens we follow | Run your own node, or reach public nodes through a proxy |
| **Your checkout domain** | The domain is public; customers see it | Use a neutral domain if the checkout shouldn't name the business |

## Fully private chains

Chains like Monero or Zcash (shielded) hide amounts and addresses from everyone. Covanto doesn't support them today. Adding them is possible, but many exchanges and banks refuse funds that came through them, and some regions restrict them. Treat that as a business and legal decision, not a technical one.

## Keeping the key safe

- `COVANTO_DATA_KEY` is the only way to read the records. Keep an offline copy. Lose it and the records are gone.
- To rotate: `pnpm covanto data-key new --id k2`, then set `COVANTO_DATA_KEY=k2:...,k1:...`. New records use k2; old ones still read with k1.
- Without the key the server refuses to read encrypted records rather than showing garbage.

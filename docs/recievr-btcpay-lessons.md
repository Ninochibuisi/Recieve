# What BTCPay Server teaches us

BTCPay Server is the most widely used open-source crypto payment server (MIT licence). We read its source (commit
`4a36fe4`, December 2026) for how it handles payments and keeps them safe, compared each part with Recievr, and took
what makes Recievr stronger. Recievr is written in TypeScript and BTCPay in C#, so we took ideas, not code.

The biggest difference is the model. BTCPay is self-hosted and non-custodial: each merchant runs or rents a server and
gives it their wallet's extended public key. Recievr is a hosted service: a business gives only a wallet address, and
Recievr's signer pays out. Most of BTCPay's safety rules still apply.

## Adopted in this change

| BTCPay | What it does | In Recievr now |
| --- | --- | --- |
| **Refunds through pull payments** | The merchant doesn't type the customer's address. It sends a link, and the customer claims the refund by giving their own address. | **Refund links.** On a paid payment, "Make a refund link" is the default. The customer opens `/r/<link>`, sees only who is refunding, how much and in which coin, pastes their address twice, and it's checked for the right network. The link works once, for 30 days, is rate limited, and a wrong link gets the same answer as a missing one. Its secret sits only in the sealed payment record. Only people who may send refunds can see the link, because whoever opens it chooses where the money goes. |
| **Monitoring window** (`MonitoringExpiration`, 1 day by default) | A payment seen but not confirmed within the window is marked "failed to confirm". | **"Payments seen but not confirmed after a day"** in the owner Overview's Checks and Needs your attention. On Bitcoin this is usually a fee set too low, or a transaction about to be replaced. It is never counted as paid. If it confirms later, it counts as usual. |

## Already as strong, or stronger

| Area | BTCPay | Recievr |
| --- | --- | --- |
| A payment is final | 1, 2 or 6 confirmations, by a speed setting the merchant picks | Set per network and rising with the amount (Bitcoin 2, 3 above $1,000, 6 above $50,000). Each payment is read from two independent providers that must agree on the block |
| Replaced Bitcoin transactions (RBF) | Rebroadcasts unconfirmed transactions to detect a replacement, then marks the payment "unaccounted" | An unconfirmed payment never counts. One that disappears is reported again as not canonical, and the engine takes it back |
| Underpaid, overpaid, late | "Paid partial", "paid over" and "paid late" kept alongside the invoice status | The same three cases, plus top-up to the same address, refunds of extra payments, and a 7-day late window |
| Webhooks | Signed (`BTCPay-Sig`). Retried 8 times over about an hour, only for 5xx, 408, 429 and network errors, by a timer in memory, so a restart loses the retries | Signed with a timestamp against replays. Retried 10 times over about 3 days, with jitter, from a stored outbox that survives restarts. The address is checked against private networks on every send (DNS pinned, no redirects). A delivery log and a resend button |
| API keys | Permission scopes, optional expiry, limits by path and method | Full and limited keys with scopes, revocable. A decoy key stops all money going out the moment it's used |
| Sign-in | Password plus optional 2FA, locked for 5 minutes after 5 failed tries | Passkey only for owners. Merchants use passkeys, passwords with emailed codes, or an authenticator, behind an abuse shield |
| Keys | The merchant's own wallet. A hot wallet on the server is possible, with warnings | No private key on the API at all. A separate signer with its own rules, approvals, daily caps and a stop switch |
| Who learns what | Merchant addresses come from their xpub, so the merchant's wallet shows every payment | No xpub asked for. Fresh deposit addresses, each business's own wallet, batched payouts at random times, nodes never told our addresses, never indexed by search engines |

## Worth doing later

- **Payout processors.** BTCPay batches approved payouts on a schedule, per payout method. Recievr already batches
  settlement payouts. Balance payouts could gather the same way.
- **Price rules with a spread.** BTCPay lets a store write price rules and add a spread. Recievr prices from two
  on-chain sources that must agree, which is safer; a per-business spread could come later if businesses ask.
- **Subscriptions with credits.** BTCPay's newer "offerings" keep a prepaid credit balance per subscriber. Recievr's
  billing plans email an invoice each period; a credit balance would let a customer pay ahead.
- **Point of sale "keypad" and crowdfunding apps.** Recievr has a point of sale screen and payment links. A
  crowdfunding page is a small step on top of open-amount links.
- **Lightning.** BTCPay's fastest, cheapest Bitcoin payments. It needs a Lightning node and channel management, a
  large, separate piece of work with its own risks.

## Not adopted, on purpose

- **The merchant's own xpub.** It's how BTCPay stays non-custodial, but most people can't find one, and Recievr
  promises a wallet address is enough.
- **Hot wallets on the payment server.** Recievr keeps every key on the signer only.
- **Stopping webhook retries on 4xx.** A business's server often answers 404 for a moment during a deploy. Recievr
  keeps retrying, because a payment update that never arrives costs more than a few extra tries.

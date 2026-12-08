# Is Recieve ready for public money?

December 2026. **Short answer: not yet.** The code that decides whether a payment is real and where money goes is in good shape and has been attacked for real. What's missing is around it: the service that holds keys, an outside audit, merchant sign-up, and running it like a payments company. Each gap below has an owner and a fix; none needs a redesign.

## What is solid now

| Area | Evidence |
| --- | --- |
| Money can only reach the merchant | One-time forwarder contracts pay only the merchant and the fixed fee; Recieve never holds customer money on that path. Wallet payments go customer to merchant in one transaction. |
| Only real chain events count | Payments count from transfers at confirmation depth on canonical blocks, deduplicated by transaction and log; reorgs are reported, not kept. No status flag or callback can mark a payment paid. |
| No skipped steps | Every checkout moves through a fixed state machine; a step that isn't allowed from the current state is refused. A restart resumes exactly where it stopped (rehearsed). |
| Restarts and outages | Watchers save their place; payments made while the server is down are found afterwards (rehearsed). |
| Price slippage | Wallet prices last 2 minutes with a 0.5% buffer and revert if the market moves further; pools more than 1% off the oracle are refused; relayer conversions can't land below the market less 0.5% (dollar coins) to 2% (volatile coins). |
| Attacks | Two pen-test rounds, 18 findings fixed, all with regression tests. 227 automated tests; 20 of 20 scenarios on a copy of Arbitrum including forged payments, stolen-key relays, replays and webhook forgery. `pnpm audit`: no known vulnerabilities in production dependencies. |
| Owner access | Passkey only, fresh passkey touch for keys and money, restricted API keys, alerts on every change that opens a way for money to leave. |

## What must be done before the public uses it

| # | Gap | Why it matters | Fix |
| --- | --- | --- | --- |
| 1 | **The production signer service is built; it hasn't run with real keys yet.** | It holds the relayer key and the deposit keys. The two biggest gateway losses on record, Alphapo and CoinsPaid (July 2023, about $60M together), were hot-wallet key thefts after social engineering. | Done in `senfive/services/signer`: an encrypted seed for deposit and company wallets, relayer and hot keys in a cloud key service that can't export them, the documented checks, per-transaction and daily caps, passkey approval for new addresses and large payouts, never signing twice, two providers that must agree. Left: deploy it on its own private machine, enrol the approvers, and send one small payout per network. |
| 2 | **No outside audit of the contracts.** | They are small and have no owner or upgrade, which is good, but a bug there can't be patched in place. | One reputable audit firm, then a public bug bounty. Deploy fresh after fixes. |
| 3 | **Merchant sign-up opens test mode only.** Sign-up, sign-in, teams, recovery and the abuse shield are built (build plans M3 and M4); live projects are still created by the owner. | Public use needs merchants to go live on their own, and the dashboard must hold up under a flood. | A path from test to live with its own checks; sign-up codes through the in-house email API once its details are in; the dashboard deployed on two or more server processes, which now share the timed jobs safely (the load test holds sign-in p95 near 20 ms at 5,000 abusive requests a second on two, but not reliably on one). |
| 4 | **No sanctions list loaded** in the current setup. | Paying out to or accepting from sanctioned addresses is a legal risk everywhere. | Load a maintained list (`RECIEVE_BLOCKLIST_FILE`) and refresh it daily; refuse to start in production without it. |
| 5 | **Rate limits per server.** Two node providers per chain must now agree before a payment counts, and a live server won't start without the second (build plan M7). | Several servers multiply rate limits; payout confirmations still read from one provider. | Rate limits at the edge (CDN/WAF) or shared; the second provider for outgoing confirmations. |
| 6 | **Monitoring and incident response.** Built: owner alerts, the runbook, encrypted backups with a tested restore, and pause, restore and failover drills (`recieve-operations.md`). | Mistakes with money need to be seen in minutes. | Schedule the daily backup and keep copies off the server; owners confirm the staff security checklist; first quarterly practice. |
| 7 | **Legal classification.** | The tunnel design never holds customer money, which helps, but whether that makes Recieve exempt is not settled: in the US the test is what the service does, not what it is called, and in the EU MiCA's transition ended on July 1, 2026. Wallet-based firms have been told they may also need a payment licence for euro stablecoins. | A crypto lawyer in each launch country before taking the public's money. Terms of service, privacy notice, merchant acceptable-use rules. |
| 8 | **Limits for the first months.** | New systems fail in ways tests didn't imagine. | Launch as a beta with a cap per payment (for example $5,000) and per merchant per day; raise them as volume proves the system. |

## Privacy: who can see a business's payments

A public chain shows every transfer. What Recieve controls is how much of a business's activity can be linked together.

- **Today:** each checkout gets its own one-time address, and the server watches the chain without telling its node which addresses are ours. But if a merchant uses one payout address, anyone who pays them can follow the money to it and from there see all their income. The contracts' events also name the payout address.
- **For public launch:** make a fresh payout address per payment the default (the merchant gives an extended public key; each payment goes to a new address of theirs). Then a customer sees only their own payment, and nobody can add up a business's sales from one address. Keep the single-address option for merchants who choose it, with a plain warning.
- The fee address shows Recieve's own total volume. That is acceptable.

## Fees and whether they keep Recieve profitable

What others charge (public pricing, 2026; vendor-reported, check before quoting): Coinbase Commerce 1%, BitPay 1% to 2% plus 25 cents, NOWPayments 0.5% to 1%, Cryptomus and Heleket from 0.4%, BTCPay Server free but self-hosted, Crypto.com Pay 0% plus payout charges.

Recieve takes **0.5%**, fixed in the contracts. Costs per payment are small: on Arbitrum a forwarder push costs the relayer cents in network fees, and wallet payments cost Recieve nothing (the customer pays the network fee).

| Monthly volume | Fee income at 0.5% | Network fees (about 3 cents per address payment, $100 average) | Before staff and hosting |
| --- | --- | --- | --- |
| $100,000 | $500 | $30 | $470 |
| $1,000,000 | $5,000 | $300 | $4,700 |
| $10,000,000 | $50,000 | $3,000 | $47,000 |

Referrals pay 20% of the fee on referred merchants for 12 months, so a referred merchant earns 0.4% in its first year.

**Recommendation:** keep 0.5% as the public price. It is at the low end of the market, simple to explain, and enough to be profitable at a few million a month. Do not race to zero. Offer lower rates only by contract to merchants above a volume threshold. Add a small minimum fee (for example 5 cents) on address payments when payments under about $10 become common, so tiny payments don't cost more in network fees than they earn. Card payments later carry a different cost structure (card network fees around 2.9% plus 30 cents through processors) and need their own price.

## Growth: getting merchants from the people who pay

- **After a payment:** the receipt screen shows a quiet line, "Paid with Recieve. Take crypto payments on your own site," linking with the shop's referral code. Only after the payment is done, never during it, and a merchant can turn it off.
- **An MCP server for developers' AI assistants:** a small package that lets a developer tell their assistant "add Recieve to my app". It gives the assistant the integration guide, code for the developer's framework, webhook verification, and test-mode checkouts. It never touches live keys or money.

## Order of work

1. Merchant sign-up and sign-in (needs the email API details). Built: server, pen tests and screens (`apps/recieve-app`). Codes go out over SMTP until the email API details are in.
2. Fresh payout addresses by default; sanctions list required in production.
3. Receipt line and the developer MCP.
4. Signer service on separate infrastructure.
5. Monitoring, two providers per chain (built), edge rate limits.
6. Contract audit, then bug bounty.
7. Legal review; beta launch with caps.

## Sources

- Fees: [Coingape fee guide](https://coingape.com/education/crypto-payment-gateway-fees), [Fit Small Business](https://fitsmallbusiness.com/crypto-payment-gateway/), [Aurpay 2026 comparison](https://aurpay.net/aurspace/crypto-payment-gateway-fees-compared-2026/), [Plisio comparison](https://plisio.net/crypto/best-crypto-payment-gateways)
- Incidents: [The Block on Alphapo](https://www.theblock.co/post/241266/alphapos-hack-now-estimated-at-60-million-zachxbt), [The Block on CoinsPaid](https://www.theblock.co/post/241607/lazarus-group-suspected-by-coinspaid-of-37-million-hack), [CoinsPaid CEO on people as the weakest link](https://www.theblock.co/news/regulation/2023-09-20-humans-remain-weakest-link-coinspaid-ceo-lazarus-group-hack-252081)
- Regulation: [Tazapay on MiCA CASP authorization](https://tazapay.com/blog/mica-casp-authorization), [AMLBot on US rules](https://blog.amlbot.com/us-crypto-regulations/), [Spark on MiCA enforcement](https://www.spark.money/research/mica-enforcement-crypto-payment-impact)

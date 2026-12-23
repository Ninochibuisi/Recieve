# Is Recievr ready for public money?

December 10, 2026. **Short answer: the software is ready for an invite-only beta with real money; the business isn't yet, and open public sign-up isn't.** Everything that can be built and tested here is built and tested: six attack rounds, a usability pass on the running product, restore, pause and failover drills, and a production preflight (`recievr doctor`). Three things only the owners can do stand between here and real money: run the signer with real keys (item 1), an outside contract audit (item 2) and legal advice (item 7). Open self-serve sign-up for live money also needs a business-verification decision (item 3).

## What is solid now

| Area | Evidence |
| --- | --- |
| Money can only reach the merchant | One-time forwarder contracts pay only the merchant and the fixed fee; Recievr never holds customer money on that path. Wallet payments go customer to merchant in one transaction. |
| Only real chain events count | Payments count from transfers at confirmation depth on canonical blocks, deduplicated by transaction and log; reorgs are reported, not kept. No status flag or callback can mark a payment paid. |
| No skipped steps | Every checkout moves through a fixed state machine; a step that isn't allowed from the current state is refused. A restart resumes exactly where it stopped (rehearsed). |
| Restarts and outages | Watchers save their place; payments made while the server is down are found afterwards (rehearsed). |
| Price slippage | Wallet prices last 2 minutes with a 0.5% buffer and revert if the market moves further; pools more than 1% off the oracle are refused; relayer conversions can't land below the market less 0.5% (dollar coins) to 2% (volatile coins). |
| Attacks | Six attack rounds, every finding fixed with a regression test (`recievr-pentest.md`); the sixth ran 51 probes against the whole running product with two merchant accounts attacking each other and found two limits that could be passed by sending many requests at once, both fixed. 408 unit tests and four browser suites pass; 20 of 20 scenarios on a copy of Arbitrum including forged payments, stolen-key relays, replays and webhook forgery. |
| Using it | A new merchant signs up, makes a project, takes a test payment and sees it on the project's page; a customer pays on desktop and phone; an owner sets up a passkey and sees the payment (usability pass on the running product, December 10). The pass found and fixed a checkout link that opened a 404 on a shared host and a dashboard with nowhere to see payments. |
| Running it | One container image (`deploy/Dockerfile`, runs unprivileged and read-only), a reference deployment and edge proxy with per-address limits (`deploy/`), `/readyz`, a clean stop that finishes work in progress, schema changes that are safe when servers start together, daily sealed backups copied off the machine, and `recievr doctor`, which lists anything to fix before taking real money. |
| Owner access | Passkey only, fresh passkey touch for keys and money, restricted API keys, alerts on every change that opens a way for money to leave. |

## What must be done before the public uses it

| # | Gap | Why it matters | Fix |
| --- | --- | --- | --- |
| 1 | **The production signer service is built; it hasn't run with real keys yet.** | It holds the relayer key and the deposit keys. The two biggest gateway losses on record, Alphapo and CoinsPaid (July 2023, about $60M together), were hot-wallet key thefts after social engineering. | Done in `senfive/services/signer`: an encrypted seed for deposit and company wallets, relayer and hot keys in a cloud key service that can't export them, the documented checks, per-transaction and daily caps, passkey approval for new addresses and large payouts, never signing twice, two providers that must agree. Left: deploy it on its own private machine, enrol the approvers, and send one small payout per network. |
| 2 | **No outside audit of the contracts.** | They are small and have no owner or upgrade, which is good, but a bug there can't be patched in place. | One reputable audit firm, then a public bug bounty. Deploy fresh after fixes. |
| 3 | **Going live is by invitation.** Sign-up, projects, the payments page, teams, recovery and the abuse shield are built; anyone can start in test mode. A live project is added by an owner after they have looked at the business (`recievr projects add`). | Letting anyone take real money needs business verification (who checks, and to what standard) and the legal review in item 7. | Owners decide the verification standard and provider; then a self-serve path from test to live. Sign-up codes go out over SMTP until the in-house email API details are in. Run the dashboard on two or more server processes. |
| 4 | **The sanctions list source.** A live server refuses to start without a list, refuses a refresh that lost most of its entries, and alerts the owners when the file is more than 36 hours old. | Paying out to or accepting from sanctioned addresses is a legal risk everywhere. | Owners choose the source and set a daily job that writes `RECIEVR_BLOCKLIST_FILE`. |
| 5 | **Done: two providers and edge limits.** Two node providers per chain must agree before a payment, a payout confirmation, a fee transfer or a customer's report counts. `deploy/nginx.conf` limits every address at the edge; the money limits are shared through Postgres. | | Put a CDN or WAF in front for network floods. |
| 6 | **Monitoring and incident response.** Built: owner alerts, the runbook, daily sealed backups copied off the server, a tested restore, pause, restore and failover drills, and `recievr pepper rotate` for a pepper change (`recievr-operations.md`). | Mistakes with money need to be seen in minutes. | Owners set up the backup storage and alert email, confirm the staff security checklist, and hold the first quarterly practice. |
| 7 | **Legal classification.** | The tunnel design never holds customer money, which helps, but whether that makes Recievr exempt is not settled: in the US the test is what the service does, not what it is called, and in the EU MiCA's transition ended on July 1, 2026. Wallet-based firms have been told they may also need a payment licence for euro stablecoins. | A crypto lawyer in each launch country before taking the public's money. Terms of service, privacy notice, merchant acceptable-use rules. |
| 8 | **Done: limits for the first months.** A live server caps each checkout at $5,000 and each project at $25,000 of checkouts a day, and payouts at $200,000 a day per project; all hold when requests arrive together, across servers. | New systems fail in ways tests didn't imagine. | Raise them as volume proves the system (`RECIEVR_LIMIT_*`). Consider a lower payout day for the beta. |

## Privacy: who can see a business's payments

A public chain shows every transfer. What Recievr controls is how much of a business's activity can be linked together.

- **Today:** each checkout gets its own one-time address, and the server watches the chain without telling its node which addresses are ours. But if a merchant uses one payout address, anyone who pays them can follow the money to it and from there see all their income. The contracts' events also name the payout address.
- **Decided:** one payout address is the default. Sign-up asks only for the wallet address payouts go to, because most merchants don't know what an extended public key is and many wallets can't export one. A new address of theirs for every payment stays available as an optional Advanced setting (the merchant gives an extended public key), for merchants who want their sales kept private from the people who pay them.
- The fee address shows Recievr's own total volume. That is acceptable.

## Fees and whether they keep Recievr profitable

What others charge (public pricing, 2026; vendor-reported, check before quoting): Coinbase Commerce 1%, BitPay 1% to 2% plus 25 cents, NOWPayments 0.5% to 1%, Cryptomus and Heleket from 0.4%, BTCPay Server free but self-hosted, Crypto.com Pay 0% plus payout charges.

Recievr takes **1%**, at least 25 cents a payment, the percentage fixed in the contracts. Costs per payment are small: on Arbitrum a forwarder push costs the relayer cents in network fees, and wallet payments cost Recievr nothing (the customer pays the network fee).

| Monthly volume | Fee income at 1% | Network fees (about 3 cents per address payment, $100 average) | Before staff and hosting |
| --- | --- | --- | --- |
| $100,000 | $1,000 | $30 | $970 |
| $1,000,000 | $10,000 | $300 | $9,700 |
| $10,000,000 | $100,000 | $3,000 | $97,000 |

Referrals pay 20% of the fee on referred merchants for 12 months, so a referred merchant pays Recievr 0.8% net in its first year.

**Decision (2026-12-16):** 1% with a 25-cent minimum. Earlier recommendation, kept for the record: keep 0.5% as the public price. It is at the low end of the market, simple to explain, and enough to be profitable at a few million a month. Do not race to zero. Offer lower rates only by contract to merchants above a volume threshold. Add a small minimum fee (for example 5 cents) on address payments when payments under about $10 become common, so tiny payments don't cost more in network fees than they earn. Card payments later carry a different cost structure (card network fees around 2.9% plus 30 cents through processors) and need their own price.

## Growth: getting merchants from the people who pay

- **After a payment:** the receipt screen shows a quiet line, "Paid with Recievr. Take crypto payments on your own site," linking with the shop's referral code. Only after the payment is done, never during it, and a merchant can turn it off.
- **An MCP server for developers' AI assistants:** a small package that lets a developer tell their assistant "add Recievr to my app". It gives the assistant the integration guide, code for the developer's framework, webhook verification, and test-mode checkouts. It never touches live keys or money.

## Order of work

Left for the owners, in order:

1. Signer service on its own machine with real keys; enrol the approvers; one small payout per network.
2. Contract audit, then deploy fresh (`pnpm --filter @recievr/contracts deploy-plan` checks the plan, including the treasury), then a bug bounty.
3. Legal review in each launch country; terms, privacy notice, acceptable use.
4. Production settings until `recievr doctor` shows nothing to fix: second node providers, treasury multisigs, sanctions list job, backup storage, alert email, two owners with passkeys.
5. Invite-only beta with the launch limits on.
6. Business verification decision, then self-serve going live.

## Sources

- Fees: [Coingape fee guide](https://coingape.com/education/crypto-payment-gateway-fees), [Fit Small Business](https://fitsmallbusiness.com/crypto-payment-gateway/), [Aurpay 2026 comparison](https://aurpay.net/aurspace/crypto-payment-gateway-fees-compared-2026/), [Plisio comparison](https://plisio.net/crypto/best-crypto-payment-gateways)
- Incidents: [The Block on Alphapo](https://www.theblock.co/post/241266/alphapos-hack-now-estimated-at-60-million-zachxbt), [The Block on CoinsPaid](https://www.theblock.co/post/241607/lazarus-group-suspected-by-coinspaid-of-37-million-hack), [CoinsPaid CEO on people as the weakest link](https://www.theblock.co/news/regulation/2023-09-20-humans-remain-weakest-link-coinspaid-ceo-lazarus-group-hack-252081)
- Regulation: [Tazapay on MiCA CASP authorization](https://tazapay.com/blog/mica-casp-authorization), [AMLBot on US rules](https://blog.amlbot.com/us-crypto-regulations/), [Spark on MiCA enforcement](https://www.spark.money/research/mica-enforcement-crypto-payment-impact)

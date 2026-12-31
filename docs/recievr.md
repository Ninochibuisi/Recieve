# Recievr

Recievr is a crypto checkout any business can add to its product. A customer pays with a token they already hold, on the network they use; the merchant receives one asset they chose, such as USDC on Arbitrum. Recievr converts in between.

Senfive is the first merchant. Recievr is built as its own product in this repo and depends on nothing Senfive-specific.

**Today it runs in owner mode:** one Recievr server you own, with each of your sites as a project, added on the server with `pnpm recievr projects add`. Anyone can also sign up at the merchant dashboard and start in test mode. To take real payments a business signs up on the live dashboard, sends its business details, and an owner approves it under Businesses in the owner dashboard; it then makes its own live projects and keys. How to plug it into a project: [`docs/recievr-integrate.md`](recievr-integrate.md). How tokens are converted: [`docs/recievr-settlement.md`](recievr-settlement.md). What stays private: [`docs/recievr-privacy.md`](recievr-privacy.md). Sandbox, merchant accounts, abuse protection, the landing page and future products: [`docs/recievr-platform-plan.md`](recievr-platform-plan.md), with the research behind it in [`docs/recievr-research.md`](recievr-research.md).

## What is built

| Part | Where | State |
| --- | --- | --- |
| Money and security logic | `packages/recievr-core` | Done, 55 tests |
| Live on-chain prices, conversion quotes, swap builder and signer-side check, address derivation, private deposit watcher | `packages/recievr-chain` | Done, 27 tests plus 7 live checks against Ethereum, Arbitrum and Base (incl. a real swap simulated on Arbitrum) |
| Payment engine, encrypted Postgres persistence, payouts | `packages/recievr-engine` | Done, 39 tests on memory and real Postgres, incl. races, restarts and encryption at rest |
| API: receiving, sending, hosted checkout, owner CLI | `services/recievr-api` | Done, 28 tests incl. 19 penetration tests |
| Owner dashboard: add projects, payments, payouts, keys, settlement | `apps/recievr-admin` + `services/recievr-api/src/admin-server.ts` | Done; passkey-only sign-in for at most two owner emails, authenticator and recovery codes as backup; failed attempts slow only the address they come from (IPv6 by /64, /56 and /48), counted in Postgres across servers, so nobody can lock an owner out; 16 server tests, 10 browser tests in CI |
| Server SDK for your projects | `packages/recievr-node` | Done, 8 tests against the real API; no dependencies; `test.simulate` for the sandbox |
| What BTCPay Server teaches us: refund links, the not-confirmed check, and a comparison | `docs/recievr-btcpay-lessons.md` | Done |
| Launch checklist: deploy, confirm live, stablecoins, native coins, Bitcoin, first businesses | `docs/recievr-launch-checklist.md` | Ready |
| Merchant dashboard: sign-up, sign-in, guided project setup, projects, team, security | `apps/recievr-app` + `services/recievr-api/src/accounts.ts` and `app-server.ts`, `RECIEVR_APP_ORIGIN` | Done (build plans M3 and M4): sign-up is email, password and the emailed code, with a passkey recommended next; sign-in is email and password, then the passkey (or an emailed code or link without it, or an authenticator app code if added), or the passkey alone; changes confirmed by passkey, authenticator or emailed code; a password reset by email pauses keys, addresses and payouts for 24 hours; one account on the live dashboard, with test mode as a switch that reaches the person's test projects on the sandbox through a signed one-way link (`RECIEVR_TEST_LINK_URL`, `RECIEVR_TEST_LINK_SECRET`); password then an emailed code or authenticator app code; or an emailed code or link for accounts without a password or passkey), extra protection recommended and never forced, changes confirmed by passkey, authenticator or emailed code, and a password reset by email pausing keys, addresses and payouts for 24 hours; a test dashboard on the sandbox server and a live dashboard on the live server, each with its own accounts and passkeys, joined by a Test / Live switch; on live, nothing with money (projects, keys, webhook tests, addresses, payouts) until an owner approves the business details (`saveBusiness`, `decide` in `accounts.ts`; Businesses in the owner dashboard), and a project needs only the business's wallet address, never an extended public key; a four-step project setup that starts from what the merchant is building (store, invoices, subscriptions, donations, platform, custom) and a setup guide on each project (keys, Send test event to the webhook, first test payment with code for that use case), five roles, two people for large payouts, 72-hour recovery with a cancel link; an abuse shield in front of sign-up, sign-in and recovery (budgets per network, proof of work only when owed, known browsers spared in a surge; `shield.ts`); 14 account tests incl. the four M3 pen tests, 14 shield tests, a 5,000-a-second load test, 9 browser checks. Run it as two or more processes before launch |
| Sandbox | `packages/recievr-engine/src/sandbox.ts`, `RECIEVR_SANDBOX=1` | Simulated payments (paid, underpaid, overpaid, expired, reorged, held) through the real engine path on a made-up chain with balances; refuses signer and router settings; a database guard stops a sandbox and a live server sharing data; the live server has no `/v1/test` routes. Test-network dollars in the catalog (refused live); a gateway in front of both servers routes by key and checkout prefix and fails closed; the checkout page, its assets and preflights carry no credential and are the same on both, so they come from the sandbox while live is down (`services/recievr-api/src/gateway.ts`); test checkouts show a Test mode banner |
| Checkout page | `apps/recievr-checkout` | Done; demo mode and live mode; 11 browser tests in CI |
| Drop-in embed for any site | `packages/recievr-js` | Done |
| Public site | `apps/recievr-site` | Done: static, no third-party scripts, strict policy, 3 KB of script; sky and grain atmosphere with the checkout's black pill and ink; hero with sign-up into test mode, the route from many coins to one, security bento, test checkout on request, code samples, pricing, questions; `?ref=` kept through sign-up. 9 unit tests (copy rules, networks against the catalog, fee example against the contract's rounding, contrast, no dead links) and 10 browser tests from 320 px up. Sign-up page, terms, privacy and status pages come later |
| Threat model and pen test | `docs/recievr-security.md`, `docs/recievr-pentest.md` | Current |
| Operations: alerts, runbook, backups, drills | `docs/recievr-operations.md` | Current |
| Production: container, deployment, revenue wallet, preflight | `docs/recievr-production.md`, `deploy/` | Current |
| Signer service | shared with Senfive (`services/signer`, Go) | Built: relay, collect, convert and forward with its own checks, keys in an encrypted seed store and a cloud key service, passkey approvals for held payouts (Approvals in the dashboard), alerts and metrics. Its checks match this repo's byte for byte through shared test vectors. Not yet run against real networks with real keys |
| Router contract (wallet payments) | `contracts/recievr-router` | Not built: spec below; ships only after an external audit. Until then the checkout offers sending to an address only |
| Billing plans | `Engine.createPlan`, `Engine.runBilling`, `services/recievr-api/src/billing.ts`, `apps/recievr-app/src/plans.tsx` | Built: an invoice emailed to one customer every week or month, as a one-time link numbered in order. The one server that runs timed jobs checks every 5 minutes. Each invoice is claimed under its number before it is made, so it is never sent twice, and a run that stopped partway finishes with the same link. Paid or overdue is read from the invoice's own checkouts. Webhooks: `billing.invoice_sent`, `billing.invoice_paid`, `billing.invoice_overdue`. A late run sends one invoice, not one per missed period. Monthly plans keep their day, or use the month's last day when it is shorter |
| Sale pages and shop profile | `packages/recievr-engine/src/offers.ts`, `services/recievr-api/src/sale-page.ts`, `apps/recievr-app/src/{pictures,shop-profile,links}.tsx` | Built: a payment link can open on a page with up to 4 photos, a description, the shop's logo and accounts, and an optional delivery form. Looking at it starts no checkout. Pictures are JPEG only, rebuilt on the server without location, camera or comments, and public only while a live page uses them. Delivery details are sealed with the payment, shown to the business only once it's paid, never in a webhook or on the checkout, and deleted if nobody pays in time. A business that sells from links needs no website or webhook (`useCase: "sales"`) |
| Paying with local money | `packages/recievr-contracts/contracts/RecievrLocal.sol`, `packages/recievr-chain/src/local.ts`, `packages/recievr-local`; design and rules in `docs/recievr-local.md` | Core built and tested against the real contract on a local chain. Not deployed, not audited, not connected to the API, checkout or dashboard. Every country is off |
| Point of sale (the till) | `apps/recievr-app/src/till.tsx`, `Engine.tillCheckout`, `/app/api/orgs/:org/projects/:id/till` | Built: a keypad, then a code to scan on the shop's screen, followed until paid. Runs on the team member's signed-in session, so no key is kept in the shop. A Cashier role can take sales and look, and change nothing else. 30 sales per 10 minutes per project |
| Native-coin deposit watcher (ETH, BNB, POL, AVAX) | `packages/recievr-chain/src/native-watcher.ts`, signer convert from a deposit | Built: reads each open deposit address's balance, finds the block by halving, the sender from the block or a trace, and counts only when a second provider shows the same change. A payment whose sender can't be found is held for a person. On with `RECIEVR_NATIVE_COINS` (default) and `RECIEVR_PRIVATE_WATCH=0` |
| Bitcoin | `packages/recievr-chain/src/utxo-watcher.ts`, `Engine.quoteSameCoin`, `startSweep`, `finishSweep`; signer `POST /v1/sweep` (`services/signer/internal/utxo`); dashboard `coin-payout.tsx` | Built: a fresh native SegWit address per checkout from the signer's Bitcoin xpub, priced from two agreeing sources, $20 or more. A payment counts only when two data services report it in the same block, at the network's depth; a sender we can't name holds it for a person. Paid out in Bitcoin, not converted: one transaction pays the business's Bitcoin address and Recievr's fee. The address is fixed when the checkout starts and waits 24 hours after it is set. The signer checks every output itself on its own two services, pays the fee only to its configured address, caps the network fee, never makes a replaceable transaction, and holds first payouts to a new address for a passkey. On with `RECIEVR_BITCOIN_ESPLORA`, `RECIEVR_XPUB_BITCOIN`, `RECIEVR_HOT_BITCOIN` and `RECIEVR_PRIVATE_WATCH=0` |
| USDC and USDT on Solana | `packages/recievr-chain/src/solana.ts`, `Engine.startDirect`; what the signer must do: `docs/recievr-solana-signer.md` | Recievr's side built and tested against a pretend network and signer; off. The signer's two calls are not built, so it can't take money yet. Not run on a real Solana network |
| Tron and Litecoin deposit watchers | `services/chain-watcher`; design in `docs/recievr-networks.md` | Not built. Nothing gives out an address on them: the engine refuses a deposit quote on any network not in `RECEIVING_CHAINS` and the server's watched list, whatever the client asks for; the checkout, dashboard network picker and site list only `RECEIVING_CHAINS` |

**Coverage:** 13 networks (Ethereum, Arbitrum, Base, Optimism, Polygon, BNB Chain, Avalanche, Unichain, Tron, Solana, Bitcoin, Litecoin, Dogecoin) and 149 coins and tokens. Every contract address is cross-checked in tests against a pinned public token list; the one exception (USDT on Tron) is marked. Merchants can be paid in USDC or USDT on 9 networks. To add a token, add its symbol in `packages/recievr-core/scripts/gen-tokens.mjs` and run `pnpm --filter @recievr/core gen:tokens`.

Run it locally:

```sh
pnpm install
pnpm --filter @recievr/checkout dev          # demo mode: http://localhost:5173, demo store at /demo-store.html
pnpm --filter @recievr/api dev               # live API on :8787
pnpm recievr projects add --name ... --domain ... --webhook ... --origin ... --settle arbitrum:USDC:0x...
pnpm --filter @recievr/checkout e2e          # browser tests
pnpm --filter @recievr/chain test:live       # live on-chain checks (needs node access)
pnpm test                                    # every test suite
```

With the API running, onboard a merchant with `POST /v1/merchants` (header `x-admin-token`), create a session with its API key, and open the returned `checkout_url` while the checkout dev server runs: the checkout then uses the live API and live on-chain prices. Development runs on an in-process database, the public test keys (never fund them) and a signer that refuses everything. Production refuses to start without `DATABASE_URL`, xpubs, the signer and a 32-character pepper; see `services/recievr-api/.env.example`.

### How it runs

- **Prices** come from the chain itself: Chainlink oracles on Ethereum, Arbitrum and Base, plus live Uniswap pool quotes. Every oracle proves its identity on chain at startup. A price needs two agreeing sources within 1.5%; only tokens that can be priced that way are offered.
- **Conversions** are quoted from live pools (one hop or two through ETH) and checked against the oracle; a pool far above the oracle is treated as manipulated. Other chains are priced from the oracles less a 0.4% margin.
- **Receiving**: each payment gets a fresh address derived from an xpub (the server never holds a private key). A watcher reads token transfers into those addresses from the chain, with depth, reorg and receipt checks, and the engine decides what each one means.
- **Sending**: payouts go only to pre-added, 24-hour-locked destinations, from a balance credited only by confirmed top-ups, reserved atomically, capped, with a separate approval key above $1,000. The signer sends; the chain confirms.
- **Operations**: two node providers per chain must agree before money counts; one server at a time runs the timed jobs; owners get alerts by email; backups are encrypted and restore is tested. See `recievr-operations.md`.
- **State** lives in Postgres with optimistic locking per payment and a transactional webhook outbox, so several API instances can run side by side.

### What the customer sees

Every action gets a visible response: a toast for each milestone (price received, price refreshed with old and new amounts, wallet approval needed, payment detected, halfway, complete), button states that say what is happening ("Opening your wallet...", "Approve in your wallet..."), a live confirmation count with time remaining, an offline banner, and a light haptic tap on phones. Prices refresh on their own when the hold runs out. Coins that can only be sent to an address stay findable from the wallet tab and switch the method automatically.

**Paying from a wallet** follows one step at a time. The customer chooses from the wallets installed in their browser (discovered through the EIP-6963 standard; the last one used is listed first and reconnects without a prompt). Then two checks run in plain sight: is the wallet on the right network, with a one-tap switch if not, and does it hold enough of the token, read from the chain before anything is signed. The pay button only enables when both pass, and says why when it doesn't. A declined request, a missing wallet or a short balance each offer a way forward: try again, pay with another token, or send to an address.

**Copying payment details** is built so mistakes are hard to make. The QR code (marked as the safest way) fills in address and amount. If the customer copies instead, each value has a large copy button, turns green, and echoes back the start and end of what was copied. A paste check lets them paste the address back and confirms it is an exact match, which is how clipboard malware that swaps addresses gets caught. Addresses are shown in groups of four in a monospace font where 0 and O, 1, l and I can't be confused. The amount box shows exactly what goes on the clipboard, with a note about exchange withdrawal fees so the full amount arrives.

**Colour hierarchy.** Every colour has one job, so a customer can trust what it means:

| Colour | Means | Used for |
| --- | --- | --- |
| Neutrals | Structure | Canvas, surfaces, borders; three text levels (read first, supporting, labels) |
| Black (Senfive glossy pill) | Act | The one primary action on a screen |
| Ink (accent) | Where you are, where value moves | Selected filters, step numbers, focus, the route, the price-hold ring, links. Drawn in ink and greys at weights below the pay button. Recievr has no brand hue |
| Green | Done, verified, matched | Settled route, verified domain, copied, exact match |
| Amber | Needs attention, still fixable | Wrong network, low balance, network warnings |
| Red | Stop | Pasted address doesn't match |
| Sky (public site only) | Atmosphere | Hero and closing panels with a fine grain, and one soft word per headline. Never an action, a status or anything inside the checkout |

Every text pair meets WCAG AA in light and dark; `apps/recievr-checkout/test/contrast.test.ts` reads the tokens from the stylesheet and fails the build if one drops below.

**Responsive template.** One layout, decided by the checkout's own width (container queries), so it behaves the same as a full page or inside a store's iframe:

| Width | Layout |
| --- | --- |
| Under 400px | Compact: tighter spacing, smaller figures, method labels without icons |
| 400 to 759px | One column: summary (amount, route, price) above the actions |
| 760px and up | Two columns: summary pane beside the action pane |

On phones the page runs edge to edge, the merchant bar sticks to the top and the main button docks to the bottom within thumb reach. Touch screens get larger targets. Checked at 320, 390, 768, 1280 and 1440 pixels wide: no sideways scrolling, and the pay button is always on screen.

**Type:** Sora for money and headings, Inter for interface text, JetBrains Mono for addresses, amounts to copy and hashes. All three are bundled with the app (open licences), never fetched from a font service at runtime.

The money button uses the same glossy black pill as the Senfive platform.

### Design

Recievr's look is its own. We studied good payment screens for what makes them work, not for how they look:

- **One dominant number** per screen: the amount due, then what you send, then what was paid.
- **The whole cost before money moves:** rate, price buffer, network fee and how long the price holds, all on one screen.
- **One primary action**, named exactly ("Pay 0.0431 ETH", not "Continue").
- **A clear moment of closure**, so the customer knows they are done and has a record to keep.

The signature element is the **route**: what you send at the top, what the merchant receives at the bottom, joined by the Recievr merge mark, because many coins converging into one payout is the product. The same route is the preview before paying, fills with confirmations while the network works, and turns green at the merchant once settled. The merchant's name and verified domain stay in the masthead throughout, so the customer always sees who they are paying. The route is drawn in ink. Colour is spent only on status: green means settled, amber needs attention, red means stop.

Screens (demo data): [desktop](recievr/screens/0-desktop.png), [choose a coin](recievr/screens/1-choose.png), [choose a network](recievr/screens/2-network.png), [send to address](recievr/screens/3-send-to-address.png), [confirming](recievr/screens/4-confirming.png), [receipt](recievr/screens/5-receipt.png), [short payment](recievr/screens/6-short-payment.png), [pay from wallet](recievr/screens/7-wallet.png), [dark](recievr/screens/8-dark.png).

### Waiting, confirming and the receipt

While an address is on screen a small listening orb, a rotating status line and an elapsed timer show we are watching the network. Once the payment is seen, the same orb grows a ring that fills one confirmation at a time beside a step list (Sent, Seen, Confirming n of m, Merchant paid). On completion the ring closes, turns green and draws a check; after a short pause the receipt prints in. Reduced motion gets the same states without movement.

The receipt asks one question, "Did you enjoy paying with Recievr?" (five faces, optional comment, once per payment, only after the payment is paid). Ratings feed the satisfaction score on the owner dashboard.

### Customer reports

Every waiting screen and the receipt have "Something wrong? Tell us". The customer picks what happened and can give a transaction ID, the network, a note and an email.

- **Checked automatically.** The transaction ID is looked up on our own nodes, never a third-party explorer. Only transfers in that transaction to this payment's own address are kept, and they go through the same path as the watcher, so every normal check (token, amount, confirmations, sanctions) applies. A report cannot credit anything by itself, cannot claim another order's payment, and the answer never says anything about other addresses or orders.
- **Answers in plain words:** found, already counted, not on the network yet, not sent to this order, wrong coin, wrong network, or "a person will look".
- **Checkout settings per project.** The networks customers may pay on, how long a checkout stays open (15 minutes to a day), an accent colour, and who pays the service fee. When the customer pays it, a checkout asks for the smallest amount that leaves the business its full price after the fee (`withFee`); the session reply carries `amount_cents` and `fee_cents`, and webhooks add `price_cents` and `customer_fee_cents`.
- **Payment links and invoices.** A project makes links for a fixed amount (`createLink`). Opening `https://pay.../l/<id>` makes a checkout and redirects to it; an invoice (`once`) reopens the same checkout until it is paid or runs out. Test links start `plinkt_` so the gateway sends them to the sandbox, and live links never fall back to it. Visits are paced per link and per address, and every checkout counts against the business's limits like any other.
- **Limits by verification level.** A live business is approved at Basic ($1,000 a payment, $5,000 over 30 days). Verified ($10,000 and $50,000) needs the owners' ID and proof of the business; Enhanced is set by hand. The table is `TIERS` in `services/recievr-api/src/accounts.ts`. The level is written to every project of the business (`Merchant.limits`, with `group` listing all of them), and the engine counts the 30 days across the whole group, so more projects never mean more room. A business asks for more from its Business page; an owner sets the level on the owner dashboard with a passkey touch. While a business has no level, the launch limits apply.
- **Guardrails.** Input is validated before any limit is spent. Per payment: 4 reports at once refilling one every 10 minutes, 12 in total, 3 sent to a person, and the same transaction is looked up at most once a minute. Notes and emails have control and direction characters removed and are stored sealed with the rest of the session.
- **A person, when needed.** Anything not settled automatically is flagged (an indexed `attention` column) and listed under Customer reports on the owner dashboard, with what arrived for the payment. Closing one needs a note and is written to the activity log. The merchant gets a `checkout.session.issue_reported` webhook with the report id, category and outcome only, never the customer's words or email.
- **Privacy.** Looking up a reported transaction happens on our nodes so the customer's transaction is not shown to anyone else. The email is used only to reply about that payment.

## Two ways to pay

| | Wallet mode | Deposit mode |
| --- | --- | --- |
| Customer | Connects a wallet and approves one transaction | Sends to a one-time address from any wallet or exchange |
| Who holds funds | Nobody. The router swaps and pays the merchant inside the customer's transaction | Recievr, from arrival until it forwards to the merchant |
| Tokens | Any token that passes the token policy | Verified tokens only (`VERIFIED_TOKENS`) |
| Networks | EVM chains where the router is deployed | EVM chains and Tron |
| Conversion risk | None for the merchant: the router reverts if the merchant would get less than the price | Recievr converts after arrival; price locked for the quote window |
| Paid when | The router's `Paid` event is at confirmation depth | The deposit is at depth and its value covers the price |
| Licensing | Low exposure: no custody | Holding and converting customer funds is money transmission in most places. **Get legal advice before launching this mode.** |

Wallet mode is the default on the checkout. Deposit mode is the fallback for customers paying from an exchange.

## Flow

```
Merchant server ── POST /v1/sessions (secret key, idempotency key) ──► Recievr API
        ◄── checkout_url (contains a one-time client token) ──
Merchant page ── Recievr.open({ url }) ──► checkout iframe
Customer picks a token ──► API quotes it (token policy, route, price buffer)

Wallet mode:   customer's wallet ──► Router.pay(): swap, check minOut, pay merchant, emit Paid
Deposit mode:  customer ──► one-time address ──► watcher sees it ──► signer converts ──► signer forwards

Chain watcher ──► API evaluates (evaluateWalletPayment / evaluateDeposit / evaluateForward)
API ──► signed webhook checkout.session.completed ──► merchant fulfils
```

The merchant fulfils an order **only** from the signed webhook, or by looking the session up from its server. The browser message `completed` updates the screen and nothing else, because a customer can forge it.

## The tunnel: Recievr never holds the money

Two small contracts per EVM chain, in `packages/recievr-contracts`. Neither has an owner, an upgrade path, a pause switch or any way to withdraw. The fee is a constant in the bytecode: **1%** (`FEE_BPS = 100`), rounded down, taken in the same step that pays the merchant. The same constant is `FEE_BPS` in `@recievr/core`, so the quote, the contract and the books always agree.

### Wallet payments: `RecievrRouter`

The customer's own transaction pays the merchant directly.

- `pay(payment)`: the customer pays in the merchant's own token. The router pulls `amount` from the customer straight to the merchant (less the fee) and to the fee address. It never holds anything.
- `payWithSwap(payment, tokenIn, amountIn, path)`: any other coin, or the network's own coin (`tokenIn` zero, sent as value and wrapped). One conversion through the exchange's router, which must return at least `amount` or the whole transaction reverts and the customer keeps their coin. The route must start at `tokenIn` and end at the merchant's token.
- A payment can be made once, keyed on the whole payment (ref, merchant, token, amount). A stranger who copies a ref from a pending transaction can't block it by paying themselves first.
- Reverts after the quote's `deadline`. Approvals the checkout asks for are exact, never unlimited.
- Emits `Paid(ref, payer, merchant, token, merchantAmount, feeAmount)`. Recievr accepts it only from the router it deployed, for the expected merchant, token and amount, at full depth.

`POST /v1/checkout/pay-tx` returns the approvals and the router call for the checkout's live wallet quote, ready for the customer's wallet to sign.

### Address payments: forwarders

A checkout paid by sending to an address gets a one-time **forwarder** address. It is computed ahead of time from the factory, the checkout's ref, the merchant's address and the merchant's token (`forwarderAddress` in `@recievr/chain`). Nothing is deployed until money arrives.

- `RecievrForwarderFactory.flush(intent)`: anyone may call. Deploys the forwarder if needed and sends its whole balance of the merchant's token to the merchant, less the fee.
- `flushSwap(intent, tokenIn, path, minOut)`: only Recievr's relayer or the merchant. Converts the other token on the way, for at least `minOut`. When the relayer sends it, the contract also requires at least the coin's **market value less its allowance**, read from Chainlink feeds fixed when the factory was deployed. Each coin's allowance is set with its feed: 0.5% for dollar coins, 1% for ETH, 1.5% for ARB, and never more than 2% (a pair takes the looser of its two coins) (and refuses while the network's sequencer is down or just restarted, or a price is older than its limit). So even a stolen relayer key can't sell a customer's coin cheaply through a route it controls. A coin with no feed can't be converted by the relayer; the merchant can convert it at a price they choose, or take it as it is.
- `rescue(intent, token)`: only the merchant. Takes a token with no conversion route as it is, less the fee. It can only go to the merchant.
- The forwarder only passes tokens on. A checkout paying in a network's own coin uses an ordinary address instead.

A merchant address still in its 24-hour change wait is never baked into a forwarder; that checkout uses the ordinary path. Settlement to another chain also uses the ordinary path.

### How the server settles a tunnel payment

1. The deposit to the forwarder is final (`paid`).
2. The engine asks the signer's relayer to push it on (`signer.flush`, key `flush:<session id>`). The relayer key pays only the network fee and holds nothing.
3. The session settles only on transfers **out of this checkout's forwarder, to the merchant, in our own push transaction**, that succeeded, are on the canonical chain and are deep enough. Then `payout.settled` is sent with `"direct": true`.

### The signer's relay endpoint

`POST /v1/relay`, HMAC-signed like the others: `{ idempotencyKey, chain, intent, tokenIn, amountIn, minOut, tx }`. The signer must decode `tx` and refuse unless it is a call to the configured factory's `flush` or `flushSwap` for exactly this `intent` and `minOut`, with no value.

### Configuration

`RECIEVR_ROUTER_<CHAIN>` and `RECIEVR_TUNNEL_FACTORY_<CHAIN>`. Leave both empty until the contracts have had an external audit and are deployed. Without them every payment uses the earlier custodial path.

## Security model

The full threat model, with real incidents and sources, is in [`recievr-security.md`](recievr-security.md). In brief:

**Keys and funds**
- The API holds no private keys. Deposit addresses come from an xpub, as in Senfive's crypto design.
- The signer service is the only thing that moves funds, for Recievr and Senfive alike. It enforces its own policy: forwards only to a merchant's locked settlement address, caps per transaction and per day, a second approval above a threshold. A compromised API can ask, but it can't exceed the policy.
- A merchant's settlement address must pass a checksum (EIP-55 or base58check). It is confirmed by email and two-factor, then locked for 24 hours before it can receive funds (`SETTLEMENT_LOCK_MS`). The lock covers every path: no forwarder is made for it, and wallet payments (which pay it directly in the customer's transaction) are refused until it ends. Address payments are held meanwhile.
- **Signer requirement, collecting from deposit addresses.** A payment to an ordinary deposit address sits on that address until the signer moves it. Each conversion request names `source: {address, index}`; the signer derives the key at `index` under the deposit branch, checks it gives `address`, and signs only from there. A payment already in the settlement coin needs the same step (a plain move from `source` to the company wallet, `signer.collect`) before it can be forwarded, and the forward waits until that move is confirmed. Deposit addresses hold tokens but no gas: the signer funds the exact gas for each collect from the hot wallet first.

**The books**
- Every movement of a merchant balance is a journal in an append-only ledger. The database refuses edits, each row is chained to the last by a keyed hash, and balances are a cache rebuilt and compared every 10 minutes, along with on-chain holdings at a settled block. Any difference, a used decoy key or one owner pauses all money going out; two owners lift the pause. Details in [`recievr-security.md`](recievr-security.md) section 8; operator commands: `recievr migrate`, `recievr ledger verify | head | open`, `recievr decoy-key new`.

**Deciding a payment is real**
- Only chain events count: a log at confirmation depth on a canonical block. A status flag, a venue callback or an "I've paid" button is never enough.
- Events are deduplicated by transaction hash and log index, so a watcher replay can't double count.
- A reorg that removes a counted payment is reported (`reorged`), not silently kept.
- A forward counts as settled only when the transaction the signer broadcast, sent from that company's own wallet (or the shared hot wallet for balance payouts), lands at depth. Any other transfer to the merchant doesn't count.
- Senders are screened against sanctions lists. Flagged funds are held for review and never credited.

**Tokens**
- Fee-on-transfer, rebasing and blocklisted tokens are refused. An unverified token needs at least $250,000 of liquidity, 50 times the payment, and two price sources that agree (`assessToken`).
- A stablecoin further than 0.5% from $1 is not valued at par.
- Tokens outside the verified list that land at a deposit address are set aside, never converted automatically.
- The catalog is checked against a pinned public token list in tests. USDT on Arbitrum and on Tron are not in that list, so only their checksums have been verified. Confirm both with the issuer before launch.

**API and embedding**
- API keys: `rcsk_` secret and `rcpk_` publishable, `live` and `test`. Stored as an HMAC under a server pepper, shown once, revocable.
- Restricted keys (`rcrk_live_…`, `rcrk_test_…`) carry only the scopes they were given: `sessions:write`, `sessions:read`, `payouts:read`, `payouts:write`. Anything else gets 403. Up to 20 live per project; made and revoked from the dashboard with a fresh passkey touch. Approving payouts and the approval key are main key only. A storefront that only starts checkouts should hold a `sessions:write` key, so a leak there can't read orders or move money.
- Project alerts: a webhook goes out the moment something opens a new way for money to leave. `project.payout_address_changed` (old and new address, `usable_from`), `project.payout_destination_added`, `project.api_key_created`, `project.api_key_revoked`. Combined with the 24-hour address wait, the owner has a day to react to a change they didn't make. Keys themselves are never sent.
- Writes take an idempotency key. The same key with a different body is refused.
- Webhooks: `Recievr-Signature: t=…,v1=…`, HMAC-SHA256 over `t.body`. A 5-minute replay window. Several secrets can be active at once for rotation.
- Checkout links carry a random token; only its hash is stored.
- Hosted checkout headers: `Content-Security-Policy: default-src 'self'; script-src 'self'; connect-src 'self' <api>; img-src 'self' data:; style-src 'self'; frame-ancestors <merchant origins>` (`frameAncestors()`), plus HSTS and `Referrer-Policy: strict-origin`.
- The embed opens a sandboxed iframe without top navigation. It accepts messages only from the checkout origin and its own frame, parsed strictly (`parseEmbedMessage`). The checkout posts only to the merchant's origin, never `*`.

## Merchant API

Server to server, `Authorization: Bearer rcsk_...`. Writes take an `Idempotency-Key` header. Calls from a browser are refused.

| Call | Purpose |
| --- | --- |
| `POST /v1/sessions` | `amount_cents`, `reference`, optional `customer` (`id`, `email`, `name`) for the Customers page. Returns `id`, `checkout_url`, `client_token`, `expires_at` |
| `GET /v1/sessions/:id` | State, amount, what it was paid with, the payment transaction |
| `POST /v1/payout-destinations` | Add a payout address (`chain`, `symbol`, `address`, `label`). Usable after 24 hours |
| `GET /v1/payout-destinations` | List them, with when each becomes usable |
| `POST /v1/top-up-addresses` | An address to fund the payout balance on a chain |
| `GET /v1/balance` | Available and reserved, per asset |
| `POST /v1/approval-key` | The separate key that approves large payouts. Shown once |
| `POST /v1/payouts` | `destination_id`, `amount` (decimal string), `reference` |
| `GET /v1/payouts/:id` | Status: `pending_approval`, `queued`, `sent`, `confirmed`, `failed`, `cancelled` |
| `POST /v1/payouts/:id/approve` | With header `x-approval-key` |
| `POST /v1/payouts/:id/cancel` | Before it is sent; the amount returns to the balance |
| Webhooks | `checkout.session.payment_detected`, `.completed`, `.expired`, `.underpaid` (with `shortfall_cents`), `.held`, `.refund_due`, `.refunded` (a refund the business sent, checked on the network), `payout.settled`, `payout.sent`, `payout.failed`, `balance.credited`, and the `project.*` alerts above. Signed (`Recievr-Signature`); de-duplicate on `recievr-event-id` |

The hosted checkout uses `GET /v1/checkout`, `POST /v1/checkout/quote` and `GET /v1/checkout/status` with its `x-checkout-token`, and the API serves the page itself at `/pay` with a strict CSP and `frame-ancestors` set to the merchant's registered sites.

Amounts are integer cents in the API and integer base units on chain. Floats never carry money.

## Self-advertising and referrals

Set `RECIEVR_SITE_URL` (https only, production `https://recievr.com`) and every hosted checkout footer links the Recievr mark to `<site>/?ref=<CODE>`, where the code belongs to the shop (8 characters, derived from the project id under the server pepper, so it can't be guessed or enumerated). The link opens in a new tab with `noopener noreferrer`; customers paying are never sent away mid-payment. A new project registered with `referral_code` is tied to the referrer for `referralMonths` (12), and the referrer earns `referralShareBps` (20%) of Recievr's fee on that project's settled payments. `GET /admin/api/projects/:id/referrals` reports it. Payouts of referral earnings are a separate, manual decision: nothing is moved automatically, and earnings count only settled payments confirmed on chain. Unset the variable and no link is shown.

## Phases

1. **Done:** receiving on EVM chains (send to address) with live on-chain prices; payouts; the API, persistence, checkout and embed; pen test.
2. **Next, before real money:** running the signer (built, shared with Senfive) on its own machine with real keys and a test payout on each network; the router contract and its external audit, which turns on paying from a wallet; a commercial sanctions-screening provider; a shared rate limiter for several API instances; the merchant dashboard.
3. **Then:** the signer's Solana calls, then Tron and Litecoin watchers (Bitcoin and native coins are done); treasury conversion and cross-chain rebalancing; refunds (done: recorded and checked on the network); a WooCommerce plugin is in plugins/woocommerce; more store plugins. Deposit mode in production waits for the licensing decision below.

## Open decisions


- **Licensing for deposit mode.** It depends on where Recievr is incorporated. Deposit mode stays off in production until this is settled.
- **Fee.** Set: 1% of the settlement amount, fixed in the contracts and in `FEE_BPS`. A payment Recievr pays out itself (deposit mode) pays at least 25 cents (`FEE_MIN_CENTS`, `RECIEVR_FEE_MIN_CENTS`); contract payments pay the flat 1%. In deposit mode it also covers stablecoin-to-stablecoin conversion, since customers are quoted at par.
- **Conversion venues** for the router allowlist and the signer.
- **Who absorbs conversion loss** in deposit mode when a volatile token arrives after its quote expires. Today it is converted at market and the session is decided on the result (`pending_conversion`).
- **Separate repo.** Recievr lives here for now. Move it out if it gets its own team or release cycle.

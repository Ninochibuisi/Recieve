# Recievr at scale: sandbox, accounts, protection, landing page and what comes next

December 2026. A design plan for the pieces Recievr doesn't have yet. It's written against the code as it stands, and nothing here is built until it says so. The evidence behind each choice (case studies, standards, sources) is in [`recievr-research.md`](recievr-research.md); the plan was revised after that research. It follows the rules in `AGENTS.md`: the signer is the only thing that moves money, no private keys in the API, integer amounts, and passkey-only sign-in for the owner dashboard.

## 1. Where things stand

| Area | Today | Gap |
| --- | --- | --- |
| Test mode | Keys already carry `live` or `test`, and every event carries `livemode`. But `livemode` belongs to the **whole server** (`main.ts` sets it from `cfg.production`), so test keys only exist on a non-production server running a local database. | There's no hosted sandbox a merchant can use next to their live account. |
| Sign-in | The owner dashboard uses passkeys, an authenticator app and recovery codes, with a fresh passkey touch for money. | Merchants can't sign up. There are no team members or roles, and no recovery path that works at scale. |
| Abuse limits | Token buckets (`recievr-core/src/ratelimit.ts`) kept in memory on each server. | They aren't shared across servers, and they have three weaknesses (see 4.1). |
| Landing page | The checkout footer already links to `RECIEVR_SITE_URL` with `?ref=`. | There's no site at that address. |
| Balances | `recievr_balances` holds one mutable row per merchant and asset, guarded by checks. | That's fine for payouts. A wallet or a swap desk needs a double-entry ledger (section 6.1). |

## 2. Sandbox

**Goal.** A developer signs up and has a working test checkout within minutes, on the real API hostname, with no real money and no way for test activity to touch live money.

### 2.1 Shape

- **One public hostname, two separate stacks.** `api.recievr.com` sends each request to the live stack or the test stack based on the key prefix (`rcsk_test_`, `rcpk_test_`, `rcrk_test_`) or the checkout token. The two stacks run as separate processes with separate databases, peppers, xpubs, signers and webhook secrets. A bug in the test stack therefore can't reach a live row, key or wallet, because the test stack has none.
- **The router is tiny and decides once.** It looks at the prefix and nothing else, and it fails closed: an unknown prefix gets a 401 from the router itself. The engines already refuse keys from the other environment, because `KEY_RE` checks the environment and each stack only knows its own pepper.
- **Settings are never shared.** Stripe moved from a shared "test mode" to isolated sandboxes because test-mode changes could reach live. A sandbox copies the live settings once, when asked, and never stays linked.
- **Several sandboxes per account** (start with 3), each named and deletable.
- **Sandbox access is its own role.** A developer or contractor can be invited to a sandbox without seeing any live data.
- **The dashboard has a test mode switch.** It sets which stack the dashboard reads from, and a persistent banner says "Test mode. No real money moves." The banner uses ink and greys from the colour table, never green, so test results can't be mistaken for real settlements.

### 2.2 Networks and coins in test

- Add testnets to the catalog (`packages/recievr-core/src/catalog.ts`), each marked `testnet: true`: Ethereum Sepolia, Arbitrum Sepolia, Base Sepolia, and later the Tron and Solana test networks. Settlement in test uses the issuers' testnet USDC.
- The catalog lookup enforces the split. The live stack refuses any chain marked `testnet`, and the test stack refuses every chain that isn't. This rule lives in the catalog and nowhere else.
- The test stack gets its own testnet signer, with throwaway keys on a separate machine. It runs the signer's normal checks so developers see real refusals. It never shares a seed, a key-service key or a config file with the live signer.

### 2.3 Simulated payments, so no faucet is needed

`POST /v1/test/sessions/:id/simulate` with `outcome`: `paid`, `underpaid`, `overpaid`, `expired`, `reorged`, `held`, `wrong_token`.

- The endpoint exists only in the test stack's code path. The live stack doesn't register the route, so it returns 404 there. A test proves this.
- A simulation doesn't set a status. It feeds a made-up chain event into the same `evaluateDeposit` / `evaluateWalletPayment` path through a `SimulatedChain` watcher port. So simulations go through the same rules as real payments, and they also test the merchant's webhook handling.
- **Test clocks:** `POST /v1/test/clock/advance` moves one project's clock forward, so expiry and the 24-hour address wait can be tried in seconds. This is possible because the engine already takes `now` from its ports.

### 2.4 Limits in the sandbox

Free test accounts attract abuse: free webhooks to other people's servers, free on-chain lookups, spam projects.

- Unverified accounts have no keys. After email verification, an account can create test keys only, with quotas: 1,000 sessions a day, 100 simulations an hour, 10 webhooks a second.
- The test stack calls webhooks only on public HTTPS addresses (`checkWebhookUrl` already blocks private ranges). In test, it also stops calling an endpoint after 3 days of failures.

## 3. Merchant accounts and sign-in

**Decision to confirm: no passwords for merchants either.** Passkeys can't be phished, can't be reused from another site's leak, and can't be guessed. That removes credential stuffing, which is most of the "spam login" problem, without making anyone wait. They also remove the costly password-hashing step, which an attacker can otherwise use to tie up server CPU.

### 3.1 Sign-up

1. Enter an email. (The email code only proves the address. **An email code alone never adds a passkey**, per FIDO guidance, because email is phishable.) The response is always "Check your inbox", so nobody can learn which emails have accounts. We send a 6-digit code that lasts 10 minutes and allows 5 tries, and we store it as a keyed hash.
2. Enter the code, then create a passkey on this device. The prompt asks for a second device or a security key straight away. NIST SP 800-63B-4 requires allowing several, and it is the best way to avoid ever needing recovery.
3. Show 10 recovery codes once, and offer an authenticator app as an optional backup.
4. The account opens in test mode only. Live mode unlocks after business verification (KYB) and the legal review in `recievr-launch-readiness.md` item 7.

### 3.2 Sessions

- A `__Host-` cookie, `HttpOnly`, `Secure`, `SameSite=Strict`, holding a random token whose keyed hash is stored. Sessions end after 30 idle minutes or 12 hours, matching the owner dashboard.
- **Device-bound sessions** where the browser supports them (Chrome on Windows since 2026): cookies last 10 minutes and are renewed only by a key that never leaves the device, so a stolen cookie (how DMM Bitcoin was robbed) dies in minutes. Other browsers keep the cookie rules above.
- Sessions move from in-memory to a shared store (Postgres or Redis), so any server can check them and a revoke takes effect everywhere at once.
- A **fresh passkey touch** is needed for anything about keys, money or where money goes. This is the same rule and the same code as `OwnerAuth.useProof`.
- The dashboard has a list of active sessions with "sign out everywhere". A sign-in from a new device sends an email.

### 3.3 Teams and roles

| Role | Can |
| --- | --- |
| Owner | Everything, including deleting the account and changing roles |
| Admin | Projects, keys, webhooks, payout addresses |
| Developer | Test mode in full; read-only access to live data |
| Finance | Payouts and reports. Can't change keys or addresses |
| Viewer | Read only |

**Two people for big moves.** Above the approval threshold, the person who creates a payout can't approve it. The same applies to a new payout address. An attacker who takes over one account still can't move money alone.

### 3.4 Recovery, the usual takeover path

Lost every device? Recovery needs a recovery code plus the email code. It then waits **72 hours**, and every owner and admin gets an alert during that time, with a one-tap "this wasn't me" to cancel. During the wait the account can't change keys, addresses or payouts. That's slow on purpose: a hijacker usually needs speed, and a real owner can wait 72 hours. An optional **recovery contact** (another team member confirming with their own passkey) skips the wait; NIST lists this as an accepted method.

**Support staff can never recover an account, add a sign-in method or change a payout address.** Support tools show only what a ticket needs, and every lookup is logged with a reason. Bribed support agents cost Coinbase an estimated $180M to $400M in 2025.

## 4. Stopping spam sign-ins without slowing sign-in

### 4.1 Findings in the code (all three fixed in build milestone M1)

1. **Anyone can lock the owner out** (`services/recievr-api/src/owner.ts:268`). Twenty failed sign-ins from anywhere lock sign-in for everyone for 15 minutes. A script can do that every 15 minutes indefinitely. Passkeys can't be guessed, so this lock adds almost nothing. OWASP names lockouts that attackers can trigger as a denial-of-service risk. **Fix:** remove the global lock. Replace it with escalating per-source delays (1 s, 2 s, 4 s, up to 15 minutes), applied to the source and never to the account.
2. **The IP limiter can be reset** (`services/recievr-api/src/server.ts:166`). Once 50,000 addresses are tracked the map is cleared, which wipes every bucket, including the attacker's. Anyone with an IPv6 block can fill it in seconds. **Fix:** a bounded LRU that evicts the oldest entries, or the shared store from 4.2.
3. **IPv6 addresses are counted one by one.** A single home connection usually has 2^64 IPv6 addresses. **Fix:** count IPv6 at /64, /56 and /48 in parallel, each wider level with a looser limit. A study of real traffic (IMC 2020) found /64 the right unit, and /56 closest to how a single IPv4 address behaves for attackers.

### 4.2 Layers, cheapest first

A request has to pass each layer before it reaches the next, more expensive one. A normal user passes every layer in about a millisecond and never sees a challenge.

| Layer | What it does | Cost per request |
| --- | --- | --- |
| 1. Edge (CDN and firewall) | Per-IP and per-network limits; blocks known bad networks; refuses malformed TLS and HTTP | 0 ms at our servers |
| 2. Shape check | Fastify schemas already reject oversized or malformed bodies before any lookup | Microseconds |
| 3. Shared token buckets | The existing `take()` from `ratelimit.ts`, run as one atomic script in a shared Redis, keyed by IP or /64, by network, by hashed email and globally. If Redis is down, each server falls back to its own stricter in-memory limit; it never falls back to no limit | Under 1 ms |
| 4. Adaptive proof of work | Only when a key's failure rate rises: the browser solves a small self-hosted puzzle (about 0.3 s on a phone, harder as abuse grows). No third-party script, no image puzzles, nothing sent to another company. It adds cost to bulk attempts; it is not a wall (OWASP: puzzles get solved). Handing out puzzles has its own rate limit, so that step can't be flooded | 0 for normal users |
| 5. Database lookup and passkey check | One indexed lookup and one signature check. No password hashing to abuse | A few ms |

### 4.3 Data structures that spot attacks cheaply

- **Token buckets** (built): limits that allow short bursts but cap the sustained rate.
- **HyperLogLog, distinct accounts per source.** Credential stuffing looks like one network trying many different emails. Redis `PFADD` and `PFCOUNT` count the distinct emails per /64 network in 12 KB of memory, however many there are. More than 10 distinct emails in an hour from one network triggers the challenge for that network.
- **Count-min sketch, heaviest sources.** This finds the networks and email domains sending the most failures without storing every one, so the edge can block them first.
- **Bloom filter, known-bad lists.** Disposable email domains, Tor exits for sign-up only (not for payments), and leaked-key fingerprints. Each check is one quick membership test, and the list's memory stays fixed however big it grows.
- **Tell the edge.** When the shared limiter sees an attack, it pushes a tighter rule for that network to the CDN, so later attempts never reach our servers.
- **Penalise the source, not the account.** Limits apply to where attempts come from. An attacker who targets your email can't lock you out. At worst they trigger a puzzle for themselves.

### 4.4 Email bombing and fake sign-ups

- Sign-up codes: at most 3 per email per hour and 20 per network per hour. The same "check your inbox" reply is sent either way.
- Disposable domains are refused at sign-up (Bloom filter above).
- Nothing costly is created before the email is verified: no project, no keys, no xpub index.

## 5. Protection, and what happens if we are breached

The threat model (`recievr-security.md`) already covers attacks on payments. This section assumes something gets in and limits what it can do.

### 5.1 Limit the damage

- **Emergency stop for outgoing money.** The signer gets a `paused` switch. Any one owner can turn it on, with one passkey touch or a signed call from an alert. Turning it off needs two owners. Incoming payments keep being recorded while it's on, and nothing goes out.
- **Decoy keys.** Plant fake API keys and a fake owner row in the database and in backups. Any use of one means a leak, so it triggers the emergency stop and pages the owners.
- **Least privilege at the database.** The API, the watchers and the admin server each get their own database role, allowed only the tables and statements they need. The audit log is append-only for every role.
- **Tamper-evident audit log.** Each entry carries the hash of the one before it, and the chain is copied hourly to separate write-once storage. Someone who gets into the database can't quietly rewrite history.
- **Outbound allowlist.** API servers can reach only their node providers, the signer, the email API and merchants' webhook addresses (through a separate webhook sender). That blocks data theft and server-side request forgery.
- **Admin on its own path.** The owner and merchant dashboards run on their own hostname with stricter edge rules, and the owner dashboard can only be reached through a private network.

### 5.2 What the signer refuses, whatever any screen says

Every large loss in the research (Bybit, Radiant, WazirX, Drift, DMM Bitcoin) came from someone approving a transaction that wasn't what their screen or session said. So the signer:

- Decodes and simulates every transaction itself, independent of whatever asked for it. It never trusts a description sent with the request.
- Refuses contract upgrades, owner changes and token approvals, and any transaction that stays valid for more than a few minutes. Solana durable-nonce transactions, which let Drift's attackers pre-sign and wait weeks, are refused outright.
- For treasury and any future stablecoin contract: a multisig of at least 3 of 5 on separate devices, never a small fraction of many (Radiant was 3 of 11), plus a 48-hour timelock on every admin change.
- Uses audited libraries for key derivation and signing, with tests for nonce reuse and weak randomness (Upbit's audit found a flaw that could reveal keys).

### 5.3 People: most breaches start here

- Nobody runs code from a recruiter, a "technical test" or a stranger's repository on a work device (DMM Bitcoin, Radiant, CoinsPaid). Work devices are managed and separate.
- FIDO security keys for every staff account, including GitHub, npm, the cloud and email. No text-message or app codes. The chalk maintainer was phished through a fake "update your 2FA" email.
- Phishing and social engineering drills every quarter, including fake recruiter approaches. Drift's attackers built trust for six months.

### 5.4 Supply chain, the Bybit and npm lessons

- Pin dependencies with the lockfile and integrity hashes (already done). Install with scripts turned off (the Shai-Hulud worm spread through install scripts), and check build provenance in CI.
- Wait 7 days before taking a new version of any dependency, unless it fixes a security problem. Most hijacked releases are caught within hours or days (chalk and debug were pulled the same day).
- Publish `@recievr/*` packages only through trusted publishing from CI. No long-lived publish tokens exist anywhere.
- Keep the checkout's address paste-check (built). It catches exactly what the chalk clipper did: swapping an address in the browser.
- Dashboards and the site get the same strict CSP as the checkout, with no third-party scripts. Every bundle file carries an integrity hash.
- Releases need two people: one writes the change, a second approves it. Only CI deploys, from protected branches. No laptop holds deploy rights.

### 5.5 Detection and response

- Alerts on: signer refusals, payouts above normal, new payout addresses, a sign-in spike, a watcher falling behind, use of a decoy key, and gaps in the audit hash chain.
- A written runbook: who can pause, how to rotate the pepper, webhook secrets and API keys, and how to tell merchants. Practise it every quarter.
- A public bug bounty after the contract audit (`recievr-launch-readiness.md` item 2).

## 6. Built today so future products are possible

The plans are a swap gateway, a small custodial wallet, meme coin support and a Recievr stablecoin. Each one puts far more money at risk than checkout does, and each needs the same five foundations. Build those first. They also strengthen checkout now.

### 6.1 Foundations

1. **A double-entry ledger.** Every movement of value is a journal entry with lines that add up to zero. The database itself refuses `UPDATE` and `DELETE` on journal tables, and mistakes are fixed with reversing entries. Balances are calculated from it. The ledger is checked against the chain continuously, for each range of blocks, and any difference stops outgoing money. Today's `recievr_balances` becomes a cache of the ledger. A custodial wallet can't run safely without this.
2. **A signer policy that isn't tied to one asset.** Today's rules (allowlists, caps, approvals, never signing twice) become a policy language the signer reads, such as "asset X, at most N per day, to destinations in group G, two approvals above T". New products then add policy entries, not new signing code.
3. **The sandbox (section 2).** Every new product launches in test mode first. The sandbox also works as the staging environment.
4. **Organisations, roles and the two-person rule (section 3).** A wallet's withdrawal limits, a swap desk's trading permissions and stablecoin minting rights all sit on top of this.
5. **Ports for compliance.** Identity checks for people and businesses, sanctions screening (one exists), and the Travel Rule. Each is an interface with a real provider behind it, so a new product plugs in the same checks.

### 6.2 Swap gateway

- **Start non-custodial.** The customer's wallet signs, and the swap pays out in the same transaction, which is the `RecievrRouter` pattern again. The pricing parts already exist: on-chain quotes, oracle cross-checks and refusing manipulated pools.
- Needed: a venue-adapter interface, intent-based venues first and private routing second so others can't front-run swaps (neither is complete: a private route may have leaked around a $50M swap in March 2026, so the minimum output stays the real protection), slippage limits taken from the oracle allowances the forwarders already use, and its own audit.
- Legal: running swaps for other people can make Recievr a broker or exchange. Get advice before launch.

### 6.3 Small custodial wallet

- MPC for the hot tier (key shares can be rotated without moving funds), on-chain multisig with a timelock for cold, and the signer policy (5.2) in front of both.
- Hot, warm and cold tiers. The hot wallet holds at most a few days of normal withdrawals (start at 2% of holdings). Cold storage needs several signers on separate devices (see Bybit in `recievr-security.md`).
- Withdrawals pass through the signer's policy: allowlisted addresses with the 24-hour wait checkout already uses, velocity limits, and screening.
- Customer money kept apart from company money, both in the ledger and on chain.
- **Proof of reserves:** publish a Merkle sum tree of customer balances at least monthly, with a proof that no balance is negative (padding with negative balances is a known trick), plus signed proof of the reserve addresses and an accountant's attestation. A Merkle proof alone shows one moment and can't show other debts.
- Licensing: custody is money transmission in the US (state by state) and needs authorisation as a crypto-asset service provider under MiCA in the EU. This needs a lawyer before any code.

### 6.4 Meme coins

- Add an **"unverified" tier** to the catalog, kept apart from `VERIFIED_TOKENS`. Coins in it can be accepted or swapped only with a clear warning. They are never converted automatically, never used for settlement and never used to value a balance. `assessToken` (liquidity, two price sources, refusing fee-on-transfer and rebasing tokens) stays the gate.
- Helping people **launch** meme coins, as opposed to trading them, carries high legal and reputation risk. Keep that out of Recievr, or in a separate company if at all.

### 6.5 A Recievr stablecoin

- Issuing a payment stablecoin is now regulated in the main markets. In the US, the GENIUS Act (signed July 2025; OCC final rule October 21, 2026) requires a permitted issuer, reserves at least equal to coins outstanding and held apart from the issuer's own money, monthly attestations, and **no yield to holders**. In the EU, a fiat-backed token is an e-money token under MiCA and needs an e-money or bank licence. Confirm current rules with counsel.
- **Recommendation:** don't issue directly. Launch a branded dollar coin through a licensed issuer's white-label programme, and offer it as one more settlement asset in the catalog. That makes it a catalog entry, not a new company. Launch it only when merchants and customers would actually hold it: a branded coin nobody else accepts becomes a stranded asset. Until then USDC and USDT serve merchants better.
- If Recievr ever issues its own: minting and burning sit behind the multisig and a timelock, with a freeze function that regulators require. Keep that contract fully separate from the checkout contracts, which stay ownerless and can't be upgraded.

## 7. Scale

- **API servers hold no state** once sessions, limits and flows move to the shared store. The transactional outbox and per-payment optimistic locking already let several servers run side by side.
- **One watcher per chain at a time,** chosen with a Postgres advisory lock. A standby takes over when the lock is released.
- **Postgres:** split sessions and events into monthly partitions, send dashboard reads to read replicas, and keep writes on the primary.
- **Two node providers per chain that must agree** (`recievr-launch-readiness.md` item 5).
- **Load test target before launch:** 200 checkouts created a second, 2,000 status reads a second, and the sign-in pages holding a p95 under 300 ms while 5,000 abusive requests a second hit them.

## 8. Landing page (`recievr.com`)

A static site in a new `apps/recievr-site`. Same fonts, colours and route mark as the checkout. No trackers or third-party scripts; privacy-friendly counts only, self-hosted. Same strict CSP. Under 100 KB of script.

| Section | Content |
| --- | --- |
| Hero | "Take crypto. Get paid in the dollar coin you choose." An email box and one button: Start in test mode. Beside the button, one line on safety: "We never hold the keys to your payments." A live route animation: many coins merging into one payout |
| How it works | Three steps: add a few lines of code, the customer pays with what they hold, you receive one asset |
| Try it | A real checkout running in test mode, which anyone can complete with a simulated payment |
| Pricing | 1% a payment, at least 25 cents, fixed in the contracts. No monthly fee. A short comparison of what goes where |
| Developers | A code sample for each server language, the MCP server, a link to the sandbox |
| Security | Plain words: we never hold the keys to your payments, every payment is checked on the network itself, addresses wait 24 hours before they can receive money |
| Footer | Terms, privacy, status page, contact. Accepts `?ref=` and keeps it through sign-up for the referral programme |

No audit, licence or certification badge appears until we actually hold it. Copy follows the customer-copy rules: plain language, no vendor names, no status codes, no em dashes.

## 9. Order of work

| # | Work | Why first |
| --- | --- | --- |
| 1 | Fix the three limiter findings (4.1) | Small, and the owner lockout can be triggered today |
| 2 | Shared store for limits, sessions and flows; layered limits and the adaptive puzzle (4.2, 4.3) | Needed before more than one server, and before public sign-up |
| 3 | Testnets in the catalog, the test stack, the router, simulations and test clocks (2) | Developers can build before we take any real money |
| 4 | Merchant sign-up, sign-in, roles and recovery (3) | Unlocks public use (launch-readiness item 3) |
| 5 | Landing page with the test checkout (8) | Gives the referral links somewhere to land |
| 6 | Double-entry ledger, signer policy language and refusals (5.2), emergency stop, decoy keys, hash-chained audit log, staff security (5.3) | Foundations for every future product |
| 7 | Launch-readiness items 1, 2, 4 to 8 | Before real money |
| 8 | Non-custodial swap gateway; then the unverified tier; then the custodial wallet and the stablecoin, after legal review | In order of the money each puts at risk |

## Questions to settle

1. **No passwords for merchants.** Agree that merchants sign in with passkeys only, with email codes used only for sign-up and recovery?
2. **Sandbox isolation.** Separate test processes and databases, as recommended, rather than one shared database with a `livemode` column?
3. **Stablecoin route.** A licensed issuer's white-label programme, or a plan to become an issuer?
4. **Legal entity and launch countries.** These decide custody, swap and stablecoin licensing. Nothing in section 6 beyond the foundations should be built before this is answered.

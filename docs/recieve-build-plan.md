# Build plan: from today to production

December 2026. Turns [`recieve-platform-plan.md`](recieve-platform-plan.md) and the evidence in [`recieve-research.md`](recieve-research.md) into milestones. Each has a definition of done that a test, or a named person, can check. A milestone isn't done until `pnpm test` and `pnpm typecheck` pass and `docs/recieve.md` is updated.

Decisions taken (the recommendations in the platform plan): merchants sign in with passkeys only; test and live are separate stacks; a stablecoin, if any, goes through a licensed issuer; no custody, swap or stablecoin product before the legal decision.

## What "production" means here

| Stage | Who can use it | Money | Gate |
| --- | --- | --- | --- |
| **P0. Public sandbox** | Anyone, after email sign-up | None. Testnets and simulations only | Milestones 1 to 5 |
| **P1. Private beta** | Merchants we invite | Real, capped at $5,000 a payment and $20,000 a merchant a day | P0 plus milestones 6 and 7, and the outside gates below |
| **P2. Public launch** | Anyone who passes business checks | Real, caps raised as volume proves the system | P1 for 90 days without an unexplained loss, plus the bug bounty open |

### Outside gates: only you can clear these

| Gate | Blocks | Who |
| --- | --- | --- |
| Hosting account, `recievr.com` DNS, CDN and firewall in front of it | P0 | Owner |
| The email API for sign-up codes (launch-readiness item 3) | P0 | Owner |
| Signer on its own machine, approvers enrolled, one small payout per network | P1 | Owner, with the signer runbook |
| Contract audit by an outside firm | Wallet payments and forwarders in P1 | Audit firm |
| Crypto lawyer: entity, launch countries, deposit-mode licensing, terms and privacy notice | P1 | Lawyer |
| Business-verification (KYB) provider chosen | P1 live keys | Owner |
| Sanctions list feed (`RECIEVE_BLOCKLIST_FILE`) | P1 (production already refuses to start without it) | Owner |

## Milestones

### M1. Sign-in and rate-limit hardening (fixes three weaknesses that exist today)
- Remove the global sign-in lock. Use escalating per-source delays (a few free tries, then 2 s, 4 s, 8 s and so on, capped at 15 minutes), never applied to the account itself.
- Count IPv6 clients by /64, /56 and /48 in parallel; normalise IPv4-mapped IPv6.
- Bounded, least-recently-used maps for every in-memory limiter, so flooding can't wipe or grow them.
- A shared limiter in Postgres for sign-in and sign-up, so several API servers enforce one limit. If the database is unreachable, each server falls back to the failures it has counted itself, never to no limit.
- An alert to the owners when failed sign-ins surge, instead of locking them out.

**Done when** tests show: a flood of failures from many addresses can't stop the owner signing in; one IPv6 /64 can't rotate addresses to escape; a full limiter map evicts old entries instead of clearing; two servers sharing Postgres share one limit.

### M2. Sandbox
- Testnets in the catalog, marked `testnet`, with contract addresses checked against the issuers' published lists. The live stack refuses them; the test stack accepts only them.
- `POST /v1/test/sessions/:id/simulate` for paid, underpaid, overpaid, expired, reorged and held. It feeds a made-up chain event through the normal path, and the live stack doesn't register the route.
- ~~`POST /v1/test/clock/advance` per project.~~ Replaced by the `expired` simulation and by sandbox payout addresses that unlock at once: a project-wide clock would also move other people's checkouts' expiry.
- A router in front of both stacks that picks one by key prefix and fails closed.

**Done when** tests show a live server returns 404 for every `/v1/test` route, a simulated payment fires the same webhooks as a real one, and a test key sent to the live stack is refused before any lookup.

### M3. Merchant accounts
- Email sign-up with a 6-digit code (hashed, 10 minutes, 5 tries), then a passkey; second-passkey prompt; recovery codes.
- Organisations, the five roles, invitations, sandbox-only access, two people for big moves.
- Recovery: recovery code plus email, 72-hour wait with alerts and a cancel link; optional recovery contact.
- Shared session store, 30-minute idle and 12-hour limits, sign out everywhere, new-device alerts; device-bound sessions where the browser supports them.

**Done when** the pen-test suite covers: an email code alone can't add a passkey; a recovery in progress can't touch keys, addresses or payouts; a viewer can't create keys; one person can't both create and approve a large payout.

### M4. Abuse layer for sign-up
- A self-hosted proof-of-work challenge shown only when a source's failure rate rises, with challenge issuance limited separately.
- Distinct-emails-per-network counting to catch credential stuffing; a disposable-domain list for sign-up; email sending capped per address and per network.

**Done when** a load test of 5,000 abusive requests a second leaves real sign-in p95 under 300 ms.

### M5. Landing page (`apps/recieve-site`)
- Static, no third-party scripts, strict CSP. Hero with email sign-up straight into test mode, live test checkout, pricing, developers, security, `?ref=` kept through sign-up.

**Done when** Lighthouse scores at least 95 on performance and accessibility, there's no horizontal scroll from 320 px up, the contrast test passes, and the copy has no vendor names or em dashes.

### M6. Money foundations
- Double-entry ledger with database-enforced immutability, `recieve_balances` rebuilt from it, reconciliation per block range that pauses outflows on any difference.
- Signer: the emergency stop (one owner on, two owners off), refusing upgrades, owner changes, approvals and long-lived transactions; independent decoding and simulation.
- Decoy keys, hash-chained audit log copied off the box, separate database roles.

**Done when** a test that edits a ledger row fails at the database, a forced difference between ledger and chain pauses payouts, and using a decoy key pauses the signer.

### M7. Operations
- Two node providers per chain that must agree; alerts from platform plan section 5.5; incident runbook; tested restore of encrypted backups; staff security from plan 5.3 in place.
- The merchant dashboard on two or more server processes (the M4 load test needs it to hold under a flood). First move the timed jobs (reconciliation, sweeps, the daily ledger checkpoint, watching) to one process, so extra dashboard processes don't run them twice.

**Done when** a restore drill and a pause drill have each been run and written up.

### M8 onwards. Products, after the legal decision
Non-custodial swap gateway, then the unverified-coin tier, then custody and a stablecoin, in that order.

## Progress

| Milestone | State |
| --- | --- |
| M1 | Done. Per-source escalating delays, IPv6 by /64, /56 and /48, bounded limiter maps, shared counts in Postgres with a local fallback, surge alert, recovery slowed per email. Tests: `packages/recieve-core/test/limits.test.ts`, `packages/recieve-engine/test/limits.test.ts`, the sign-in tests in `services/recieve-api/test/admin.test.ts` and the IPv6 pen test |
| M2 | Done. Simulated outcomes through the real engine path (`POST /v1/test/sessions/:id/simulate`, SDK `test.simulate`); sandbox config refusals; database environment guard; no `/v1/test` routes on live; a live server refuses a test key before any lookup; test-network dollars in the catalog, refused by the live token policy; a gateway (`pnpm --filter @recieve/api gateway`) that sends test keys and `cs_test_` checkouts to the sandbox and refuses anything it can't place; a Test mode banner on test checkouts. The sandbox found and fixed two engine bugs (a payment vanishing while confirming left the checkout stuck; an unopened checkout expired without a webhook). Still to do before P0: confirm the test-network addresses on the issuer's own page, and watch real test networks once their nodes are reachable |
| M5 | Done, built ahead of M3 and M4 at the owner's request. `apps/recieve-site`: no horizontal scroll from 320 px (browser test), contrast test passes, copy test bans vendor names and dashes, no request to another site until a visitor opens the test checkout. Measured locally with throttling: largest paint 0.33 s desktop, 0.6 s mobile, layout shift 0.003, no long tasks. A Lighthouse score wasn't run here (the tool couldn't be fetched); run it once hosted. The email box sends people to `app.recievr.com/signup`, which M3 builds; terms, privacy and status pages wait for the lawyer and hosting gates |
| M3 | Done apart from device-bound sessions. Screens in `apps/recieve-app` (served by the merchant server at `RECIEVE_APP_ORIGIN`): sign-up from the landing page's email box, sign-in, recovery with its waiting screen and the emailed cancel link, invitations, test projects with keys shown once, team and roles, passkeys, recovery codes and contact, sign out everywhere; 8 browser checks with a virtual passkey, no sideways scroll at 320 px. Server: `services/recieve-api/src/accounts.ts` and `app-server.ts`: email code sign-up (keyed hash, 10 minutes, 5 tries, 3 an hour per address, 20 an hour per network, throwaway inboxes refused, the same reply for every address, nothing stored before the passkey), passkey sign-in, second-passkey prompt, ten recovery codes, sessions in the shared database (30 idle minutes, 12 hours, sign out everywhere), new-network alerts, organisations opened in test mode with the five roles and invitations bound to the invited address, a fresh passkey touch for keys, addresses, money and members, recovery as a recovery code plus an email code then a 72-hour wait with a cancel link and an optional recovery contact, and a second person for every payout at or above the approval limit. All four pen tests pass (`services/recieve-api/test/accounts.test.ts`, marked PEN). Sign-up codes go out over SMTP until the in-house email API's details are in. A referral code from the landing page is kept on the organisation for when it goes live. Device-bound sessions are not built yet |
| M6 | Done in this repository; the signer's part is written as requirements. Ledger (`packages/recieve-engine/src/ledger.ts`): double entry with one key per journal; update, delete and truncate refused by a database trigger; a keyed hash chain; balances as a cache in the same transaction, rebuilt and compared on every check; opening entries for older balances, dry run first (`recieve ledger open`). Reconciliation every 10 minutes (`reconcile.ts`): the ledger end to end, plus on-chain holdings at a settled block against what merchants are owed, with every node agreeing, read only from nodes of our own. The outflow pause (`outflows.ts`): every signer request is "not yet" while it is on; anything can pull it; two owners with passkeys lift it. Decoy keys (`recieve decoy-key new`) pause it. A daily ledger checkpoint is emailed to owners, and `RECIEVE_LEDGER_ANCHOR` checks against it. Separate database logins (`docs/sql/recieve-roles.sql`, `recieve migrate`). All three "done when" tests pass: `ledger.test.ts`, `m6.test.ts` (engine), `roles.test.ts` and the M6 test in `admin.test.ts` (API). The signer's emergency stop, refusals, simulation and own limits are requirements in `docs/recieve-security.md` section 8, for when the signer is built |
| M4 | Done, on two server processes. The shield (`services/recieve-api/src/shield.ts`) stands in front of sign-up, sign-in and recovery and decides before the body is read: a request budget per network (IPv4 address or IPv6 /64, in a bounded map), then proof of work only when it's owed (three failures from the network, more than five different emails from it in an hour, or a surge of 200 failures a minute across all networks). Difficulty starts at 16 zero bits and rises 2 per further failure to 20; each challenge is signed, tied to its network, good for two minutes and once per server; handing them out has its own limit. During a surge, a browser that has signed in before carries a signed mark and goes straight through, unless the mark has failed three times. The browser solves with its own SHA-256 (`apps/recieve-app/src/work.ts`, about a million tries a second in Chromium here: 16 bits in 57 ms on average, 20 bits in about a second). The signing key comes from the data keys, so every server accepts the others' challenges and marks. Throwaway inboxes and per-address and per-network email caps were already in M3. Load test (`pnpm --filter @recieve/api load:shield`): 5,000 requests a second for 30 s from two attacker processes, a new address on every request, mixed across code guessing, email stuffing, forged work, recovery and sign-up, while 20 people sign in with passkeys every 4 s, against a real Postgres. Two server processes: p95 17 to 21 ms, p99 at most 50 ms, every sign-in worked, 5 runs out of 5 (quiet: about 18 ms). One process: about 90% of a core at that rate, and p95 went over 300 ms in 5 runs out of 17 (up to 1.75 s), as short pauses turn into queues; it also kept every request answered at 8,000 a second. So the dashboard needs two or more processes before launch (now under M7). Tests: 14 in `test/shield.test.ts` and a browser check that solves a challenge and signs in |
| M7 | Done; the drills are written up in `recieve-operations.md`. Two node providers per chain must agree: a payment is held one confirmation short until the second provider holds the same transfer in the same block (`packages/recieve-chain/src/witness.ts`, asked only about blocks and the token contract, never our addresses), and a live server refuses to start without a second provider for every chain. Alerts from platform plan 5.5 by email to both owners (`alarms.ts`): signer refusals, unusual payouts, new payout addresses, sign-in surges, watchers stopped or behind, held payments; decoy keys and ledger gaps pull the stop switch, which alerts too. One server at a time runs the timed jobs, chosen by a Postgres advisory lock (`leader.ts`); any number answer requests (failover measured at 411 ms). Encrypted backups (`backup.ts`, `pnpm recieve backup` / `restore`): one snapshot, AES-256-GCM, restore checks the file, every row count and the whole ledger. Restore drill and pause drill both run against Postgres 16 and passed; failover drill too. The drills found two faults, both fixed: an idle database connection closed by Postgres crashed the server, and the owner dashboard had no control for the stop switch (now on Overview, with a browser test). Incident runbook and staff security checklist written; the checklist awaits the owners' confirmation. Since then: payout confirmations, fee transfers and customer reports need both providers too; `pepper rotate`; daily backups copied off the server; `recieve doctor`; container and reference deployment (`recieve-production.md`) |
| M8 | Not started |

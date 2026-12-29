# Recievr threat model

How crypto checkouts and payment processors have actually been attacked, and what Recievr does about each attack. Every control points to the code that enforces it and the test that proves it. Researched December 2026.

Each control is marked **Built** (in code, with a test) or **Required** (a design rule for a part not built yet, such as the signer, the router contract or production hosting).

The short version: crypto payment processors are rarely beaten by breaking cryptography. They lose money to people being tricked (staff, merchants and customers), to systems that trust a status flag instead of the chain, and to code they load from someone else.

## 1. Attacks on the processor itself

### Forged withdrawals after staff are tricked
**What happened.** In July 2023, attackers posing as recruiters had CoinsPaid employees run malware as a "technical task". From inside the network they never reached the hot wallet keys. Instead they created withdrawal requests the system treated as valid, and took $37.3M. CoinsPaid lost about $7.5M more in January 2024, attributed to weak wallet access controls.

**Controls.**
- **Required:** the signer is a separate service with its own policy, and it is the only thing that can move funds. The engine can only *ask* through `SignerPort`, and it already treats a refusal as final, failing the session for review after repeated refusals (built, tested). A compromised API or staff laptop must not be able to exceed the signer's destination allowlist, per-transaction cap or daily cap.
- **Built:** forwards go only to the merchant's locked settlement address. A new or changed address waits 24 hours after email and two-factor confirmation (`SETTLEMENT_LOCK_MS`, `planForward`). Test: *a settlement address is locked for 24 hours*.
- **Built:** every forward is idempotent per session (`forward:<session>`), so a replayed or forged request can't send twice.
- **Operational, not code:** staff devices are managed, nothing is installed from a recruiter or "test task", and no single person can raise signer limits (two-person rule).
- **Built (December 2026):** the signer checks every request against the chain itself. It never takes the API's word for an amount, an address or a deposit. For Bitcoin (`POST /v1/sweep`), it does all of the following:
  - derives the deposit address from its index;
  - checks each output on two data services of its own: same block, deep enough, unspent, exact amount;
  - pays the fee only to the fee address in its own configuration;
  - holds the first payout to any new address for a passkey approval.

  A forged request, like the ones CoinsPaid's systems accepted, fails these checks or waits for a person.

### Hot wallet keys stolen
**What happened.** In July 2023, about $60M was drained from hot wallets of Alphapo, a payment processor, on Ethereum, Tron and Bitcoin. Reports say the attackers had the hot wallet keys. How they got them was never made public.

**Controls.**
- **Built:** the API and engine hold no private keys, only extended public keys. The relayer and hot wallet keys live in a cloud key service and can sign there but can never be exported. Deposit keys are in the signer's encrypted seed store.
- **Built:** the signer has a ceiling per payout and a daily total. A new address, a large payout, or anything beyond the day's total needs a person's passkey. Bitcoin has its own limits in satoshis (`maxSats`, `approveAboveSats`, `dailySats`), since the signer doesn't trust a price it is given.
- **Built:** reconciliation compares what Recievr's own addresses hold on chain with what the books say. Any difference, or a decoy key being used, pauses all money going out. Two owners are needed to lift the pause. **Fixed in December 2026:** the pause did not cover Bitcoin payouts. It does now. Test: *pause: covers every way money leaves, Bitcoin payouts included*.

### A payout address swapped from a stolen session
Someone who gets into a business's account (a stolen session, a phished admin) changes where its money goes.

**Controls.**
- **Built:** changing a payout address needs an owner or admin, plus a fresh passkey or second-factor proof. Look-alikes of known addresses are refused. A new address is used only after 24 hours.
- **Built (December 2026):** the 24 hours only help if someone who would notice is told. Every owner and admin of the business now gets a security email when a payout address is added or changed, whatever their email choices, with what to do if they didn't expect it. Recievr's own owners and the business's webhook were already told. Test: *a new payout address: always told, even with every email turned off*.

### Blind signing on a compromised interface
**What happened.** In February 2025, about $1.5B was stolen from Bybit's cold wallet. Investigators found malicious JavaScript in the Safe{Wallet} interface, traced to a compromised developer machine. Signers approved what looked like a routine transfer, but their hardware wallets received a different transaction, which they signed blind.

**Controls.**
All **Required** (treasury and signer, phase 2):
- Cold storage is multisig with keys held by different people. Signers verify the decoded transaction on a separate device, never only in a web page.
- Rebalancing out of cold storage uses a fixed set of destinations configured outside any web interface.
- The signer refuses transactions that change a contract's owner or implementation. Its policy only allows plain transfers to allowlisted addresses.

## 2. Attacks that fake a payment

### Fake deposits
**What happened.** On Tron, attackers have routed transfers through two contracts so that the outer transaction succeeds while the inner transfer fails. Systems that checked only the top-level status credited money that never arrived. The same idea appears on other chains, and Bybit reported blocking a coordinated fake-deposit attempt on Polkadot.

**Controls.**
- **Built:** a deposit counts only if the transaction *and* the exact call or log that moved value both succeeded (`DepositTransfer.succeeded`, enforced in `evaluateDeposit`). Router payments from reverted transactions are ignored (`failed_tx`). Tests: *a transfer whose inner call failed is never credited*, *a reverted router transaction is ignored*.
- **Built:** nothing is credited before confirmation depth on a canonical block, and depth scales with size (`confirmationsFor`: Bitcoin needs 2 blocks, 3 above $1,000 and 6 above $50,000).

### Fake tokens with a real name
**What happened.** In 2024, exchanges supporting USDT on TON saw large-scale deposits of counterfeit "USDT". Anyone can deploy a token with that symbol and logo.

**Controls.**
- **Built:** tokens are identified by network and contract address only, never by symbol (`findVerified`). Test: *a token named USDT at another contract is not USDT*.
- **Built:** deposit addresses accept only reviewed tokens. Anything else is set aside and never converted automatically (`unsupported`).
- **Built:** the catalog is generated from a pinned public token list. A test cross-checks every address, and symbols that are ambiguous on a network are left out (`scripts/gen-tokens.mjs`).

### Look-alike event logs
Anyone can deploy a contract that emits a `Paid` event with the right fields. **Built:** Recievr accepts the event only from its own router address (`wrong_emitter`). Test: *look-alike events from another contract are ignored*.

### Zero-confirmation double spends
Bitcoin Core made full replace-by-fee the default in version 28 and removed the option to turn it off in version 29 (April 2025). Any unconfirmed Bitcoin payment can be replaced by one that pays the sender back. **Built:** Recievr never accepts an unconfirmed payment on any chain.

### Reorganisations
**Built:** a paid session whose transfer drops off the chain is reported (`reorged`) and moved back to confirming. It is never silently kept. Tests in `core.test.ts`. A Bitcoin payout whose planned outputs are no longer confirmed stops for a person rather than being sent.

### Locking a checkout with a transfer of nothing
A transfer of zero tokens costs the sender almost nothing and emits a normal transfer record. It is the most common form of address poisoning, about 55% of attempts in the CMU study. Sent to a checkout's deposit address, it used to count as "a payment has been seen". That stopped the customer from switching coins, so a stranger could lock any checkout whose address they knew.

**Fixed (December 2026):** transfers of nothing are dropped when they come in, and are never recorded (`ingestDeposit`). Test: *address poisoning: a transfer of nothing to a checkout's address is ignored and never locks the checkout*.

### Flooding a checkout with transfers
Thousands of tiny transfers to one address would grow its record without limit, and every check would slow down. **Fixed (December 2026):** a checkout records at most 50 transfers (`MAX_TRANSFERS_PER_CHECKOUT`). Beyond that, new ones are left for a person, and updates to transfers already recorded (deeper, or taken back) still apply. Test: *flooding: a checkout records at most 50 transfers*.

### Bitcoin dust that stalls a payout
On Bitcoin, every output spent adds to the network fee. Someone could send many 546 satoshi outputs to a checkout's address. Each costs more to spend than it is worth, so the payout would go over its network fee limit and wait forever. **Fixed (December 2026):** Bitcoin outputs under 1,000 satoshis never count as payment and never join a payout (`MIN_COUNTED_COIN`). The signer also refuses more than 50 inputs in one payout. Test: *Bitcoin dust: outputs worth less than their own spending fee never count and never join a payout*.

### Bitcoin payouts that change between retries
If fees are high, a Bitcoin payout waits. If a second payment arrived in the meantime and joined the retry, the retry would be a different transaction. Two different signed transactions spending the same money would then be in flight. **Built:** the outputs and fee of the first payout request are fixed and every retry asks for exactly the same. The signer saves the signed transaction before sending, sends only those bytes again, and never makes a replaceable one. Test: *a payout waiting for fees to fall asks for exactly the same outputs every time*.

## 3. Attacks on customers

### Address poisoning
**What happened.** Attackers send dust or zero-value transfers from addresses that match the first and last few characters of a real one, hoping the victim copies the wrong one later. A Carnegie Mellon study counted about 270 million attempts on Ethereum and BNB Chain between July 2022 and June 2024, with at least $83.8M lost. One victim lost $68M in WBTC in May 2024.

**Controls.**
- **Built:** every deposit address is new and used once, derived from an xpub with one counter per key (`XpubAddresses`), so customers have no history to copy from and no address is shared between chains. Test: *chains sharing an xpub share one counter*.
- **Built:** transfers into a deposit address from a look-alike of a Recievr wallet are flagged, and dust is ignored (`trusted`, `dustCents`, `rejected`). Test: *dust and transfers from look-alikes of our own wallets are set aside*.
- **Built:** a new merchant payout address that looks like an existing one is refused, not warned about (`reviewSettlementChange`). Test: *a new payout address that looks like a known one is refused*.

### Clipboard hijacking
**What happened.** "Clipper" malware and malicious browser extensions swap a copied address for the attacker's, sometimes with one that shares the same start and end.

**Controls.**
- **Built:** the QR code holds a payment link (EIP-681, Solana Pay or BIP-21) that fills in address and amount, so nothing goes through the clipboard (`paymentUri`).
- **Built:** the address is shown in groups of four, with the first two and last two groups highlighted. After a copy, the customer is told to check them.
- **Built:** the paste check. After copying, the customer can paste the address back into the checkout, which confirms an exact match or says plainly not to send. A clipper that swapped the address is caught at the moment it matters (`PasteCheck`, `comparePasted`; browser test: *mismatch*).
- **Built:** addresses are set in a monospace font with distinct 0/O and 1/l/I, so a manual comparison is reliable.
- **Built:** addresses typed by people must pass their checksum: EIP-55, base58check, or bech32/bech32m for Bitcoin and Litecoin. Solana addresses carry no checksum, so a Solana payout address is refused unless two providers both show a wallet there, and a new one waits 24 hours. That proves the wallet exists, not that it is the business's own.

### Approval and permit phishing
**What happened.** Wallet drainers took about $494M in 2024. Signatures of the "Permit" kind made up over half of the phishing signatures in Scam Sniffer's report.

**Controls.**
- **Required:** the router asks for an exact amount and never for unlimited approval. It pulls exactly the quoted amount and leaves no allowance behind (router invariants in `docs/recievr.md`).
- **Required:** the wallet connection asks the customer to sign only a transaction they can read, never an off-chain message.
- **Built:** the merchant's verified domain is shown next to the amount, so a lookalike page is easier to spot.

## 4. Attacks through code Recievr loads

### Supply chain (Ledger Connect Kit, polyfill.io)
**What happened.** In December 2023, a phished former Ledger employee's npm account was used to publish versions of Connect Kit containing a wallet drainer. Over 100 sites loaded it within hours, and about $600,000 was stolen. In 2024, the polyfill.io CDN changed hands and began injecting malicious code into scripts served to more than 100,000 sites.

**Controls.**
- **Built:** the checkout loads no third-party scripts or fonts at runtime. Fonts are bundled from pinned packages. Everything is bundled at build time from a lockfile with exact versions, and there are no web fonts or CDN scripts.
- **Built:** the API serves the checkout with a policy that allows scripts, styles, fonts and requests only from the checkout's own origin (`script-src 'self'`).
- **Rule:** new dependency versions are adopted only after they are at least two weeks old, which is how most poisoned releases get caught.

### Domain and DNS hijack
**What happened.** Curve Finance's site was pointed at a drainer through DNS in 2022 (roughly $570,000 to $611,500 lost) and again in May 2025.

**Controls.**
- **Required (operations):** registrar lock and two-factor authentication on the registrar account, DNSSEC, and CAA records. HSTS preload for the checkout domain.
- **Built:** the embed snippet refuses to open any checkout URL that isn't a Recievr origin (`checkoutOrigin` in `packages/recievr-js`).
- **Built:** merchants fulfil orders from signed webhooks, which a hijacked page can't produce. They never fulfil from browser messages.

## 5. Attacks through the API

All **Built**. The checkout page is served by the API with `frame-ancestors` set to the merchant's registered origins. The pen test that exercised these is in `docs/recievr-pentest.md`.

| Attack | Control | Where |
| --- | --- | --- |
| Webhook SSRF: a merchant sets a webhook URL aimed at cloud metadata (169.254.169.254) or internal services | HTTPS host names only, never IPs, credentials or odd ports. Every resolved IP must be public and is pinned for the connection, so a DNS change can't redirect it. Redirects are never followed. | `checkWebhookUrl`, `isPublicIp`, engine `deliverWebhooks`. Test: *webhooks are never sent to a host that resolves to a private address* |
| Forged webhooks to the merchant | HMAC-SHA256 over timestamp and raw body, a 5-minute replay window, constant-time compare, secret rotation | `signWebhook`, `verifyWebhook` |
| Stolen database rows turned into keys or links | API keys stored as a peppered HMAC; checkout tokens stored as hashes and carried in the URL fragment, which browsers never send to servers | `issueApiKey`, `newClientToken`. Test: *the checkout link carries its token in the fragment* |
| Double charges from retries | Idempotency keys; the same key with a different body is refused | `checkIdempotency`. Test: *sessions need a valid key, are idempotent and rate limited* |
| Scraping, spraying, brute force | Token-bucket limits per key, session and action | `ratelimit.ts` |
| Price manipulation | Median of two or more fresh sources, refused if they disagree by more than 1.5%; the merchant's amount is a hard floor on chain | `aggregatePrice`, `buildQuote`. Test: *one manipulated source blocks pricing* |
| Clickjacking the checkout | `frame-ancestors` limited to the merchant's registered origins; the iframe sandbox has no top navigation | `frameAncestors`, `recievr-js` |
| Forged browser messages | The embed accepts messages only from the checkout origin and its own frame, parsed strictly | `parseEmbedMessage`. Browser test: *forged message ignored* |
| Impossible state changes from bugs or replays | An explicit state machine; a settled payment can't go back | `lifecycle.ts`. Test: *the session state machine refuses impossible moves* |

## 6. Conversion and privacy

- **Built:** conversions are swaps built from a fresh live quote with a hard minimum (never below the customer's agreed price less margin), a three-minute deadline, output straight to the company's own wallet (the signer re-derives it from the company index) and an exact allowance (`buildSwap`). Live test: a real swap simulated on Arbitrum returns the quoted amount; a worse price and a late run both revert.
- **Built:** the signer-side check decodes every swap and refuses anything but the known router, one swap, the agreed tokens and amount, a minimum at or above the agreed one, a near deadline and output to its own wallet (`verifySwap`). Tests: *the signer's check accepts exactly what was asked and nothing else*.
- **Built:** records are encrypted at rest with rotatable AES-256-GCM keys; lookup columns hold keyed hashes (`AesGcmSealer`). Production refuses to start without `RECIEVR_DATA_KEY`. Tests in `privacy.test.ts`; the Postgres suites run encrypted.
- **Built:** private chain watching: nodes never see our addresses or transactions (`ChainWatcher`, `private: true`). Tests in `watcher.test.ts`.
- **Built:** a fresh settlement address per payment from the project's own xpub, so revenue can't be totalled from one address.
- **Built:** owner mode: no project can be created over HTTP unless explicitly enabled; keys rotate from the CLI.
- **Required:** the signer service must run `verifySwap` on every conversion before signing. See `docs/recievr-privacy.md` for what a public chain still reveals.

## 7. The owner dashboard

- **Built:** passkey-only sign-in (WebAuthn, `@simplewebauthn/server`). No password and no email link exist, so neither can be stolen or phished. User verification is required; a passkey whose signature counter goes backwards (a copy) is refused (`owner.ts`).
- **Built:** at most two owners, added on the server only. Emails are stored encrypted and looked up by a keyed tag. For an unknown email, sign-in answers exactly as for a real one, so the form reveals nothing.
- **Built:** first setup is a single-use link valid 30 minutes, tied to its own random token.
- **Built:** passkeys only work on `RECIEVR_DASHBOARD_ORIGIN`. Look-alike origins are refused by the browser and checked again on the server.
- **Built:** 5 tries per IP per 15 minutes; 20 failures in total lock sign-in for 15 minutes. Challenges last 3 minutes and work once.
- **Built:** sessions are random tokens stored only as hashes. They end after 30 idle minutes or 12 hours, and sit in an HttpOnly, SameSite=Strict, `__Host-` cookie (Secure on https).
- **Built:** every change needs the dashboard's own header and the exact origin, so another site can't submit forms in the owner's name. Strict CSP, no framing.
- **Built:** a fresh passkey touch for anything that touches keys or money. It gives a proof that works once, for that session only, within 2 minutes. Payout approval also needs the project's approval key, which the dashboard never stores. Secrets are shown once.
- **Built:** adding a passkey needs an existing passkey. Changing the recovery address needs a passkey or an authenticator code (each code works once), and both the old and new address are told. The last passkey can't be removed; removing one signs out the owner's other sessions.
- **Built:** recovery needs an authenticator code and a single-use recovery code together. It opens a 15-minute session that can only add a passkey.
- **Built:** settlement changes refuse invalid and look-alike addresses and can't receive for 24 hours.
- **Built:** every sign-in, refusal and change is emailed (when SMTP is set) and written to an encrypted activity log. Tests: `admin.test.ts` (server, with a software passkey) and `apps/recievr-admin/e2e` (browser, with a virtual authenticator).

## 8. The books (money foundations)

- **Built: an append-only ledger.** Every movement of a merchant's money that Recievr holds is a journal of two or more legs adding to zero (`packages/recievr-engine/src/ledger.ts`): top-up in, payout reserved, released or sent. Each journal has a key, so a retry never posts twice. The database refuses to update, delete or empty ledger rows and journal keys (a trigger), whoever asks. Balances are a cache written in the same transaction; reserving refuses to go below zero in the same step.
- **Built: a keyed hash chain.** Each ledger row carries an HMAC over the previous row's hash and its own contents, keyed from the data key, so it isn't in the database. Rewriting, dropping or reordering a row breaks the chain, and nobody without the key can rebuild it. Once a day the latest row and hash are emailed to every owner (`Recievr ledger checkpoint`). Kept off the server and set as `RECIEVR_LEDGER_ANCHOR`, the checkpoint proves later that nothing before it was rewritten, even by someone holding the key.
- **Built: separate database logins** (`docs/sql/recievr-roles.sql`). The owner login runs `recievr migrate`. The server runs with `RECIEVR_DB_MIGRATE=0` as a login that can add and read ledger rows but can't change, remove or unguard them. It refuses to start if the guards are missing or switched off, and in production it warns if its login could change ledger rows.
- **Built: reconciliation every 10 minutes** (`reconcile.ts`). It checks the chain of hashes and the checkpoint, that every journal balances, that nothing owed went below zero, and that balances match the ledger exactly. Then, at a settled block, it checks that Recievr's own addresses hold at least what Recievr owes merchants of each token. Every configured node is asked and they must agree. Balances are read only from nodes named in `RECIEVR_RECONCILE_RPC_<CHAIN>` (ideally your own), so the watching nodes still never learn Recievr's addresses.
- **Built: the outflow pause** (`outflows.ts`). Any difference, a broken chain, a decoy key or one owner (with a passkey touch) stops all money going out. Every request to the signer is then answered "not yet", so payments and payouts wait rather than fail, and money coming in is still recorded. Lifting it takes two different owners, each with a passkey touch, within an hour of each other. Every owner is emailed both ways. The switch is encrypted and versioned: an old "not paused" record copied back, or an unreadable one, reads as paused.
- **Built: decoy keys** (`recievr decoy-key new`, `RECIEVR_DECOY_KEY_IDS`). These are real-looking secret keys that belong to no project. Plant them where a thief would look. Any use pauses money going out and tells every owner, while the caller gets the same "invalid API key" as any wrong key.
- **Not covered by encryption:** balance and payout amounts are plain numbers so the database can add them up. A database writer can change them, but the ledger check catches a changed balance within one reconciliation, and the pause stops money moving.

### What the signer must do (it runs on its own machine, outside this repository)

The server can ask the signer for nothing it couldn't refuse. Before real money, the signer needs:

1. **Its own emergency stop.** Any one owner can turn it on with a passkey. Turning it off takes two different owners. While on, it signs nothing.
2. **Refusals that no request can lift.** It never signs:
   - contract upgrades
   - ownership or admin changes
   - token approvals or permits, apart from the exact swap approvals it builds itself
   - transactions valid for longer than a few minutes
3. **Independent checks.** It decodes every transaction itself and simulates it against its own node before signing. It refuses anything whose decoded effect differs from the request: recipient, amount, token, or anything going anywhere else.
4. **Its own limits.** Per payout and per day, kept on its own machine. Over the limit it holds the request for a person's passkey approval, whatever the server's balances say.
5. **Decoy keys of its own.** A decoy request key that, if ever used, turns its emergency stop on.
6. **Its own append-only log**, hash chained and copied off the machine.

## 9. Sign-up and sign-in abuse

**Built** (build plan M4), in front of the merchant dashboard's sign-up, sign-in and recovery. Nothing goes to another company: no third-party script, no image puzzle.

| Attack | Control | Where |
| --- | --- | --- |
| A flood from one place | A request budget per network (IPv4 address, IPv6 /64), checked before the body is read; the shared per-source delays from M1 still apply behind it | `Shield.admit`. Test: *each network has a request budget* |
| Guessing codes from many addresses | Proof of work once a network has failed three times, harder with each further failure (16 to 20 zero bits); a surge of failures everywhere asks every new browser for work | `Shield.gate`, `owed`. Tests: *no work until three failures*, *a surge everywhere* |
| Credential stuffing | More than five different email addresses from one network in an hour costs work; the addresses are kept only as keyed hashes in a capped set | `Shield.note` |
| Replaying or forging work | Each challenge is signed with its network, expiry and difficulty, good for two minutes, and spent once checked; issuing challenges has its own limit | `validWork`. Test: *work is checked* |
| Locking real people out during an attack | A signed known-device mark (random, no account in it) lets a browser that has signed in before skip surge work; a mark that fails three times stops counting, so copying one around buys little | `deviceMark`, `knownDevice`. Test: *a known-device mark that keeps failing* |
| Memory exhaustion | Every map is bounded (100,000 networks) | `BoundedMap`. Test: *memory stays bounded* |

Limits, plainly: proof of work adds cost, it is not a wall. Dedicated hardware solves 16 bits far faster than a browser; the budget, the failure counts and the shared limits are what stop a determined attacker. Counts are per server, so with N servers a network gets N budgets and an answer can be spent N times. Measured: with two server processes, real sign-in p95 stayed under 21 ms through 5,000 abusive requests a second (build plan M4).

## 10. Operations

**Built** (build plan M7). Details and drills: `recievr-operations.md`.

| Risk | Control | Where |
| --- | --- | --- |
| A node provider lies about or invents a payment | A second provider from a different company must hold the same transfer in the same block before money counts; disagreement alerts at once; a live server won't start without one | `witness.ts`, `WitnessGate`. Tests: *a payment counts only once a second provider shows the same log in the same block*, *a witness that is behind or down holds the payment* |
| Trouble nobody sees | Owner alerts for signer refusals, unusual payouts, new payout addresses, sign-in surges, stalled watchers and held payments; at most one per kind an hour | `alarms.ts`. Tests: `test/alarms.test.ts` |
| Timed jobs running twice on several servers | One server holds a Postgres advisory lock on its own connection and checks it before every job | `leader.ts`. Tests: `test/leader.test.ts`, also against a real Postgres |
| Losing or leaking the database | Backups from one snapshot, sealed with AES-256-GCM under a key kept off the server; restore refuses a changed file or a non-empty target, and checks every row count and the ledger | `backup.ts`. Test: *restore drill* |
| A server stopping when Postgres drops a connection | The pool replaces the connection | `runtime.ts`. Test: *a database connection dropped while idle is replaced* |
| An owner unable to stop money in an incident | The stop switch on the owner dashboard's Overview, one passkey touch | `screens/home.tsx`. Browser test: *stop switch* |

## Open items

- **External audits** of the router contract and the signer policy before any mainnet funds.
- **Sanctions and theft screening provider** (`AddressScreeningPort`) to be chosen.
- **Two catalog entries to confirm with the issuer:** USDT on Tron is checked by checksum only. Every other catalog token is cross-checked against the token list.
- **Bug bounty** at launch, scoped to the API, checkout, embed and contracts.
- **Pin CI actions to commit hashes** instead of version tags, so a compromised action release can't run in the build.
- **Run Recievr's own Bitcoin data services** (electrs or mempool) for `RECIEVR_BITCOIN_ESPLORA` and the signer, rather than public ones. That keeps deposit addresses private, and means no outside company has to be trusted for payment status.
- **Rehearse the signer against real networks** (testnet, then small mainnet amounts) before any real funds, Bitcoin included.

## Sources

- CoinsPaid: [post-mortem](https://coinspaid.com/company-updates/the-coinspaid-hack-explained), [2024 breach](https://coinmarketcap.com/academy/article/crypto-payments-platform-coinspaid-exploited-for-dollar75m-second-breach-in-six-months)
- Bybit: [NCC Group analysis](https://www.nccgroup.com/research/in-depth-technical-analysis-of-the-bybit-hack/), [The Block](https://www.theblock.co/post/343530/lazarus-appears-to-compromise-safe-developer-machine-in-lead-up-to-1-5-billion-bybit-hack-report)
- Fake deposits: [SlowMist](https://slowmist.medium.com/how-does-the-false-top-up-attack-break-through-the-defense-of-the-exchange-d6e8ebb434f5), [Coinsdo on Tron](https://web.coinsdo.com/blog/new-scam-alert-tron), [Bybit](https://www.bybit.com/en/press/post/bybit-detects-and-blocks-coordinated-fake-deposit-attacks-preventing-over-1-billion-dot-in-potential-losses-blt0226f53442db05dd)
- Fake USDT on TON: [crypto.news](https://crypto.news/scammers-target-crypto-exchanges-with-fake-stablecoins-on-ton/), [TON docs](https://docs.ton.org/develop/dapps/asset-processing/usdt)
- Address poisoning: [CMU CyLab](https://cylab.cmu.edu/news/2026/01/07-blockchain-address-poisoning.html), [arXiv 2501.16681](https://arxiv.org/html/2501.16681v3), [Cointelegraph](https://cointelegraph.com/news/address-poisoning-attacks-in-crypto)
- Clipboard malware: [Unit 42](https://unit42.paloaltonetworks.com/crypto-clipper-targets-portuguese-speakers/), [McAfee](https://www.mcafee.com/blogs/other-blogs/mcafee-labs/crypto-clipper-wallet-swapping-browser-extension-malware/)
- Wallet drainers and permits: [BleepingComputer on Scam Sniffer 2024](https://www.bleepingcomputer.com/news/security/cryptocurrency-wallet-drainers-stole-494-million-in-2024), [Scam Sniffer 2025](https://drops.scamsniffer.io/scam-sniffer-2025-crypto-phishing-losses-fall-83-to-84-million/)
- Ledger Connect Kit: [Ledger incident report](https://ledger.com/blog/security-incident-report), [BleepingComputer](https://www.bleepingcomputer.com/news/security/ledger-dapp-supply-chain-attack-steals-600k-from-crypto-wallets/)
- polyfill.io: [Sonatype](https://sonatype.com/blog/polyfill.io-supply-chain-attack-hits-100000-websites-all-you-need-to-know), [Akamai](https://www.akamai.com/blog/security/2024/jul/polyfill-supply-chain-attack-what-to-know)
- Curve DNS: [The Block (2025)](https://www.theblock.co/post/354067/curve-finances-front-end-targeted-in-dns-attack-on-website), [Kitco (2022)](https://www.kitco.com/news/article/2022-08-10/hackers-steal-611500-worth-users-funds-hijacking-curve-finance-homepage)
- Full replace-by-fee: [Bitcoin wiki](https://en.bitcoin.it/wiki/RBF), [Deribit Insights](https://insights.deribit.com/market-research/destabilizing-bitcoin-consensus-with-purge-attacks/)
- Alphapo: [The Block](https://www.theblock.co/post/241266/alphapos-hack-now-estimated-at-60-million-zachxbt), [BleepingComputer](https://www.bleepingcomputer.com/news/security/lazarus-hackers-linked-to-60-million-alphapo-cryptocurrency-heist/)
- CoinsPaid entry point: [DL News](https://www.dlnews.com/articles/defi/how-north-korea-lazarus-group-stole-crypto-from-coinspaid/)
- Key handling standard: [CryptoCurrency Security Standard v9](https://cryptoconsortium.org/cryptocurrency-security-standard-documentation/ccss-details-v9/)
- Failed and reverted deposits: [Arbitrum exchange integration checklist](https://docs.arbitrum.io/launch-arbitrum-chain/integrations/exchange-integration-checklist)
- Zero-confirmation merchants under full replace-by-fee: [Spark research](https://www.spark.money/research/bitcoin-mempool-fullrbf-merchant-impact)
- Webhooks: [OWASP cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Webhook_Security_Cheat_Sheet.html), [Svix](https://www.svix.com/resources/webhook-best-practices/security)
- Webhook SSRF: [Wiz](https://www.wiz.io/academy/application-security/server-side-request-forgery), [Palo Alto Networks](https://www.paloaltonetworks.com/cyberpedia/server-side-request-forgery-api7)

# Research behind the platform plan

December 2026. Case studies and current standards checked before building anything in [`recievr-platform-plan.md`](recievr-platform-plan.md). Each section ends with what it changes in the plan. Sources are at the end of each section; several are vendor or secondary write-ups and are marked as such. Incidents already covered in [`recievr-security.md`](recievr-security.md) (Alphapo, CoinsPaid) are not repeated.

## 1. Sandboxes: how payment companies separate test from live

| Company | Design | Lesson |
| --- | --- | --- |
| Stripe | Started with "test mode": test data inside the live account. It now recommends **sandboxes** instead, because test mode shares settings with live mode, so a change made "in test" can reach live. Sandboxes copy settings once at creation and then run fully isolated; up to five per account; access can be given per role, so a contractor can use a sandbox without any live access. | Isolation has to cover settings and access, not just data. The largest payment API moved away from a shared design. |
| BitPay | A separate host (`test.bitpay.com`) with its own accounts, approved automatically. Testnet coins, and payments can also be **simulated** instead of using a test chain. Not every coin works in test. | Simulated payments matter more than faucets. Being honest about what test can't do is part of the design. |
| CoinGate | A separate sandbox with its own sign-in; live credentials don't work there. | Separate credentials stop a test login from becoming a live login. |

**What this changes in the plan.** It confirms separate stacks (plan 2.1). Three additions: (a) settings are never shared between test and live, only copied once on request; (b) sandbox access is a role of its own, so a developer can be invited to test without seeing live data; (c) several named sandboxes per account (start with 3), each deletable.

Sources: [Stripe: sandboxes](https://docs.stripe.com/sandboxes), [Stripe: test mode and sandboxes compared](https://docs.stripe.com/test-mode-sandboxes-comparison), [Stripe: billing testing](https://docs.stripe.com/implementation-guides/billing/testing), [BitPay environments](https://developer.bitpay.com/reference/environments), [BitPay testing](https://developer.bitpay.com/docs/testing), [CoinGate sandbox](https://coingate.com/blog/post/demo-shop-sandbox).

## 2. Signing in

### 2.1 Standards

- **NIST SP 800-63B-4** (final, July 2025) folds in synced passkeys as acceptable authenticators. It requires services to let people register **more than one** authenticator, and it lists the accepted recovery methods: recovery codes, a pre-arranged recovery contact, or repeating identity proofing.
- **FIDO Alliance** guidance: reduce how often recovery is needed by registering several authenticators, and **never make recovery weaker than sign-in**. Its 2025 papers call out the specific hole: if a phishable method (an email link or code alone) can register a new passkey, an attacker who gets into the email gets a permanent passkey too.
- Industry write-ups from 2026 call recovery "the control plane for account takeover": an account is only as strong as its weakest recovery path, and help-desk recovery is the most abused.

### 2.2 Cookie theft is now the main way around passkeys

Passkeys stop password theft, so attackers steal the signed-in **session** instead. That is how DMM Bitcoin was robbed (section 4.1). **Device Bound Session Credentials** (DBSC) answer this: the browser keeps a private key on the device and must prove it holds that key to renew short-lived cookies, so a stolen cookie expires within minutes and can't be renewed. Chrome 146 shipped it on Windows in 2026, with macOS to follow; Google reports a significant drop in session theft where it is on. Browsers without it fall back to normal cookies.

**What this changes in the plan.**
- Email codes are used only to prove the address at sign-up. **An email code alone never adds a passkey.** Adding a passkey needs an existing passkey, or the full recovery path.
- Recovery (plan 3.4) is right in shape and now cites its standard: recovery code plus email, a 72-hour wait, alerts. Add an optional **recovery contact**: a second team member who must confirm with their own passkey, which skips the wait.
- **Support staff can never recover an account or add an authenticator.** See Coinbase (4.6).
- Dashboard sessions use DBSC where the browser supports it, with 10-minute cookies renewed by the bound key. Fall back to the current cookie rules elsewhere.
- Prompt every new account to add a second passkey (NIST requires allowing it; FIDO says it is the main way to avoid recovery).

Sources: [NIST SP 800-63B-4](https://csrc.nist.gov/pubs/sp/800/63/b/4/final), [NIST 800-63-4 change log](https://pages.nist.gov/800-63-4/sp800-63b/changelog), [Yubico on the NIST passkey guidance](https://yubico.com/blog/new-nist-guidance-on-passkeys-key-takeaways-for-enterprises), [FIDO recommended recovery practices](https://fidoalliance.org/recommended-account-recovery-practices), [FIDO: Passkeys, the journey to prevent phishing, part 2 (2025)](https://fidoalliance.org/wp-content/uploads/2025/03/Passkeys-The-Journey-to-Prevent-Phishing-Pt2.pdf), [MojoAuth on recovery paths (vendor)](https://mojoauth.com/blog/account-security-passkey-recovery-path), [Google: DBSC](https://blog.google/security/protecting-cookies-with-device-bound-session-credentials/), [Help Net Security: Chrome ships DBSC](https://helpnetsecurity.com/2026/04/10/google-chrome-device-bound-session-credentials), [Google Workspace: DBSC generally available on Windows](https://workspaceupdates.googleblog.com/2026/05/prevent-account-takeovers-with-DBSC-now-generally-available-in-the-Chrome-browser-for-Windows.html).

## 3. Stopping automated sign-in abuse

- **OWASP** puts strong second factors first and treats CAPTCHAs as a speed bump that tools solve at high rates. It warns against relying on "a single predictable volume limit", and its testing guide warns that lockouts become a **denial of service** if an attacker's goal is to lock users out. Recommended: short, escalating, temporary delays, and telling the edge (CDN/firewall) when an attack is under way.
- **IPv6.** An IMC 2020 study of real traffic found the full address or the **/64** is the right unit for rate limits and blocklists, with **/56** behaving most like an IPv4 address for malicious users. Operators run several prefix lengths in parallel with rising thresholds. Over-blocking big shared networks is the main risk.
- **Proof of work.** Self-hosted proof-of-work challenges (ALTCHA is the common open-source one) avoid tracking and third parties. Its own makers call the open-source version "basic protection", and they note that **handing out challenges must itself be rate-limited**, or the challenge endpoint becomes the target.

**What this changes in the plan.**
- Finding 1 (the global lock) is confirmed by OWASP as the exact anti-pattern. Replace it with escalating per-source delays: 1 s, 2 s, 4 s and so on, capped at 15 minutes, applied to the source and never to the account.
- Count IPv6 at /64, /56 and /48 in parallel, with looser limits at each wider level.
- The proof-of-work layer stays, described honestly as a cost added to bulk attempts, not a wall. Challenge issuance gets its own token bucket. With passkeys, nothing at the sign-in step can be guessed anyway, so the puzzle mostly protects email sending and sign-up.
- When the shared limiter sees an attack, it tells the edge to tighten rules for that network (OWASP's "signal the perimeter").

Sources: [OWASP credential stuffing cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Credential_Stuffing_Prevention_Cheat_Sheet.html), [OWASP testing guide: weak lockout](https://owasp.org/www-project-web-security-testing-guide/latest/4-Web_Application_Security_Testing/04-Authentication_Testing/03-Testing_for_Weak_Lock_Out_Mechanism), [OWASP brute force login](https://wiki.owasp.org/index.php/OWASP_Periodic_Table_of_Vulnerabilities_-_Brute_Force_Login), [Li et al., IMC 2020: IPv6 behaviour](https://faculty.cc.gatech.edu/~frankli/papers/li-imc2020.pdf), [RIPE db-wg on /64 rate limits](https://mailman.ripe.net/archives/list/db-wg@ripe.net/message/LQBLHK2X7TVZMAFDGG7GTQIMISSMIBEY/), [RFC 9099](https://www.rfc-editor.org/rfc/rfc9099.html), [ALTCHA docs](https://altcha.org/docs/), [ALTCHA FAQ](https://altcha.org/docs/faq).

## 4. Breaches, 2023 to 2026

The pattern across every large loss below: nobody broke the cryptography. People were tricked into running code or approving a transaction they didn't understand, and the system trusted what a screen showed or what a logged-in session asked for.

### 4.1 DMM Bitcoin, May 2024, about $305M
A fake recruiter on LinkedIn sent an employee of Ginco (DMM's wallet software supplier) a "pre-employment test" script on GitHub. Attackers later used **stolen session cookies** to act as that employee inside Ginco's systems and **altered a legitimate transaction request**. DMM Bitcoin later shut down.
**Lesson:** a request coming from a signed-in staff session proves nothing. The signer must check what it signs against its own rules, and sessions must be bound to devices.

### 4.2 Bybit, February 2025, about $1.5B
A Safe{Wallet} developer's Mac was compromised through a contaminated Docker project. The attackers used AWS session tokens to put malicious JavaScript into the Safe web interface. Bybit's signers saw a normal transfer and signed a contract change.
**Lesson:** the screen a signer looks at can lie. Decode and simulate every transaction on a separate, trusted device or service before approval, and refuse anything that isn't a plain transfer to an allowlisted address.

### 4.3 Radiant Capital, October 2024, about $50M
A Telegram message from a "former contractor" delivered malware to three developers. Their front ends showed harmless data while malicious transactions went to their hardware wallets. The multisig needed only **3 of 11** signers. Radiant moved to 4 of 7 with a timelock.
**Lesson:** a low threshold over many signers is weak. Every admin change needs a timelock so the team can see it and react before it runs.

### 4.4 WazirX, July 2024, about $230M
WazirX and its custody provider Liminal blame each other: a mismatch between what the interface showed and what was signed, or compromised WazirX devices. The transaction was a **contract upgrade** the interface wasn't meant to allow.
**Lesson:** the same as Bybit. The final check belongs in the signer's policy, which refuses upgrades and owner changes whatever any screen says.

### 4.5 Drift, April 2026, about $280M
Suspected North Korean actors spent about six months building trust with the team, starting at a conference. At least two of five multisig signers approved transactions that turned out to be **pre-signed admin transfers using Solana's "durable nonce"** feature, kept for weeks and run later.
**Lesson:** a signature that stays valid indefinitely is a loaded gun. Refuse long-lived and pre-signed transactions, set short validity windows, and treat any admin change as needing the timelock.

### 4.6 Coinbase, disclosed May 2025, $180M to $400M estimated cost
Criminals **bribed overseas support agents** to copy customer data (names, addresses, ID images) for about 69,000 people, then used it to phone customers posing as Coinbase. No keys or funds were taken from Coinbase itself.
**Lesson:** support tools are part of the attack surface. Support should see only what a ticket needs, every lookup should be logged with a reason, there should be alerts on bulk lookups, and support should never be able to change sign-in methods or payout addresses.

### 4.7 Upbit, November 2025, about $30M to $37M
A Solana hot wallet was drained; cold storage was untouched. Upbit's own emergency audit then found a wallet flaw that **could let attackers derive private keys** from on-chain data. Whether that flaw was the cause is not confirmed.
**Lesson:** key generation and signing code needs audited libraries and tests for nonce reuse and weak randomness. Keep the hot wallet small enough that a total loss is survivable, which held here.

### 4.8 npm: chalk and debug (September 2025) and the Shai-Hulud worm (September 2025 onwards)
A maintainer was **phished by a fake "update your 2FA" email** and 18 packages with about 2 billion weekly downloads shipped a **browser crypto clipper** that swapped wallet addresses. Days later, the Shai-Hulud worm spread through **post-install scripts**, stole npm, GitHub and cloud tokens, and republished itself. A May 2026 wave pulled tokens from GitHub Actions runner memory. GitHub's response: trusted publishing, short-lived tokens, FIDO-only 2FA for maintainers.
**Lesson:** this is the most direct threat to Recievr, because the checkout and dashboard are JavaScript and the product handles addresses. Install with scripts off, pin and review updates, delay new versions, publish our own packages only through trusted publishing, use FIDO keys for every maintainer account, and keep the checkout's address paste-check (already built) because it catches exactly this kind of swap.

### 4.9 Address poisoning
A USENIX Security 2025 study and a 2026 CMU follow-up counted about **270 million** poisoning attempts on Ethereum and BNB Chain: attackers send dust from a lookalike address so it shows up in a victim's history. About 1 in 10,000 works, and single losses reached $50M in December 2025.
**Lesson:** for payouts, only saved, time-locked destinations can be paid (built), and they are compared in full, never by first and last characters. Payout screens show the saved label, not a pasted address.

**What section 4 changes in the plan.**
- New signer rules (plan 5.1): decode and simulate every transaction independently of whatever asked for it; refuse contract upgrades, owner changes, approvals, and any transaction valid for more than a few minutes; refuse durable-nonce style pre-signing outright.
- Admin multisig thresholds of at least 3 of 5 (never a small fraction of many), plus a 48-hour timelock on every admin change to treasury or a future stablecoin contract.
- A **staff security** section: no running code from recruiters or "tests", managed devices, FIDO keys only, phishing drills, support tools with least data (Coinbase).
- Supply chain rules made concrete (npm): scripts off at install, a 7-day delay on new dependency versions unless it's a security fix, trusted publishing for `@recievr/*` packages.

Sources: [SecurityWeek: FBI on DMM Bitcoin](https://www.securityweek.com/fbi-blames-north-korea-for-308m-cryptocurrency-hack-as-losses-surge-in-2024/), [CryptoSlate: DMM via LinkedIn](https://cryptoslate.com/fbi-reveals-north-korea-used-linkedin-to-steal-305-million-from-japans-dmm-bitcoin/), [BleepingComputer: Bybit via Safe developer machine](https://www.bleepingcomputer.com/news/security/lazarus-hacked-bybit-via-a-breached-safe-wallet-developer-machine/), [NCC Group: Bybit analysis](https://www.nccgroup.com/research/in-depth-technical-analysis-of-the-bybit-hack/), [SlowMist: Safe front end tampered](https://slowmist.medium.com/bybits-1-5-billion-theft-unveiled-safe-wallet-front-end-code-tampered-84b78f0fa9c2), [Radiant post-mortem](https://medium.com/@RadiantCapital/radiant-post-mortem-fecd6cd38081), [Halborn: Radiant](https://www.halborn.com/blog/post/explained-the-radiant-capital-hack-october-2024), [CoinDesk: WazirX and Liminal](https://coindesk.com/business/2024/07/19/wazirx-liminal-custody-blame-each-other-as-230m-crypto-exploit-leaves-customers-stranded), [Cointelegraph: WazirX findings](https://cointelegraph.com/news/wazir-x-finds-no-evidence-compromised-devices-preliminary-investigation), [CoinDesk: Drift and durable nonces](https://www.coindesk.com/tech/2026/04/02/how-a-solana-feature-designed-for-convenience-let-an-attacker-drain-usd270-million-from-drift), [The Block: Drift six-month operation](https://www.theblock.co/post/396361), [BlockSec: Drift](https://blocksec.com/blog/drift-protocol-incident-multisig-governance-compromise-via-durable-nonce-exploitation), [The Block: Coinbase cost estimate](https://www.theblock.co/news/markets/2025-05-15-coinbase-estimates-180m-to-400m-in-costs-tied-to-customer-data-breach-filing-354479), [The Register: Coinbase insiders](https://www.theregister.com/2025/05/21/coinbase_confirms_insider_breach_affects/), [The Block: Upbit](https://www.theblock.co/news/business/2025-11-26-upbit-suffers-37-million-hack-380664), [The Block: Upbit key-derivation flaw](https://www.theblock.co/news/regulation/2025-11-28-upbit-says-emergency-audit-of-30m-hack-uncovered-flaw-that-could-expose-private-keys-380764), [Wiz: chalk and debug](https://wiz.io/blog/widespread-npm-supply-chain-attack-breaking-down-impact-scope-across-debug-chalk), [The Register: maintainer phished](https://www.theregister.com/2025/09/08/dev_falls_for_phishing_email), [Krebs: Shai-Hulud](https://krebsonsecurity.com/2025/09/self-replicating-worm-hits-180-software-packages/), [GitHub: plan for a more secure npm](https://github.blog/news-insights/company-news/our-plan-for-a-more-secure-npm-supply-chain/), [USENIX Security 2025: address poisoning](https://www.usenix.org/conference/usenixsecurity25/presentation/tsuchiya), [CMU CyLab 2026](https://cylab.cmu.edu/news/2026/01/07-blockchain-address-poisoning.html).

## 5. Custody, ledgers and proof of reserves

- **MPC or multisig.** Multisig enforces the policy on chain; MPC signs off chain and can rotate key shares without moving funds. Safe's guidance is that most production custody combines both. Vendor analyses agree the **signing workflow and policy layer** decide safety more than the scheme does (Fireblocks claims over 80% of stolen-fund incidents come from misconfiguration; vendor figure). Bybit and Drift both used multisig.
- **Ledgers.** Practitioners (Modern Treasury, Square's Books) agree: every money event is a balanced journal entry; core fields can't change; the database itself refuses `UPDATE` and `DELETE` on journal tables; corrections are reversing entries; reconciliation runs continuously, not monthly.
- **Proof of reserves.** A plain Merkle tree is not enough for liabilities; a **Merkle sum tree** is needed. Known gaps: an operator can leave accounts out, or pad with **negative balances** (Binance moved to zero-knowledge proofs partly for this); a proof is one moment in time; it says nothing about other debts or whether reserves are pledged elsewhere. An independent attestation of the whole balance sheet is still needed.

**What this changes in the plan.** Ledger (plan 6.1) gets database-enforced immutability, reversing entries only, and reconciliation every block range, not daily. Custody (6.3): MPC for the hot tier, on-chain multisig with a timelock for cold, and the signer policy in front of both. Proof of reserves (6.3): a Merkle sum tree with a proof that no balance is negative, published at least monthly, plus an accountant's attestation.

Sources: [Safe: MPC vs multisig](https://safe.global/blog/mpc-wallet-vs-multisig-what-s-the-difference-), [Fireblocks: MPC vs multisig (vendor)](https://www.fireblocks.com/blog/mpc-wallets-vs-multisig-wallets/), [Modern Treasury: enforcing immutability](https://www.moderntreasury.com/journal/enforcing-immutability-in-your-double-entry-ledger), [Square: Books](https://developer.squareup.com/blog/books-an-immutable-double-entry-accounting-database-service/), [Chainlink: proof of solvency](https://chain.link/blog/proof-of-solvency), [arXiv survey of zero-knowledge applications](https://arxiv.org/pdf/2408.00243), [Binance on zk proof of reserves (vendor)](https://www.binance.com/en/square/post/209981).

## 6. Swaps

Two main defences against front-running ("sandwich") attacks: **intent-based** venues, where the user signs an order and solvers compete to fill it in a batch, and **private routing**, which skips the public mempool. Neither is complete: in March 2026 a transaction sent through a private route may have leaked before inclusion around a $50M swap. The minimum-output limit stays the real protection.

**What this changes in the plan.** The swap gateway (6.2) keeps the minimum output tied to the oracle (built for forwarders) as the hard limit, uses intent-based venues first and private routing second, and never relies on privacy alone.

Sources: [Uniswap: MEV protection](https://blog.uniswap.org/mev-protection), [CoW: MEV and sandwiching](https://cow.fi/learn/mev-sandwiching-and-how-to-avoid-getting-rekt-when-swapping), [DeFiLlama: limits of private routing](https://defillama.com/research/spotlight/sandwich-attacks-private-routing-thorchain-does-differently).

## 7. Stablecoin law, as of December 2026

- **United States.** The GENIUS Act was signed on July 18, 2025. The OCC issued its **final rule on October 21, 2026**: reserves at least equal to coins outstanding at all times, kept fully apart from the issuer's own money; **no interest or yield** to holders; non-bank issuers above $10 billion must move under federal oversight. The Act takes effect at the earlier of 18 months after signing (January 2027) or 120 days after final rules. Money-laundering and sanctions rules are a separate rulemaking with Treasury that hasn't finished. The OCC hasn't yet opened applications.
- **European Union.** The MiCA transition for crypto service providers **ended on July 1, 2026**, with no grace period. Unlicensed firms must have wound down. How MiCA and payment-services law overlap is still being clarified.
- **White-label issuance** exists (Paxos, Bridge's Open Issuance, M0-based stacks, per mostly secondary sources). Circle's counter-argument: a branded coin with no distribution becomes a **stranded asset** nobody else accepts.

**What this changes in the plan.** The stablecoin recommendation (6.5) stands, with a clearer test: launch a Recievr coin only when merchants and customers would hold it. Until then, settling in USDC and USDT is better for merchants. A Recievr coin can't pay yield in the US. Custody and swap features need a licence decision first, which is now pressing in the EU.

Sources: [OCC news release on the final rule](https://www.occ.gov/news-issuances/news-releases/2026/nr-occ-2026-92.html), [Federal Register: OCC GENIUS rule](https://www.federalregister.gov/documents/2026/10/23/2026-21706/implementing-the-guiding-and-establishing-national-innovation-for-us-stablecoins-act-for-the), [Mayer Brown summary](https://www.mayerbrown.com/en/insights/publications/2026/11/occ-finalizes-genius-act-rulemaking), [Goodwin summary](https://www.goodwinlaw.com/en/insights/publications/2026/11/alerts-technology-dcb-occ-issues-final-genius-act-implementing-rule), [ESMA statement on end of transition](https://www.esma.europa.eu/sites/default/files/2026-04/ESMA75-113276571-1679_Statement_on_the_end_of_transitional_periods_under_MiCA.pdf), [CSSF: transition ended](https://www.cssf.lu/en/2026/07/mica-transition-period-for-virtual-asset-service-providers-ended-on-1-july-2026/), [Elvinger Hoss: what comes next](https://elvingerhoss.lu/insights/publications/mica-transitional-period-has-come-end-what-comes-next-casps), [Paxos issuance](https://paxos.com/stablecoin-issuance), [issuance stacks compared (secondary)](https://eco.com/support/en/articles/15484014-circle-vs-bridge-vs-m0-issuance-stacks-compared).

## 8. Landing page

Payment-page research (mostly Stripe's own guides) points to: trust cues **next to** the main button, not in the footer; third-party validation such as press or customer logos once they exist; and a short path from page to sign-up, since that hand-off is where most people drop. Fintech pages commonly show licences and certifications.

**What this changes in the plan.** The security message sits beside "Start in test mode", not in a separate section only. Sign-up starts straight from the hero with an email, no forms before it. No licence, audit or certification badge appears until we actually hold it; the contract audit and licences are the first ones worth showing.

Sources: [Stripe: e-commerce landing page practices](https://stripe.com/resources/more/ecommerce-landing-page-best-practices), [Stripe: checkout screen practices](https://stripe.com/resources/more/checkout-screen-best-practices), [Indie Hackers: fintech landing pages (secondary)](https://www.indiehackers.com/post/how-to-build-a-fintech-landing-page-that-converts-visitors-into-customers-344ee80e6a).

## Limits of this research

- Several sources are vendor material (Fireblocks, ALTCHA, Binance, CoW, Uniswap) or secondary summaries; their numbers are claims, not measurements.
- WazirX and Upbit root causes are disputed or unconfirmed.
- Legal points are summaries of law-firm notes, not legal advice. Each launch country still needs counsel.

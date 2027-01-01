# The standard each part must meet

Five parts are being built: local payments (P2P), protected payments, Solana, cards, and Tron with Litecoin. Each line
below can be passed or failed. A part is switched on only when every line in its own list, in **Security** and in
**Clean code** is **Met**.

**Met**: in the code, with a test. **Part**: some of it. **To build**: ours to do. **Outside**: needs someone who isn't us.

## What the research changed

| Found | So |
| --- | --- |
| Fake payment proof, paying from someone else's account, and reversals are the three ways P2P sellers lose money ([Binance](https://www.binance.com/en/square/post/679873)) | Nothing a buyer sends is evidence. Only money seen arriving, from an account in their own name, pays anyone |
| A Pix payment can be reported as fraud for 80 days, and the money is now followed through later accounts ([Brazil's rule](https://www.riotimesonline.com/brazil-pix-80-day-window-contest-fraud-refund-2026/), [MED 2.0](https://www.pagbrasil.com/blog/pix/med-2-0/)) | "Instant" is not "final". A partner carries that risk, so they must be told, capped while new, and covered (L9) |
| FATF named P2P stablecoin payments through private wallets a key weakness ([March 2026](https://www.fatf-gafi.org/en/publications/Virtualassets/targeted-report-stablecoins-unhosted-wallets.html)) and is pressing countries on offshore providers | Registering offshore doesn't remove the need for an answer in each country served. Identity and sanctions checks come before the account number |
| Solana has a new transaction format, version 1. A reader that doesn't ask for it can't fetch those payments ([Solana](https://solana.com/developers/docs/defi/exchange.md)) | Our reader asked for version 0 only. Fixed (S1) |
| A USDT payment on Tron costs about 64,000 energy to someone who holds USDT and 130,000 to someone who doesn't: about $2 or $4 if burned ([measured November 2026](https://www.dwellir.com/blog/tron-energy-usdt-transfers)) | 1% of a small sale doesn't cover it. Energy must be staked or rented, and there is a smallest payment (T4, T5) |
| Litecoin undid 13 blocks in April 2026 after fake coins came out of its private layer, and businesses that had already accepted them lost out ([Litecoin's report](https://litecoin.com/news/litecoin-mweb-security-incident-postmortem)) | The usual 6 confirmations would have lost money. Litecoin waits longer and comes last (T8, T9) |
| Visa's limit for fraud and disputes fell to 1.5% of payments on April 1, 2026 in most regions ([PayPal's notice](https://developer.paypal.com/braintree/articles/risk-and-security/compliance/network-updates/2026)) | One bad seller could cost every seller their card payments. Each seller has their own provider account (C1) |
| A script on the page around a card box can still steal the card; sending the buyer to the provider's own page avoids most of that ([PCI council](https://www.pcisecuritystandards.org/faqs/1588/)) | Cards are typed on the provider's page, never on ours or in a frame on ours (C2) |
| Most contract losses come from who may call what, and from rules that are wrong, before any coding slip ([OWASP 2026](https://cybersecuritynews.com/owasp-smart-contract-top-10-2026/)) | The audit brief leads with who can do what and where money can go (X1, X2) |

## 1. Local payments (P2P)

**Great means:** a buyer with only a banking app pays in under two minutes, always knows what to do next, and can't lose the money by making an honest mistake.

| # | Requirement | Now |
| --- | --- | --- |
| L1 | No account number is shown until two sources see the partner's dollars locked for this exact order | Part: locked first, and read from the contract; the second source comes with the live connection |
| L2 | Nobody is paid because of a picture, a message or the buyer's word | Met |
| L3 | The transfer must come from an account in the buyer's own name; another name is sent back; an unclear one goes to a person | Met |
| L4 | The buyer's name comes from an identity check, never typed in the checkout. We keep the name and the result, never the document | To build |
| L5 | The price is judged against at least two independent rates that agree within 1% and are under an hour old. Otherwise no offers | To build |
| L6 | The price the buyer agreed to is the most they can be asked for | Met |
| L7 | "I've sent it" can't be missed, says what it does, and still offers help after time runs out | To build |
| L8 | Every state has one plain sentence and one action, survives a reload, and works on a 320 px phone in every language we offer | To build |
| L9 | Partners are told in writing that a transfer can be pulled back after a fraud report; new partners are capped at $50; the 5% held can't be withdrawn while an order is open | Part: capped and held; the wording is missing |
| L10 | Arrivals come from the bank's own signed message where one exists. Each counts once. Typing it in stays possible, but can't settle a dispute alone | Part: counted once; signed bank messages are missing |
| L11 | Never cards, wallets with chargebacks, or any transfer the sender can cancel | Met |
| L12 | The signer sends only the exact contract calls listed in `recievr-local.md` | To build |
| L13 | Partners and buyers are checked against the sanctions list before an order opens, and again when it pays | To build |
| L14 | Each country stays closed until it has a written legal answer. Opening one is a reviewed code change, not a setting | Met |
| L15 | Contract audited, and every finding closed | Outside |

## 2. Protected payments

**Great means:** the buyer sees when their money moves and how to stop it, and an honest seller always gets paid on time.

| # | Requirement | Now |
| --- | --- | --- |
| H1 | Money leaves to the seller or back to the buyer, and nowhere else. No owner, upgrade or pause | Met |
| H2 | The seller sees "paid, protected" and never "yours" until the contract has settled it, seen by two sources | To build |
| H3 | Before paying, the buyer sees: who decides, how long they have to object, and when the seller is paid | To build |
| H4 | Objecting and accepting are both one tap, from the receipt, without an account | To build |
| H5 | Reminders a day before time runs out, to both sides | To build |
| H6 | Both sides add their evidence; the team member who decides never handled the sale; the choice takes a passkey and a reason | To build |
| H7 | A cap for each buyer, and a limit on open objections, so objecting can't be used to avoid paying | To build |
| H8 | It is never offered to someone paying from an exchange, since the money couldn't go back | To build |
| H9 | It can't deploy with a resolver that isn't a contract, or that is also the desk | Part: never the desk |
| H10 | Contract audited, and a legal view on holding customers' money this way in each country | Outside |

## 3. Solana

**Great means:** paid from any wallet or exchange, confirmed in seconds, and the seller needs no SOL.

| # | Requirement | Now |
| --- | --- | --- |
| S1 | Reads every transaction format on the network, version 1 included | Met |
| S2 | Counts only at "finalized", when two providers give the same amounts, sender and result | Met |
| S3 | Amounts come from balance changes before and after, never from reading instructions | Met |
| S4 | USDC and USDT by exact address. Coins with transfer fees, hidden balances or a delegate who can take them back are refused | Met |
| S5 | Every deposit address is proven by two signatures before a buyer sees it | Met here; the signer's side is to build |
| S6 | The seller and the fee are paid in one transaction, all or nothing | To build (signer) |
| S7 | A payout is replaced only after the first can no longer land, checked on both providers. Never sooner | To build (signer) |
| S8 | The seller's address must be an ordinary wallet, already in use, and off the signer's own addresses | Met here; the signer's own check is to build |
| S9 | An alert before the fee wallet's SOL runs out | To build (signer) |
| S10 | The whole path run on Solana's test network with the real signer | Outside: needs the deployed signer |

## 4. Cards, Apple Pay and Google Pay

**Great means:** one button for the buyer, no card data near us, and no single provider that can switch a seller off.

| # | Requirement | Now |
| --- | --- | --- |
| C1 | The seller has their own account with the provider, and is paid by it directly. Recievr never receives card money | To build |
| C2 | The card, Apple Pay or Google Pay is entered on the provider's own page. Our servers, logs and pages never see a card number | To build |
| C3 | At least two providers behind one interface. Adding one changes no other code | To build |
| C4 | Before the buyer leaves for the provider, another can be tried freely. After that, never until the first says for certain it failed or was cancelled | To build |
| C5 | Paid means the provider's own answer to our question, matched on amount, currency and payment. A webhook only tells us to ask | To build |
| C6 | The same payment asked for twice makes one charge | To build |
| C7 | A seller's provider keys are sealed, never shown again, limited to what we need, and removable in one tap | To build |
| C8 | Refunds and disputes show in the same list as every other payment. A card sale is marked "can be reversed" | To build |
| C9 | The seller sees their dispute rate, with a warning at 0.5%, well before the 1.5% limit | To build |
| C10 | Each provider account checked for what it may be used for, and Recievr registered as an agent where the card networks require it | Outside |

## 5. Tron, then Litecoin

**Great means:** USDT on Tron just works, at a cost shown before paying.

| # | Requirement | Now |
| --- | --- | --- |
| T1 | USDT by exact address. A transfer counts only when its result is SUCCESS: failed ones still appear in lists | To build |
| T2 | Counts only once the block is solidified (about a minute), and two providers agree | To build |
| T3 | Addresses are checked with their checksum, and the 0x form of the same address is never shown to a buyer | Part: addresses are made and checked |
| T4 | Energy is staked or rented just before sending, sized for an empty recipient, with a cap on what one send can burn | To build (signer) |
| T5 | A smallest payment that covers the real cost, recalculated when the network's price changes | To build |
| T6 | The seller is paid before the fee is taken, so a failure can only cost us | To build (signer) |
| T7 | The sender and the payout address are checked against the coin's frozen list, and the sanctions list | To build |
| T8 | Litecoin counts after 24 confirmations (about an hour), and never from two nodes on the same software version alone | To build |
| T9 | Coins straight out of Litecoin's private layer go to a person, never credited on their own | To build |

## Security, for all five

| # | Requirement | Now |
| --- | --- | --- |
| X1 | One list per contract of every call, who may make it and where money can go; a test that tries each call as everyone else | Met |
| X2 | Contracts tested for each of OWASP's ten, and written to [EthTrust v3](https://entethalliance.org/specs/ethtrust-sl/v3/) level M as the brief for the auditor | Part: tested for the ones that apply; the brief isn't written |
| X3 | Recievr holds no key that moves money. The signer checks everything again for itself and never takes our word | Met |
| X4 | Money is whole units (`bigint` or cents), rounded against us | Met |
| X5 | Every send has a name; the same name never sends twice, or sends something different | Met |
| X6 | Two independent sources for every fact that moves money. If they differ, it waits | Met for what is live |
| X7 | Everything from outside (network nodes, providers, banks, buyers) is checked for shape and size before use, and refused if anything is off | Met |
| X8 | Each part has its own off switch, off by default, and refuses to start half set up | Met for what exists |
| X9 | Webhooks in: signature checked on the raw bytes in constant time, old ones refused, repeats ignored | To build, one shared way |
| X10 | Names, emails and account numbers sealed at rest, kept no longer than needed, never in logs, and never shown to the other side beyond what a transfer needs | Part: an end date for local payment records is missing |
| X11 | Damage tests: the server dies between any two steps, two servers act at once, a source lies, a message comes twice | Met for local payments; required for each new part |
| X12 | No known weakness rated moderate or worse in what we ship | Met: one low, in the developer tool |

## Clean code, for all five

Measured on January 1, 2027.

| # | Requirement | Now |
| --- | --- | --- |
| K1 | No dead code: nothing exported that nothing uses. Checked on every change | Part: no unused source files; 38 functions and 47 types exported without need |
| K2 | Copied code under 1% | Met: 0.2% |
| K3 | Strictest type checks, no `any`, no silenced errors | Met: strict, none in what we ship |
| K4 | One file, one job. New files under 400 lines; the engine (4,152 lines) doesn't grow: new ways to pay sit beside it | Part |
| K5 | Rules live apart from the network, database and screens, so each can be tested without them | Met |
| K6 | No new dependency without a reason written in the change. Signing code is the language's own or one reviewed library | Met |
| K7 | Comments say why, not what. Names are plain words. No unfinished notes left in code | Met |
| K8 | Customer words: plain, short, no vendor names, no codes, in every language we offer | Met |
| K9 | Checkout stays under 170 KB before paying; anything for one way to pay loads only when chosen | Met today; to hold |
| K10 | Every screen passes the usability check: four widths, light and dark | Met |

## Order

1. Local payments: everything marked "to build", then to the auditor.
2. Solana: the signer's two calls.
3. Cards: two providers.
4. Protected payments, sharing the auditor and the disputes screen with local payments.
5. Tron, then Litecoin.

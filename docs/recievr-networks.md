# Receiving on every network

This is the model for receiving on every network, and for letting a business link its wallet instead of typing addresses.

**Where it stands**

| Network | Status |
| --- | --- |
| Tokens on the 7 EVM networks | Built. Paid out on the network they arrive on, once the business has an address there (2.1) |
| Payments sent on the wrong EVM network | Built: matched on their own (2.2) |
| ETH, BNB, POL, AVAX | Built (5.1). On where a server runs its own nodes (`RECIEVR_PRIVATE_WATCH=0`) |
| Bitcoin | Built (5.3). On where a server has two Bitcoin data services and the signer's `bitcoin` block |
| USDT, USDC and TRX on Tron | Design. Next |
| USDC and USDT on Solana | Recievr's side built and tested, off. Waits for the signer (`docs/recievr-solana-signer.md`) |
| SOL | Design |
| Litecoin | Design |
| Linking a wallet (3) | Design |

A business gives only a wallet address for each network. Nothing asks for an extended public key.

The rule everything below serves: **a network is offered to a customer only when a payment on it is certain to be
seen, credited and delivered.** Anything less is refused before an address is shown.

## 1. The words

| Word | Meaning |
| --- | --- |
| **Rail** | A coin on a network that a customer can pay with, such as USDT on Tron or BTC on Bitcoin. |
| **Payout target** | Where a business receives money for a network: an address, or a linked wallet. |
| **Main payout** | The business's one payout coin and address today (`Merchant.settlement`, such as USDC on Base). |
| **Convert** | Swap the payment into the main payout coin on the same network, then pay out. EVM only. |
| **Same coin** | Pay out the coin the customer paid, on the network it was paid on. |
| **Through Recievr** | A fresh deposit address per payment. The signer forwards the money, less the fee, to the payout target. |

## 2. How each payment reaches the business

Same coin is the default for every network that isn't EVM, because the safe on-chain swaps only exist on EVM
networks. Moving value between networks needs a bridge or an exchange, and bridges are where crypto has lost the
most money. Conversion between networks comes later, per rail, only where an official route exists (Circle's
route for USDC on Solana).

| Rail | Payout | Why |
| --- | --- | --- |
| Tokens on the 7 EVM networks | Convert to the main payout (as today) | Live pools on the same network, checked against oracles. |
| ETH, BNB, POL, AVAX | Convert to the main payout | The signer already converts a native coin (`check.Native`). |
| USDT, USDC on Tron | Same coin, to the business's Tron address | No safe route off Tron. |
| TRX | Same coin | |
| BTC | Same coin, to the business's Bitcoin address | |
| LTC | Same coin | |
| USDC, USDT, SOL on Solana | Same coin; later USDC may convert through Circle's route | |

A business sees one line per network in Getting paid: "Bitcoin: paid to bc1q…7k2". A network with no payout target
is simply not offered at its checkout, so no customer can pay where the business can't receive.

### 2.1 A payout address on each EVM network

The signer's swaps stay on one network, so money can't be moved from the network a customer paid on to another one.
Every EVM network therefore needs its own payout address (`Merchant.networkPayouts`, Payouts in the dashboard). Each has
the main address's checks and 24-hour hold. Until it has one, a network isn't listed at checkout and a price on it is
refused. Before this rule, a checkout listed every network, and a payment on any but the main one was confirmed,
reported to the business as completed, and then could not be paid out.

An address in the business's own wallet is the same on every EVM network. One from an exchange may not be credited on
all of them, so the dashboard fills the address in but never picks the networks.

`crossNetworkPayouts` (engine setting, off) lifts the rule for a future signer that can pay from a float on each network.

### 2.2 Sent on the wrong network

EVM deposit addresses come from one key (`RECIEVR_XPUB_<CHAIN>`, the same value for each EVM network), so an address
belongs to one checkout on all of them. Every open address is watched on every EVM network the server receives on. A
payment on another one than the customer was shown is taken as if they had picked it, when all of this is true:

- the server receives on that network, and its key there owns this exact address (checked, never assumed);
- the business has a payout address on it, past its hold;
- nothing has arrived for the checkout yet, and it isn't a one-time forwarder;
- the coin is a dollar coin, or the same coin that was priced;
- one transfer covers the whole price and is already final. Without this, anyone who saw the address could send a
  cent on another network and move the checkout away from the customer about to pay it.

It then goes through every normal check on that network. `checkout.session.completed` carries `paid_on` and `asked_on`,
and the checkout tells the customer. Anything else worth a dollar or more goes to Customer reports, once per transaction.

If a server's EVM networks use different keys, nothing is matched and a person looks. Tron, Solana and Bitcoin addresses
differ from EVM ones, so this doesn't apply to them.

## 3. Linking a wallet

Typing addresses is how money gets lost: a wrong character, a copied look-alike, an exchange address on the wrong
network. Linking replaces typing with proof.

### 3a. A business links its wallet (for payouts)

1. **Connect.** The business connects a wallet from Getting paid: a browser wallet, a phone wallet by QR code, or a
   hardware wallet.
2. **Read.** The wallet hands over one address for each network it supports. Nothing else is asked for: no account
   public key.
3. **Prove.** For each address the wallet signs a short message naming the business, the network and the time. The
   server checks every signature before keeping anything:

   | Network | Signature |
   | --- | --- |
   | EVM | Personal message (EIP-191); a smart-contract wallet is checked with EIP-1271 |
   | Bitcoin, Litecoin | BIP-322 (works for every address type, including bc1q and bc1p) |
   | Tron | The wallet's message signing (signMessageV2) |
   | Solana | Ed25519 message signing |

4. **Confirm.** The business sees each network and address, and confirms by email code as with any payout change.
   The 24-hour payout lock, the look-alike refusal and the alerts all apply to linked addresses too.

A signed address can't be a typo, can't be a look-alike and can't be an exchange's shared address, so it skips the
test transfer that a typed address on a network without checksums needs. A wallet that can't sign for a network can
still be used by typing its address, with the existing checks.

Stored per project, sealed with the rest of the record:

```ts
type PayoutTarget = {
  chain: ChainId;
  address: string;
  /** How we know the business controls it. */
  proof: { kind: "signature"; scheme: "eip191" | "eip1271" | "bip322" | "tron" | "ed25519"; message: string; signature: string } | { kind: "typed" };
  addedAt: Date;
};
// Merchant gains:
payouts?: Partial<Record<ChainId, PayoutTarget>>;
```

Bitcoin already stores its payout address this way, in `Merchant.coinPayouts` (added on the project's Payouts tab with
a passkey touch, used 24 hours later). `Merchant.settlement` stays as the main payout. Lookups by address use keyed hashes, as every lookup column does.

### 3b. A customer connects a wallet (at checkout)

Sending to an address works from any exchange and stays the main way to pay. For a customer paying from their own
wallet, the checkout can build the transaction for them, so the amount and network are always right:

| Network | How |
| --- | --- |
| EVM | Already designed (wallet mode, needs the audited router) |
| Bitcoin, Litecoin | The wallet signs a payment the checkout prepared, for the exact amount to this checkout's address |
| Tron | The wallet is asked to send the exact USDT amount to this checkout's address |
| Solana | A Solana Pay request with a reference key (section 5.5), so the payment is found without any guessing |

## 4. Through Recievr

Every network works **Through Recievr**:

- a fresh deposit address for every payment;
- the signer pays the money, less the fee, to the business's address.

This works when the customer sends from an exchange, takes the fee in the same transaction, and keeps a business's
sales private from the people who pay it. An earlier idea, Direct payments into the business's own wallet, needed the
wallet's account public key. It is dropped: no business is asked for one.

## 5. Each network

Every network goes through the same parts: a way to make addresses, a watcher read from two providers that must
agree, the engine's rules for what a payment means, and the signer to send. Only what differs is written here.

### 5.1 Native coins on EVM (ETH, BNB, POL, AVAX)

- **Address:** the checkout's ordinary deposit address (from the xpub), never a forwarder. A forwarder can only pass
  tokens on, so a native coin sent to one could never be moved.
- **Watching:** a native transfer leaves no log, so the watcher reads each open address's balance at the
  confirmed block from both providers. A rise is a payment. To report the sender and transaction, it reads the
  blocks in between for transfers to that address, including transfers made inside a contract (exchanges send this
  way), from a provider that can trace.
- **Sending:** the signer converts with the existing native-coin swap. The network fee comes out of the deposit,
  so the quote reserves it, and payments too small to cover it are refused at quote time.
- **Engine:** turn on per network with `nativeDepositChains`.
- **Built:** `NativeWatcher` in `recievr-chain`, the signer's native-coin conversion, and `RECIEVR_NATIVE_COINS`. Reading
  a balance names the address to the node, so it runs only with `RECIEVR_PRIVATE_WATCH=0`, on Recievr's own nodes.

### 5.2 Tron (USDT, USDC, TRX)

- **Address:** from the Tron xpub (already built in `derive.ts`).
- **Watching:**
  - Read TRC-20 transfer events and TRX transfers from two providers.
  - A payment counts only once its block is solidified, after 20 blocks.
  - Read the transaction's result: a failed TRC-20 transfer still shows up in some lists.
- **Sending:** this is the hard part.
  - A TRC-20 transfer burns energy, and a new address has none. The company wallet stakes TRX for energy and
    delegates it to the deposit address just before forwarding, then takes it back. Without that, each forward
    burns several dollars of TRX.
  - A brand-new Tron address must also be activated (a one-time cost) before it can send.
  - The fee and the payout are two separate transfers on Tron. Pay the business first, then take the fee, so a
    failure can only ever cost Recievr.
- **Simpler later step:** a forwarder contract on Tron, like the EVM one, removes activation and per-address energy.
  It ships only after an audit, as the EVM one does.
- **Screening:** the token issuer can freeze an address. Check the deposit's sender and the payout address against
  the issuer's frozen list before forwarding.

### 5.3 Bitcoin (built)

- **Address:** a native SegWit address (bc1q) from the signer's Bitcoin branch (`RECIEVR_XPUB_BITCOIN`), a fresh one
  for every checkout.
- **Watching (`UtxoWatcher`):**
  - Two data services in the Esplora format (`RECIEVR_BITCOIN_ESPLORA`), ideally Recievr's own, must report the same
    output in the same block.
  - Each output is its own deposit, keyed by `txid:output`. Outputs under 1,000 sats are ignored, so dust can't fill
    up or lock a checkout.
  - "Payment seen" shows at once. It counts only after 2 confirmations, 3 above $1,000 and 6 above $50,000.
  - An unconfirmed transaction can be replaced, so it is never treated as paid.
- **Paying out:**
  - Same coin, to the business's Bitcoin payout address, once that address is past its 24-hour hold.
  - Bitcoin is offered at checkout only to a business with that address, for $20 or more, with a live price from two
    sources.
  - The signer (`POST /v1/sweep`) builds one transaction with two outputs: the business and Recievr's fee. It checks
    every input on both data services itself, caps the fee rate and the network fee (at most 10% of the payment),
    saves the signed transaction before sending it, and never replaces it. A retry sends the same bytes.
- **Late, over and under payments:** these follow the existing rules. Each extra output to an open or recently
  closed address is credited or refunded the same way as on EVM.

### 5.4 Litecoin

- **Address and watching:** the same as Bitcoin, with Litecoin's address format (ltc1q) and confirmations.
- **MWEB (private) transfers:** these can't be seen by a watcher. The checkout says to send a normal transfer. A
  private transfer is reported to a person, never credited silently.

### 5.5 Solana (USDC, USDT, SOL)

**Built for USDC and USDT, and off until the signer can send** (`SolanaWatcher` and `SignerAddresses` in `recievr-chain`,
`startDirect` in the engine). What was built differs from the first design below in three ways: the customer's wallet makes
the token account, so nobody can drain Recievr's SOL by opening checkouts; the signer proves each address with a pinned key;
and the business is paid straight from the deposit address, so customer money is never pooled. The signer's part is in
[recievr-solana-signer.md](recievr-solana-signer.md).

- **Address:** Solana keys can't be derived from a public key.
  - The signer makes each deposit key from its own seed and gives the API only the address. This still keeps the
    rule that the API and engine never hold a private key.
  - A deposit address needs a token account before it can receive USDC or USDT. The company wallet creates it at
    quote time and gets the deposit back when the account is closed.
- **Paying from a wallet:** a Solana Pay request adds a unique reference key to the payment, so it is found by that
  key and paid straight to the business's address. Nothing needs forwarding.
- **Watching:** read each deposit token account and reference key at "finalized" (about 13 seconds) from two
  providers. Read the transaction's token balance changes rather than trusting the instruction list.
- **Sending:** the company wallet pays the network fee (Solana lets another account pay it). The payout and the
  fee go in one transaction, so they succeed or fail together.

## 6. What changes in the code

| Part | Change |
| --- | --- |
| `recievr-core` catalog | `RECEIVING_CHAINS` grows network by network. Each chain gains a minimum payment. |
| `recievr-core` | An address check per family: bech32 or bech32m, Tron base58check, and a valid point for Solana. |
| `recievr-engine` | `Merchant.payouts`. The quote picks a payout mode (convert or same coin), and a rail with neither is refused. The frozen quote records the payout target, like `payTo`. Deposits are keyed by `chain:txid:index` for every family. |
| `recievr-chain` | One watcher interface with a version per family (EVM logs, EVM balance, Tron, Bitcoin-style, Solana). Each goes behind the two-provider check, `WitnessGate`. |
| `recievr-api` | Linking endpoints with signature checks. Watched lists per network, from configuration. An alarm when a network's watcher falls behind, which takes that network off the checkout automatically until it catches up. |
| Signer (Senfive repo) | New sends: Tron with energy delegation, Solana with a fee payer (Bitcoin's is built). Each has the signer's own independent checks, as the EVM sends do today. |
| Dashboard | A Link a wallet screen. One payout line per network (Bitcoin's is built, on the Payouts tab). |
| Checkout | The networks come from the server, as today. Wallet payments on Bitcoin, Tron and Solana. |

## 7. Safety rules for every network

1. **Offered only when the whole path works:**
   - the network is in `RECEIVING_CHAINS`;
   - the server watches it, with two providers that agree;
   - its watcher is up to date;
   - the business has a payout target for it, or the coin can convert.

   If any check fails, the network is removed from the checkout. It is never shown and left to fail.
2. **Late payments are watched:** a payment address is watched for the late-payment window after its checkout
   closes, as it is today.
3. **The signer holds every deposit key**, so a wrong coin sent to a deposit address can always be recovered by a
   person. This is why native coins never go to a forwarder.
4. **Real transactions decide.** Money counts only from a transaction both providers report, after the
   confirmation count for its amount, never from an internal flag.
5. **Payout addresses:**
   - The 24-hour lock, the look-alike refusal, the alerts and the kill switch cover every network.
   - Large payouts need a second approval.
   - A flagged payment is held.
6. **Fees can't lose a payment:** a network's fee is always paid either from the payment or by the company wallet,
   never left unfunded.

## 8. How each network goes live

For each network, in this order, with nothing skipped:

1. **Unit tests** for address making, the watcher, and the engine's rules: paid, under, over, late, twice, a
   reorg, a replaced transaction, and a frozen sender.
2. **Sandbox:** the simulator gains the network's family, so test mode covers it end to end.
3. **Public test network:**
   - Bitcoin signet or testnet4, Litecoin testnet, Tron Nile and Solana devnet.
   - Each payment goes end to end through the real signer.
4. **Real money, small:** a few $5 payments sent from a wallet and from an exchange, each followed to the business's
   wallet and checked against the network itself.
5. **On for everyone:** add the network to the server's watched list. The checkout and the site pick it up
   automatically.

**Order:**
1. Native EVM coins. Built.
2. Bitcoin. Built.
3. USDT on Tron, for the volume. Next.
4. Solana.
5. Litecoin.

## 9. What the owner needs to provide

- **Node providers:** two for each network, one of them ideally Recievr's own node (Bitcoin and Litecoin nodes are
  cheap to run).
- **Network access:** permission for the build environment to reach those providers and the test networks.
- **Tron:** a staking budget in TRX for energy.
- **The signer:** approval to extend it (it lives in the Senfive repo).

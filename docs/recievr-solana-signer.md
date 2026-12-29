# Solana: what the signer must do

Recievr's side of Solana is built and off. It stays off until the signer (Senfive repository, `services/signer`) offers the
two calls below. The signer is the only thing that holds keys or moves money, so its checks stand on their own: it never
takes Recievr's word for anything it can check itself.

Working reference for the behaviour: `standInSigner` in `services/recievr-api/test/solana.test.ts`.

## Keys

| Key | Holds money | Notes |
| --- | --- | --- |
| Deposit keys | Yes, briefly | Ed25519, derived from the signer's own seed on a branch used for nothing else (SLIP-0010, hardened: `m/44'/501'/index'/1'`). Never leave the signer |
| Address key | No | Signs deposit addresses only. Its public key is pinned in Recievr as `RECIEVR_SOLANA_SIGNER_KEY`. Not a deposit key, not the fee wallet |
| Fee wallet | SOL for network fees, and Recievr's fee in USDC or USDT | Its address is `RECIEVR_HOT_SOLANA` in Recievr and in the signer's own settings. Never the source of a payout |

Both calls come in as today: mutual TLS, plus the HMAC and timestamp headers.

## `POST /v1/solana/address`

Request: `{ "index": 41 }`. Answer: `{ "address", "attestation", "possession" }`.

Both signatures (base58) are Ed25519 over these exact bytes, with single line feeds and no trailing one:

```
recievr solana deposit address v1
index: 41
address: <address>
```

- `attestation` is by the address key. `possession` is by the deposit key itself.
- The same index always gives the same address. Refuse an index that isn't a whole number from 0 to 2^31 - 1.
- Neither key may ever sign this text for any other purpose.

Recievr refuses an address unless both signatures are right for the index it asked for, so a tampered connection can't
swap in another address.

## `POST /v1/solana/pay`

```json
{
  "idempotencyKey": "direct:sess_...",
  "chain": "solana",
  "token": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "source": { "address": "...", "index": 41 },
  "to": "<business wallet>",
  "toAmount": "99000000",
  "feeTo": "<fee wallet>",
  "feeAmount": "1000000"
}
```

Answer: `200 { "txHash" }` (the transaction signature), or `202 { "pending", "reason", "approvalId"? }` for "not yet".

**Check, in this order, and refuse on any failure:**

1. `token` is USDC or USDT on Solana, by exact address.
2. The key at `index` gives `source.address`.
3. `feeTo` is the fee wallet in the signer's own settings.
4. `to` is not the fee wallet, a deposit address, or `source`, and is a wallet that exists (owned by the system program), on both of the signer's own providers.
5. The source's token account holds at least `toAmount + feeAmount`, finalized, on both providers.
6. The fee is no more than the signer's own cap. The existing payout limits, approvals and pause apply.
7. The same key seen before with a different body is refused.

**Build one transaction, all or nothing:**

- The fee wallet pays the network fee, with a cap on the priority fee.
- Create the business's and the fee wallet's token accounts if missing (idempotent instruction).
- Two `TransferChecked` instructions, with the coin's decimals: business, then fee.
- Close the source's token account to the fee wallet only when nothing is left in it. Creating accounts costs SOL; this returns it.
- No other instruction. No durable nonce. A recent blockhash only.

**Never pay twice:**

- Save the signed transaction, its signature and its last valid block height before sending it.
- Asked again with the same key: if it landed, answer with the same signature. If it can still land, send the same bytes again and answer with the same signature.
- Sign a replacement only when the block height is past the last valid one on both providers, at finalized, **and** neither shows the first transaction with full history search. Then save the replacement before sending.

Recievr asks again with the same key after five minutes without seeing the payout, and accepts any signature it was given.

## Turning it on

1. The signer's two calls, reviewed by someone who didn't write them.
2. The whole path on Solana's test network with the real signer. Recievr refuses any network but the main one, so point a test build at the test network's first block (`checkSolanaNodes`).
3. In Recievr, all of these. It refuses to start if any is missing or wrong:

   | Setting | Value |
   | --- | --- |
   | `RECIEVR_SOLANA` | `1` |
   | `RECIEVR_SOLANA_RPC` | Two providers from different companies, comma separated. The first ideally your own node |
   | `RECIEVR_SOLANA_SIGNER_KEY` | The address key's public key |
   | `RECIEVR_HOT_SOLANA` | The fee wallet, holding some SOL |
   | `RECIEVR_PRIVATE_WATCH` | `0` |

4. A few $5 payments, from a wallet and from an exchange, each followed to the business's wallet.
5. An alert when the fee wallet's SOL runs low. Payouts wait, and nothing is lost, but nobody is paid until it is topped up.

## Known limits

- USDC and USDT only, and only the coin the business is paid in. Nothing is swapped on Solana.
- A payment sent to a token account the customer made themselves for our address, instead of the standard one, isn't seen. Wallets and exchanges use the standard one.
- Circle and Tether can freeze an account. A frozen deposit can't be paid out by anyone.
- Test mode doesn't simulate Solana yet.

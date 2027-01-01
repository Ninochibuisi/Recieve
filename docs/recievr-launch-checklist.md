# Launch checklist

Work through the steps in order. Each one says what to do, and what you should see before moving on. Settings named `RECIEVR_…` go in the API server's environment (the full list with notes is in `services/recievr-api/.env.example`). The signer's settings go in its config file (`services/signer/deploy/config.example.json` in the Senfive repo).

## 1. Deploy the new code

- [ ] Deploy Recieve `main` (includes #24 and #25) to the live server, the sandbox server and the dashboards.
- [ ] Deploy the signer from Senfive `main` (includes #56) on its own machine.
- [ ] Restart both. The signer's current config keeps working: Bitcoin stays off until step 5.

**Check:** both start without errors. A log line `bitcoin is off` is normal until step 5.

## 2. Confirm the live server

- [ ] Open https://app.recievr.com/app/api/options.

**Check:** it shows `"mode":"live"`.

- [ ] Sign in at https://app.recievr.com with your own account.

**Check:** you reach Home. The Test mode switch works both ways.

- [ ] On the server, remove the old automatic starter limits. Run it first without `--apply` and read the list it prints:

```bash
pnpm recievr limits drop-starter
```

```bash
pnpm recievr limits drop-starter --apply
```

**Check:** the second run lists the same businesses, and a third dry run lists none.

## 3. Stablecoins (USDC and USDT): ready after step 1

Nothing more to set if the server already took payments before. For each network you want:

- [ ] `RECIEVR_XPUB_<CHAIN>`, `RECIEVR_HOT_<CHAIN>`, `RECIEVR_VAULT_XPUB_<CHAIN>`
- [ ] `RECIEVR_RPC_<CHAIN>` and `RECIEVR_WITNESS_RPC_<CHAIN>` (a second node from a different provider)

**Check:** make a $1 live checkout from your own project and pay it in USDC. It shows confirmed, the webhook arrives, and the payout reaches the project's wallet within 6 hours (payouts wait a random 30 minutes to 6 hours so they can't be matched to orders).

- [ ] Use the same `RECIEVR_XPUB_<CHAIN>` value for every EVM network, so payments sent on the wrong one are matched.
- [ ] In each project's Payouts, add a payout address on every network customers should be able to pay on.
- [ ] Before opening to more businesses, look for payments marked failed: any paid on another network than the project's main one before this release is still on its deposit address and needs a person.

**Check:** a checkout lists only those networks, once their 24-hour hold is over.

## 4. Each network's own coin (ETH, BNB, POL, AVAX)

- [ ] Run your own nodes for those networks (watching a coin names the address to the node, so a public node would learn it).
- [ ] Set `RECIEVR_PRIVATE_WATCH=0` and point `RECIEVR_RPC_<CHAIN>` at your nodes.
- [ ] Leave `RECIEVR_NATIVE_COINS=1` (the default).
- [ ] In the signer config, the `recieve-api` client's `ops` includes `convert`.

**Check:** the checkout lists ETH on those networks. A small ETH payment confirms and is paid out in the project's stablecoin.

## 5. Bitcoin

On the signer machine:

- [ ] Run `signer keystore-new` (or read it from your existing keystore) and note the **Bitcoin xpub** it prints.
- [ ] Choose Recievr's own Bitcoin fee address (a wallet you control, not the signer's).
- [ ] Add the `bitcoin` block to the signer config:
  - `network`: `mainnet`
  - `branch`: `m/84'/0'/0'/0`
  - `expectXpub`: the Bitcoin xpub from above
  - `esplora`: two data services on different hosts (your own electrs or mempool, ideally)
  - `feeAddress`: the fee address
  - limits: `maxSatPerVb`, `minConfirmations` (2 or more), `maxSats`, `approveAboveSats`, `dailySats`
- [ ] Add `sweep` to the `recieve-api` client's `ops`.
- [ ] Restart the signer.

**Check:** it starts. It refuses to start if the xpub doesn't match, the fee address is wrong, or a data service doesn't answer.

On the API server:

- [ ] `RECIEVR_XPUB_BITCOIN`: the same Bitcoin xpub
- [ ] `RECIEVR_HOT_BITCOIN`: the same fee address
- [ ] `RECIEVR_BITCOIN_ESPLORA`: the same two services, comma separated
- [ ] `RECIEVR_PRIVATE_WATCH=0`
- [ ] Restart.

**Check:** the API log no longer says `bitcoin is off` (if it does, it says why). Then on your own project's Payouts tab, add a Bitcoin payout address (passkey touch). After 24 hours, a $20 or larger checkout offers BTC. Pay one: it confirms, and the Bitcoin arrives at that address in one transaction.

## 6. Owner dashboard

- [ ] Open the owner dashboard and sign in with your passkey.

**Check:** the Overview shows Checks (all zero, or each one you can explain) and Businesses and people with real counts.

- [ ] Open Security and make sure both owners have a passkey and a recovery address.
- [ ] Check that `RECIEVR_SMTP_URL` works: signing in sends you an alert email.

## 7. First businesses

- [ ] Invite one real business. They sign up, add a project with their wallet address only, and take one small live payment.
- [ ] Suggest they use a deposit address from their exchange account if they want the most privacy.
- [ ] Watch the Overview's Checks for the first week, every day.

## Before larger volume

These aren't needed for the first businesses, but should be done before taking larger amounts:

- [ ] Run your own Bitcoin data services instead of public ones.
- [ ] Test the signer against each real network with small amounts.
- [ ] Add a sanctions address list (`RECIEVR_BLOCKLIST_FILE`).
- [ ] Get an outside security review of the signer and the API.
- [ ] Get legal advice on licensing in the countries you serve.

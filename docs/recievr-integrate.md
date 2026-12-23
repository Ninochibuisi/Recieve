# Using Recievr in your own projects

Recievr runs as **one server you own**. Every site or app you have (Senfive, a shop, a SaaS) is a *project* on that server, with its own API key, webhook secret and settlement wallet. Nobody else can sign up: projects are added on the server itself.

```
 your site's server ──(secret key)──▶ Recievr server ──▶ chain nodes
        ▲                                 │
        └────(signed webhook)─────────────┘
 customer's browser ──▶ hosted checkout page (served by the Recievr server)
```

## 1. Run the server once

```bash
pnpm recievr data-key new --id k1
```

Put the printed value in `RECIEVR_DATA_KEY` and keep a copy somewhere safe, offline. Without it the records can't be read. Then set the rest of `services/recievr-api/.env.example`:

| Setting | What it's for |
| --- | --- |
| `DATABASE_URL` or `RECIEVR_DATA_DIR` | Postgres, or a local folder for a single server |
| `RECIEVR_DATA_KEY` | Encrypts every record at rest (required in production) |
| `RECIEVR_PEPPER` | 32+ random characters; hashes API keys |
| `RECIEVR_CHECKOUT_ORIGIN` | The https origin the checkout page is served from, e.g. `https://pay.yourdomain.com` |
| `RECIEVR_XPUB_<CHAIN>` | Public keys for deposit addresses (never a private key; it is refused) |
| `RECIEVR_HOT_<CHAIN>`, `RECIEVR_SIGNER_URL`, `RECIEVR_SIGNER_KEY` | The signer: the only thing that moves funds |

```bash
NODE_ENV=production pnpm --filter @recievr/api start
```

## 2. Add a project per site

The easiest way is the owner dashboard (below). The command line does the same:

```bash
pnpm recievr projects add --name "Senfive" --domain senfive.com \
  --webhook https://senfive.com/api/recievr --origin https://senfive.com \
  --settle arbitrum:USDC:0xYourWallet \
  --single-address         # live: payouts go to this one address. Optional instead: --settle-xpub xpub...
```

It prints the API key and webhook secret **once**. Put them in that site's server secrets.

Other commands:

```bash
pnpm recievr projects list
```

```bash
pnpm recievr projects rotate-key <project id>
```

With a local data folder, stop the server before running these; only one process can open the folder. With Postgres they run any time.

## The owner dashboard

One place to add projects and run them: payments, payouts, webhooks, keys, settlement address, pause.

There is no password. You sign in with your email and a passkey: Face ID, a fingerprint, your device PIN or a security key. At most two owner emails can exist, and they are added on the server only.

**Where it lives.** The API serves the dashboard on 127.0.0.1:8788. Put a reverse proxy (Caddy, nginx) on a subdomain only you know, for example `desk-7k2.recievr.com`, forwarding to it, and set:

```bash
RECIEVR_DASHBOARD_ORIGIN=https://desk-7k2.recievr.com
RECIEVR_TRUST_PROXY=1
RECIEVR_SMTP_URL=smtps://user:pass@smtp.example.com:465
RECIEVR_ALERT_FROM="Recievr <alerts@recievr.com>"
```

Checkout and the API go on `pay.recievr.com`. Passkeys belong to the dashboard's host name, so pick it once.

**Add yourself**, on the server:

```bash
pnpm recievr owner add --email you@example.com
```

It prints, once:

- a setup link that works once and expires in 30 minutes: open it and create your passkey,
- a backup authenticator key: add it to an authenticator app,
- ten recovery codes: print them or keep them in a password manager.

Restart the API; the dashboard starts with it. Then sign in at your subdomain with your email and passkey. Add a second passkey on another device from Security straight away.

**What keeps it safe**

- Only listed emails can sign in, and the sign-in form looks the same for any email, so it never reveals who the owners are.
- A passkey can't be phished: it only works on the real dashboard address. The device must check your face, fingerprint or PIN. A copied passkey is detected and refused.
- 5 tries per address in 15 minutes, and sign-in locks for everyone after 20 failures.
- Sessions end after 30 minutes idle, 12 hours at most. Removing a passkey signs out every other session.
- Anything touching keys or money (new project, new key, settlement address, pause, cancel a payout) asks for your passkey again, at that moment.
- Changing the recovery address needs your passkey or a code from your authenticator app, and the old address is told. Adding a passkey needs an existing passkey.
- Approving a payout also needs the project's approval key, which the dashboard never stores.
- A new settlement address can't receive for 24 hours; look-alike addresses are refused.
- Every sign-in, refusal and change is emailed to you and written to an encrypted activity log.

**Lost every device?** Choose "Recover access" on the sign-in page and enter a code from your authenticator app together with one recovery code. That opens a 15-minute window that can only add a new passkey. If you also lost the authenticator and codes, on the server: `pnpm recievr owner reset-backup --email you@example.com`, then `pnpm recievr owner link --email you@example.com` for a fresh setup link.

## How a payment is matched

- **Coin first, then network.** The customer picks a coin (USDC, USDT, ETH, BTC...) and then the network to send it on. Each network shows its usual fee (low, medium or high) and how long it takes to confirm, cheapest first. A coin on one network skips that step.
- **Only reliable networks.** Ethereum, Arbitrum, Base, Optimism, Polygon, BNB Chain, Avalanche, Tron, Solana, Bitcoin and Litecoin: years of operation without long outages, withdrawals from the large exchanges, and deep stablecoin liquidity. The list is `CHECKOUT_CHAINS` in `packages/recievr-core/src/catalog.ts`; a quote on any other network is refused. **Payments are received today only on the EVM ones** (`RECEIVING_CHAINS`: Ethereum, Arbitrum, Base, Optimism, Polygon, BNB Chain and Avalanche), in tokens, not in a network's own coin. Tron, Solana, Bitcoin and Litecoin have no deposit watcher yet, so the engine never gives out an address on them.
- **One address, one checkout, ever.** Each checkout gets a new deposit address, derived from the wallet's public key with a counter that only goes up. No address is handed out twice, and the database refuses a second owner for one. If the customer switches coin on the same network, they keep their checkout's address.
- **It expires.** A checkout is open for 60 minutes, and its address is shown only while it is open, with a countdown ("For this payment only. Expires in 59:12"). After that the page hides it and says not to send to it. The price for a token is held for 15 minutes and refreshes on its own; paying from a connected wallet holds it for 2 minutes.
- **Late payments.** For 7 days after a checkout closes, its address is still watched, so a payment already on its way (a slow exchange withdrawal) is still matched and completes the order. After that the address is retired: never shown, never reused and no longer watched. Funds sent to a retired address still belong to you (it comes from your key) but are not matched to an order automatically; handle them as a manual refund.
- **Confirmation.** The checkout completes once the payment is final on its chain (for example 2 blocks on an L2, more for large amounts). You get `checkout.session.payment_detected` the moment it is first seen, then `checkout.session.completed` when it is final. Only fulfil on `completed`.
- **A little short.** A payment up to $1 or 2% of the price short, whichever is smaller, counts as paid. This covers the fee some exchanges take from a withdrawal. Amounts under $1 sent on their own are ignored.
- **More short than that.** You get `checkout.session.underpaid` with `received_cents` and `shortfall_cents`. For dollar stablecoins, the customer's page shows what is missing and asks them to send the rest to the same address; when it arrives the order completes as usual. Otherwise contact the customer, or refund what arrived.
- **Too much.** The payment completes, and `checkout.session.completed` carries `overpaid_cents` so you can refund the extra if you want to.
- **Paid twice.** The first payment completes the order; you get `checkout.session.refund_due` for the second.

## 3. Take a payment (server)

Copy `packages/recievr-node/src/index.ts` into the project, or depend on `@recievr/node` inside this repo. It is one file with no dependencies.

```ts
import { Recievr } from "@recievr/node";

const recievr = new Recievr({ apiKey: process.env.RECIEVR_API_KEY!, });

// the price comes from your database, never from the browser
const checkout = await recievr.sessions.create({ amountCents: order.totalCents, reference: order.id });
// send the customer to checkout.checkoutUrl, or open it over your page (step 4)
```

A full Next.js example (start a checkout and receive the webhook) is in `packages/recievr-node/examples/next-app-router.ts`. Express is the same idea:

```ts
app.post("/api/recievr", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const event = await recievr.webhooks.verify(req.body, req.headers["recievr-signature"], process.env.RECIEVR_WEBHOOK_SECRET!);
    if (event.type === "checkout.session.completed") {
      const s = await recievr.sessions.retrieve(String(event.data.session_id));
      if (s.state === "settled" || s.state === "paid") await markPaid(s.reference, event.id);
    }
    res.sendStatus(204);
  } catch {
    res.sendStatus(400);
  }
});
```

Rules that keep you safe:

- **Fulfil from the server, never from the browser.** The browser callback only updates the screen.
- **Verify the raw body.** Parse JSON only after `verify` succeeds.
- **De-duplicate on `event.id`.** Deliveries are at least once.
- **Read the session back before shipping.** The webhook tells you to look; the session is the record.

## 4. Show the checkout (browser)

Redirect to `checkoutUrl`, or open it over your page:

```ts
import { Recievr } from "@recievr/js";

Recievr.open(
  { url: checkoutUrl, onComplete: () => location.assign(`/orders/${id}`) },
  ["https://pay.yourdomain.com"], // your checkout origin; any other URL is refused
);
```

The page can only be framed by the origins you gave with `--origin`.

## 5. Send money out (optional)

```ts
const dest = await recievr.destinations.create({ chain: "arbitrum", symbol: "USDC", address: "0x...", label: "Treasury" });
// usable 24 hours later, so a stolen key can't redirect money at once
const payout = await recievr.payouts.create({ destinationId: dest.id, amount: "250.00", reference: "rent-dec" });
// above the approval limit it waits for: recievr.payouts.approve(payout.id, approvalKey)
```

Fund payouts by sending USDC to `await recievr.balance.topUpAddress("arbitrum")`.

## Checkout states

| State | Meaning | What to do |
| --- | --- | --- |
| `open`, `awaiting_payment` | Customer is choosing or hasn't paid | Nothing |
| `confirming` | Payment seen, waiting for the chain to make it final | Show "processing" |
| `paid`, `converting`, `forwarding` | Final; being converted and sent to you | You can fulfil |
| `settled` | Money is in your wallet | Fulfil |
| `underpaid` | Not enough arrived; a top-up to the same address still completes it | Wait, ask for the rest, or refund |
| `expired` | Nothing arrived in time; a late payment still completes it | Offer a new checkout |
| `held`, `failed`, `refunded` | Needs a person, or returned | Check the project's records |

## Try every outcome in the sandbox

A sandbox server is a separate Recievr server with its own database, started with `RECIEVR_SANDBOX=1` and `RECIEVR_SANDBOX_CONFIRM=no-real-money`. It holds no signer, no swap router and no real chain, and it refuses to start on a database a live server has used. With a test key you can play any outcome through the normal checkout path, so your webhook route gets exactly the events a real payment sends:

```ts
const checkout = await recievr.sessions.create({ amountCents: 4900, reference: "order-1" });
const s = await recievr.test.simulate(checkout.id, "paid"); // s.state === "settled"
```

| Outcome | Ends as | Webhooks |
| --- | --- | --- |
| `paid` | `settled` | `checkout.session.completed`, `payout.settled` |
| `overpaid` | `settled`, with the extra noted | the same as paid |
| `underpaid` | `underpaid` | `checkout.session.payment_detected`, `checkout.session.underpaid` |
| `expired` | `expired` | `checkout.session.expired` |
| `reorged` | back to `awaiting_payment` (the payment vanished from the chain) | `checkout.session.payment_detected` |
| `held` | `held` (the payer was flagged) | `checkout.session.held` |

The SDK refuses a live key before sending anything, and a live server has no simulation route at all, so it answers "not found". Test checkouts show a Test mode banner, and their links start with `cs_test_`.

Both servers can sit behind one address: the gateway sends test keys and test checkouts to the sandbox and everything else to live, and refuses a request it can't place. Your code keeps one base URL and only the key changes.

## Payouts arrive in batches

Your money leaves your own Recievr wallet after a random wait of 30 minutes to 6 hours, together with your other waiting payments, in one transfer. You still get one `payout.settled` per order:

```json
{ "type": "payout.settled", "data": { "session_id": "sess_...", "amount": "128305250", "fee": "644750",
  "tx_hash": "0x...", "batch_id": "fwd_...", "batch_size": 3, "batch_amount": "512004100" } }
```

Where Recievr runs the tunnel on your chain, the money doesn't wait: it goes from the customer's payment address straight to your wallet in one transfer, with no batch. Those events carry `"direct": true` and no batch fields. The fee is 1% either way.

### A coin sent to the wrong place

A checkout paid through the tunnel has its own one-time payment address, made by a contract that can only ever pay you. If a customer sends a coin there that can't be converted, you can take it back yourself. `GET /v1/sessions/{id}` and every webhook for that checkout carry what you need:

```json
"forwarder": { "chain": "arbitrum", "address": "0x...", "factory": "0x...", "ref": "0x...",
  "payout_address": "0x...", "token": "0x..." }
```

From your payout wallet, call `rescue((ref, payout_address, token), coin)` on `factory`. The coin goes to your payout address, less the 1% fee. Nobody else can call it. Checkouts paid without the tunnel have `"forwarder": null`.

### Wallet payments and a new payout address

When you change your payout address, it waits 24 hours before money goes straight to it. During that time customers can still pay by sending to an address (that money is held and sent on once the wait ends), but paying from a connected wallet is turned off for your checkouts.

`amount` is this order's part. `batch_amount` is what the transfer carried in total; it equals the sum of `amount` over the orders with the same `batch_id`. Fulfil on `checkout.session.completed` as before: batching only changes when the money reaches you, not when the payment is final.

## Keys with less power

Your main secret key can do everything. Where a system only needs part of that, make a restricted key in the dashboard (Project, Keys, New restricted key) and give it only what it needs:

| Scope | Allows |
| --- | --- |
| `sessions:write` | Start checkouts |
| `sessions:read` | Read checkouts |
| `payouts:read` | Destinations, balance, payout status |
| `payouts:write` | Add destinations, top-up addresses, create and cancel payouts |

Approving a payout always needs the main key plus the approval key. A request outside the key's scopes gets `403`. Revoked keys stop working at once.

## Alerts about your project

Subscribe to these on the same webhook endpoint. Treat any you didn't expect as a takeover attempt: rotate your main key and change the payout address back. A changed address can't receive money for 24 hours, so there is time.

- `project.payout_address_changed`: `previous_address`, `new_address`, `usable_from`
- `project.payout_destination_added`
- `project.api_key_created`, `project.api_key_revoked`: `key_id`, `label`, `scopes`

## Check your webhook from the dashboard

Each project page has a setup guide. Send test event posts one signed `webhook.test` event to your webhook address now, and says in plain words what your server did with it. It isn't queued or retried and carries no payment. Answer it with success once the signature checks out; a working address is remembered until you change it.

## Refer another shop

Your checkout footer links to Recievr with your referral code. A shop that signs up with it (`referral_code` when the project is created) earns you 20% of Recievr's fee on their settled payments for 12 months. Your dashboard shows the code and what each referred shop has earned you.

## Let your AI assistant do it

`packages/recievr-mcp` is a small MCP server for coding assistants. Add it to your assistant and ask it to "add Recievr to my app": it reads the guide, writes the two routes for your framework (Next.js, Express, Fastify, Flask, Django, PHP or Laravel, Rails), checks webhook deliveries and makes test checkouts so you can try a payment end to end.

```json
{
  "mcpServers": {
    "recievr": {
      "command": "npx",
      "args": ["tsx", "/path/to/recievr/packages/recievr-mcp/src/main.ts"],
      "env": { "RECIEVR_API_KEY": "rcsk_test_...", "RECIEVR_WEBHOOK_SECRET": "..." }
    }
  }
}
```

It works with test keys only. A live key is refused before anything is sent, keys are read from this configuration and never typed into the chat, and live webhook events are not shown.

## Privacy

What stays private to you, and what a public chain always shows, is covered in `docs/recievr-privacy.md`.

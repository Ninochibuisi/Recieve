# Recievr developer guide

Everything you need to take crypto payments with Recievr, send payouts, and run the signer that moves the money. Start with the quickstart; the rest is reference.

- **Accept payments in your app:** read [Quickstart](#quickstart), [Authentication](#authentication), [API reference](#api-reference) and [Webhooks](#webhooks).
- **Run your own Recievr server:** also read [Running the server](#running-the-server) and [Environment variables](#environment-variables).
- **Run or integrate the signer:** read [The signer](#the-signer).

## Contents

1. [How it fits together](#how-it-fits-together)
2. [Quickstart](#quickstart)
3. [Authentication](#authentication)
4. [API reference](#api-reference)
5. [Webhooks](#webhooks)
6. [Errors, limits and retries](#errors-limits-and-retries)
7. [Testing in the sandbox](#testing-in-the-sandbox)
8. [Running the server](#running-the-server)
9. [Environment variables](#environment-variables)
10. [The signer](#the-signer)
11. [Renamed headers and settings](#renamed-headers-and-settings)
12. [Checklist before going live](#checklist-before-going-live)

## How it fits together

```
 your server ──(API key, HTTPS)──▶ Recievr API ──(HMAC, private network, mTLS)──▶ signer ──▶ chains
      ▲                                │
      └──────(signed webhook)──────────┘
 customer's browser ──▶ hosted checkout page (served by the Recievr API)
```

| Part | What it does | Where the code is |
| --- | --- | --- |
| Recievr API | Checkouts, payouts, balances, webhooks, the hosted checkout page, the owner dashboard | `services/recievr-api` (Recievr repo) |
| Server SDK | One file, no dependencies, for your server | `packages/recievr-node/src/index.ts` (Recievr repo) |
| Browser embed | Opens the checkout over your page | `packages/recievr-js` (Recievr repo) |
| Signer | The only thing that can move funds. Holds the keys, checks every request, signs only what passes | `services/signer` (Senfive repo) |

Recievr itself never holds a private key. Your server never talks to the signer; only the Recievr API does.

## Quickstart

You need a project on a Recievr server. On recievr.com you can make one yourself: sign up at https://app.recievr.com with your email and a passkey, create a project, and copy its test keys. Nobody has to approve that, and going live comes later, from the same dashboard. On a server you run yourself, the owner creates the project in the owner dashboard or with `pnpm recievr projects add`. Either way you get two values, shown once:

- an **API key** (`rcsk_test_...` for the sandbox, `rcsk_live_...` for real money)
- a **webhook secret** (`whsec_...`)

Store both in your server's secrets:

```bash
RECIEVR_API_KEY=rcsk_test_...
RECIEVR_WEBHOOK_SECRET=whsec_...
# only if you run your own Recievr server; the default is https://pay.recievr.com
RECIEVR_API_BASE_URL=https://pay.example.com
```

### 1. Install the SDK

Copy `packages/recievr-node/src/index.ts` into your project (for example as `lib/recievr.ts`). It runs on Node 18+, Bun, Deno and edge runtimes. Prefer raw HTTP? Every call below also has a `curl` example.

### 2. Start a checkout

```ts
import { Recievr } from "./lib/recievr";

const recievr = new Recievr({
  apiKey: process.env.RECIEVR_API_KEY!,
  baseUrl: process.env.RECIEVR_API_BASE_URL, // optional
});

// The price comes from your database, never from the browser.
const checkout = await recievr.sessions.create({
  amountCents: order.totalCents, // whole cents, at least 100
  reference: order.id,           // your order id: 1 to 100 letters, digits, spaces or - _ . : # / @ + = , ( )
  idempotencyKey: `order-${order.id}`, // optional but recommended
});

// Send the customer to the hosted page.
redirect(checkout.checkoutUrl);
```

The same call over HTTP:

```bash
curl https://pay.recievr.com/v1/sessions \
  -H "Authorization: Bearer $RECIEVR_API_KEY" \
  -H "Idempotency-Key: order-1042" \
  -H "Content-Type: application/json" \
  -d '{"amount_cents": 4900, "reference": "1042"}'
```

```json
{
  "id": "sess_...",
  "checkout_url": "https://pay.recievr.com/?session=sess_...#cs_...",
  "client_token": "cs_...",
  "expires_at": "2026-12-16T19:41:00.000Z"
}
```

**Language.** The checkout opens in the customer's browser language: English, Spanish, Portuguese or French, and they can switch at the bottom of the page. To ask for one yourself, add `&lang=es` (or `pt`, `fr`, `en`) to `checkout_url` before the `#`. Amounts, addresses and network names stay the same in every language. Emailed receipts are in English for now.

**Local price.** Customers whose browser is set to a supported region also see roughly what the price is in their own currency, with the date and source of the rate. It is an estimate for reading; the dollar amount is what they pay. Covered: the euro, West African CFA franc, and most currencies the European Central Bank publishes. The naira and currencies of countries that restrict pricing or paying in crypto are left out until a lawyer clears them.

### 3. Receive the webhook

Verify the **raw** body before you parse it. Express:

```ts
app.post("/api/recievr", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    event = await recievr.webhooks.verify(
      req.body,                          // raw bytes, not parsed JSON
      req.headers["recievr-signature"],
      process.env.RECIEVR_WEBHOOK_SECRET!.split(","), // several while rotating
    );
  } catch {
    return res.sendStatus(400);
  }

  if (await alreadyHandled(event.id)) return res.sendStatus(204); // deliveries are at least once

  if (event.type === "checkout.session.completed") {
    // The webhook tells you to look; the session is the record.
    const s = await recievr.sessions.retrieve(String(event.data.session_id));
    const final = ["paid", "converting", "forwarding", "settled"].includes(s.state);
    if (final && s.reference === expectedOrderId && s.amountCents === expectedCents) {
      await markPaid(s.reference, event.id);
    }
  }
  await rememberHandled(event.id);
  res.sendStatus(204);
});
```

A complete Next.js App Router example is in `packages/recievr-node/examples/next-app-router.ts`.

### 4. Optional: open the checkout over your page

```ts
import { Recievr } from "@recievr/js";

Recievr.open(
  { url: checkout.checkoutUrl, onComplete: () => location.assign(`/orders/${orderId}`) },
  ["https://pay.recievr.com"], // the checkout origin; any other URL is refused
);
```

The checkout can only be framed by the origins registered for your project. `onComplete` only updates the screen. Fulfil orders from the webhook, never from the browser.

## Authentication

### API keys

Every `/v1/` call (except the hosted checkout's own calls) needs:

```
Authorization: Bearer <key>
```

| Key | Looks like | Can do |
| --- | --- | --- |
| Main secret key | `rcsk_live_<12>_<43>` or `rcsk_test_<12>_<43>` | Everything for its project |
| Restricted key | `rcrk_live_...` or `rcrk_test_...` | Only the scopes it was given (below) |
| Approval key | Issued by `POST /v1/approval-key` | Only approving payouts, together with the main key |

`test` keys only work on a sandbox server; `live` keys only on a live one. The SDK tells you which one it holds with `recievr.mode`.

**Restricted key scopes** (create them in the dashboard: Project, Keys, New restricted key):

| Scope | Allows |
| --- | --- |
| `sessions:write` | Start checkouts |
| `sessions:read` | Read checkouts |
| `payouts:read` | Destinations, balance, payout status |
| `payouts:write` | Add destinations, top-up addresses, create and cancel payouts |

A call outside a key's scopes gets `403`. A revoked key stops working at once.

**Keys belong on servers.** Any `/v1/` request that carries an `Origin` header (that is, comes from a browser) is refused with `403 FORBIDDEN`, except the checkout endpoints called by the hosted page itself.

### Idempotency keys

`POST /v1/sessions` and `POST /v1/payouts` **require** an `Idempotency-Key` header: 8 to 128 characters from `A-Z a-z 0-9 _ . : -`.

- The same key with the same body returns the first answer. Safe to retry after a timeout or a crash.
- The same key with a different body is refused with `409 IDEMPOTENCY_CONFLICT`.
- The SDK makes one for you when you don't pass `idempotencyKey`, which covers its own retries. Pass your own (for example `order-<id>`) to also cover your retries.

### Webhook signatures

Recievr signs every webhook with your project's webhook secret. See [Verifying a webhook](#verifying-a-webhook).

### Signer request signatures

Server-to-signer calls use a separate HMAC scheme with the `x-recievr-timestamp` and `x-recievr-signature` headers. See [The signer](#the-signer). You only need this if you run a Recievr server or the signer.

## API reference

Base URL: `https://pay.recievr.com` (or your own server). Requests and responses are JSON with `snake_case` fields. Bodies are limited to 16 KB, and unknown fields are refused.

### Checkouts

#### `POST /v1/sessions`: start a checkout

Scope: `sessions:write`. Requires `Idempotency-Key`.

| Field | Type | Rules |
| --- | --- | --- |
| `amount_cents` | integer | 100 to 100,000,000 (that is, $1 to $1,000,000) |
| `reference` | string | Your order id: 1 to 100 characters, each a letter, digit, space or one of `- _ . : # / @ + = , ( )`. Anything else (quotes, `<`, `>`, `&`, accents, line breaks) is refused with `400`. Payout references follow the same rule |

Returns `201`:

| Field | Meaning |
| --- | --- |
| `id` | The checkout id, `sess_...`, in the sandbox too. (Only the browser token, `client_token`, starts with `cs_test_` in the sandbox and `cs_` live.) |
| `checkout_url` | Send the customer here |
| `client_token` | The token the hosted page uses; you don't normally need it |
| `expires_at` | When the checkout closes (60 minutes) |

A live server may also apply launch limits per checkout and per project per day; above them the call is refused.

#### `GET /v1/sessions/{id}`: read a checkout

Scope: `sessions:read`.

```bash
curl https://pay.recievr.com/v1/sessions/sess_abc12345 \
  -H "Authorization: Bearer $RECIEVR_API_KEY"
```

```json
{
  "id": "sess_abc12345",
  "state": "settled",
  "amount_cents": 4900,
  "reference": "1042",
  "created_at": "2026-12-16T18:41:00.000Z",
  "expires_at": "2026-12-16T19:41:00.000Z",
  "paid_with": { "chain": "arbitrum", "symbol": "USDC", "amount": "49.00" },
  "payment": { "...": "chain details of the payment" },
  "forwarder": null
}
```

`forwarder` is set only when the checkout was paid through a one-time payment contract (see `docs/recievr-integrate.md`, "A coin sent to the wrong place").

#### Checkout states

| State | Meaning | What to do |
| --- | --- | --- |
| `open`, `awaiting_payment` | Customer is choosing or hasn't paid | Nothing |
| `confirming` | Payment seen, not final on chain yet | Show "processing" |
| `paid`, `converting`, `forwarding` | Final; being converted and sent to you | You can fulfil |
| `settled` | Money is in your wallet | Fulfil |
| `underpaid` | Not enough arrived; a top-up to the same address still completes it | Wait, ask for the rest, or refund |
| `expired` | Nothing arrived in 60 minutes. The address is still watched for 7 days, so a late payment still completes it | Offer a new checkout |
| `held`, `failed`, `refunded` | Needs a person, or returned | Check the project's records |

Matching rules in short: up to $1 or 2% short (whichever is smaller) counts as paid; more short than that is `underpaid`; too much completes with `overpaid_cents`; a second payment raises `checkout.session.refund_due`. Full details are in `docs/recievr-integrate.md`.

### Payouts

All payout endpoints need scope `payouts:read` (reads) or `payouts:write` (writes).

#### `POST /v1/payout-destinations`: add a destination

```bash
curl https://pay.recievr.com/v1/payout-destinations \
  -H "Authorization: Bearer $RECIEVR_API_KEY" -H "Content-Type: application/json" \
  -d '{"chain": "arbitrum", "symbol": "USDC", "address": "0x...", "label": "Treasury"}'
```

`symbol` is `USDC` or `USDT`. `label` is optional (up to 60 characters). Returns `201` with the destination, including `usable_from`: a new destination can be paid **24 hours** after it is added, so a stolen key can't redirect money at once.

#### `GET /v1/payout-destinations`: list destinations

Returns `{ "data": [ ...destinations ] }`.

#### `GET /v1/balance`: what you hold

Returns `{ "data": [ { "chain", "token", "symbol", "available", "reserved" } ] }`.

#### `POST /v1/top-up-addresses`: an address to fund payouts

Body `{ "chain": "arbitrum" }`. Returns `201 { "chain", "address" }`. Money sent there is credited once it is final on chain (`balance.credited` webhook).

#### `POST /v1/approval-key`: issue the approval key

Returns `201 { "approval_key", "note" }`, shown once. Keep it apart from your API key (a different person or a different secret store).

#### `POST /v1/payouts`: send money

Requires `Idempotency-Key`.

| Field | Type | Rules |
| --- | --- | --- |
| `destination_id` | string | From the destinations list |
| `amount` | string | Decimal in the token, for example `"250.00"` |
| `reference` | string | 1 to 100 characters |

Returns `201` with the payout. Status is one of `pending_approval`, `queued`, `sent`, `confirmed`, `failed`, `cancelled`. Large payouts wait in `pending_approval`.

#### `GET /v1/payouts/{id}`: read a payout

#### `POST /v1/payouts/{id}/approve`: approve a held payout

Needs the **main** key in `Authorization` plus the approval key in `x-approval-key`:

```bash
curl -X POST https://pay.recievr.com/v1/payouts/po_abc12345/approve \
  -H "Authorization: Bearer $RECIEVR_API_KEY" \
  -H "x-approval-key: $RECIEVR_APPROVAL_KEY"
```

#### `POST /v1/payouts/{id}/cancel`: cancel a payout that hasn't been sent

### SDK method map

| SDK | HTTP |
| --- | --- |
| `sessions.create({ amountCents, reference, idempotencyKey? })` | `POST /v1/sessions` |
| `sessions.retrieve(id)` | `GET /v1/sessions/{id}` |
| `balance.retrieve()` | `GET /v1/balance` |
| `balance.topUpAddress(chain)` | `POST /v1/top-up-addresses` |
| `destinations.create({ chain, symbol, address, label? })` | `POST /v1/payout-destinations` |
| `destinations.list()` | `GET /v1/payout-destinations` |
| `payouts.create({ destinationId, amount, reference, idempotencyKey? })` | `POST /v1/payouts` |
| `payouts.retrieve(id)` | `GET /v1/payouts/{id}` |
| `payouts.approve(id, approvalKey)` | `POST /v1/payouts/{id}/approve` |
| `payouts.cancel(id)` | `POST /v1/payouts/{id}/cancel` |
| `test.simulate(id, outcome)` | `POST /v1/test/sessions/{id}/simulate` (sandbox only). `wrong_network` needs a payout address on a second network |
| `webhooks.verify(rawBody, header, secrets)` | (local check, no request) |

The SDK returns `camelCase` fields and throws `RecievrError` with `code`, `status` and, for `429`, `retryAfterMs`.

### Health

| Endpoint | Meaning |
| --- | --- |
| `GET /healthz` | The process is up: `{ "ok": true }` |
| `GET /readyz` | `200` when it can serve, `503 { "ok": false, "problems": [...] }` when it can't. Use it for the load balancer |

On `pay.recievr.com` (and any server behind the gateway) a request without a key, health checks included, goes to the live server. To check the sandbox, ask its own address, not the shared one.

## Webhooks

### Delivery

- Sent as `POST` to your project's webhook URL with `content-type: application/json` and `user-agent: Recievr-Webhooks/1`.
- Headers: `recievr-signature` (below) and `recievr-event-id` (the event id).
- Your URL must be `https`, on port 443, with a public host name (no IP addresses, no `localhost` or internal names). Every resolved address is checked again at send time.
- Any `2xx` counts as delivered. Anything else, including a redirect (redirects are never followed), is retried after about 1, 5, 15, 60, 180, 360, 720, 720, 1440 and 1440 minutes, with up to 20% random spread: about three days in all.
- Deliveries are **at least once** and may arrive out of order. De-duplicate on `event.id`.

### Event body

```json
{
  "id": "evt_...",
  "type": "checkout.session.completed",
  "created": 1797446476,
  "livemode": true,
  "data": {
    "session_id": "sess_...",
    "reference": "1042",
    "amount_cents": 4900,
    "mode": "deposit",
    "tx_hash": "0x...",
    "received_cents": 4900,
    "overpaid_cents": 0
  }
}
```

Every checkout event's `data` carries `session_id`, `reference` and `amount_cents`, plus `forwarder` when the checkout uses one.

### Event types

| Type | When | Extra fields |
| --- | --- | --- |
| `checkout.session.payment_detected` | A payment is first seen on chain. Not final; don't fulfil | |
| `checkout.session.completed` | The payment is final. **Fulfil on this** (after reading the session back) | `tx_hash`, `received_cents`, `overpaid_cents` |
| `checkout.session.underpaid` | Too little arrived | `received_cents`, `shortfall_cents` |
| `checkout.session.expired` | Nothing arrived in time | |
| `checkout.session.held` | The payer was flagged; a person must look | |
| `checkout.session.refund_due` | A second payment arrived for a completed checkout | |
| `checkout.session.disputed` | A card payment the buyer's bank is taking back (`mode: "card"`), or a protected payment the buyer says is wrong (`mode: "protected"`) | `card_payment` |
| `checkout.session.protected` | Paid and waiting for the buyer. **Send the order now**; `completed` follows when the money is yours, or `refunded` if it went back | `send_by` |
| `checkout.session.issue_reported` | The customer reported a problem on the checkout page | |
| `payout.settled` | Your share of a payment reached your wallet | `amount`, `fee`, `tx_hash`, and `batch_id`, `batch_size`, `batch_amount` or `direct: true`. A Bitcoin payment is paid out in Bitcoin, with `amount` in satoshis and `network_fee` |
| `payout.sent`, `payout.failed` | A payout you created was sent or failed | |
| `balance.credited` | A top-up reached your balance | |
| `project.payout_address_changed`, `project.payout_destination_added`, `project.api_key_created`, `project.api_key_revoked` | Security alerts about your project. Treat any you didn't expect as a takeover attempt | |
| `billing.invoice_sent`, `billing.invoice_paid`, `billing.invoice_overdue` | A billing plan sent its customer an invoice, the invoice was paid, or its due date passed unpaid (it can still be paid for 30 days after). Carries `plan_id`, `invoice_number`, `payment_link_id`, `amount_cents`, `issued_at` and `due_at` | |
| `webhook.test` | Someone pressed Send test event in the dashboard. Signed like any other event; never queued or retried, and carries no payment, so never fulfil anything from it | `message` |

### Verifying a webhook

The header looks like:

```
recievr-signature: t=1797446476,v1=5f2b...e9 (64 hex characters)
```

`v1` is the lowercase hex HMAC-SHA256 of `"<t>.<raw body>"` under your webhook secret. To verify without the SDK:

1. Split the header on `,`. Take `t` and every `v1`.
2. Refuse if `t` is more than 300 seconds from now (a replay).
3. Compute `HMAC-SHA256(secret, t + "." + rawBody)` as hex and compare it with each `v1` in constant time. Try each of your secrets while rotating.
4. Only then parse the body as JSON.

Python:

```python
import hmac, hashlib, time

def verify(raw_body: bytes, header: str, secrets: list[str], tolerance=300) -> bool:
    pairs = [p.strip().split("=", 1) for p in header.split(",") if "=" in p]
    t = next((v for k, v in pairs if k == "t"), None)
    sigs = [v for k, v in pairs if k == "v1"]
    if not t or not t.isdigit() or not sigs or abs(time.time() - int(t)) > tolerance:
        return False
    msg = t.encode() + b"." + raw_body
    for secret in secrets:
        expected = hmac.new(secret.encode(), msg, hashlib.sha256).hexdigest()
        if any(hmac.compare_digest(expected, s) for s in sigs):
            return True
    return False
```

### Rotating the webhook secret

Your setting takes several secrets separated by commas. Add the new secret next to the old one, rotate it in the dashboard, then remove the old one once deliveries verify with the new one.

### Rules that keep you safe

- Fulfil from your server, never from the browser.
- Verify the raw body; never re-encode parsed JSON before checking.
- De-duplicate on `event.id`.
- Read the session back with `GET /v1/sessions/{id}` and check that its `reference` and `amount_cents` are yours before you ship anything.
- Also poll recent pending checkouts now and then (for example every 10 minutes), so a lost webhook or a late payment still completes the order.

## Errors, limits and retries

Every error has the same shape:

```json
{ "error": { "code": "INVALID_REQUEST", "message": "the request is not valid" } }
```

| Status | `code` | Meaning | Retry? |
| --- | --- | --- | --- |
| 400 | `INVALID_REQUEST` | Bad body, missing `Idempotency-Key`, unknown field | No, fix the request |
| 401 | `UNAUTHORIZED` | Missing, malformed or revoked key | No |
| 403 | `FORBIDDEN` | Outside the key's scopes, or called from a browser | No |
| 404 | `NOT_FOUND` | No such checkout, payout or route | No |
| 409 | `IDEMPOTENCY_CONFLICT` | Same idempotency key, different body | No, use a new key |
| 409 | `SESSION_CLOSED` | The checkout is no longer open | No |
| 422 | `QUOTE_REFUSED` | No price could be quoted for that coin or network | Maybe later |
| 429 | `RATE_LIMITED` | Too many requests; see `retry-after` (seconds) | Yes, after the wait |
| 500 | `INTERNAL` | Something went wrong; quote `request_id` when asking for help | Yes, with backoff |
| 503 | `BUSY` | Temporarily unable to serve | Yes, with backoff |

**Rate limits.** Each client address gets a burst of 120 requests, then 20 per second (IPv6 is grouped by /64, and more loosely by /48). Creating checkouts has its own per-project limit.

**Retries.** The SDK retries network errors, `429` and `5xx` twice by default (`maxRetries`), honouring `retry-after`, with exponential backoff. Writes are safe to retry because each carries an idempotency key.

## Testing in the sandbox

A sandbox is a separate Recievr server, started with `RECIEVR_SANDBOX=1` and `RECIEVR_SANDBOX_CONFIRM=no-real-money`, with its own database, no signer and no real chain. Use a `rcsk_test_` key and play any outcome through the normal path, so your webhook route receives exactly the events a real payment sends:

```ts
const checkout = await recievr.sessions.create({ amountCents: 4900, reference: "order-1" });
const s = await recievr.test.simulate(checkout.id, "paid"); // s.state === "settled"
```

On recievr.com, send it to `https://pay.recievr.com` with your test key: the gateway passes test keys to the sandbox.

```bash
curl -X POST https://pay.recievr.com/v1/test/sessions/$SESSION_ID/simulate \
  -H "Authorization: Bearer $RECIEVR_API_KEY" -H "Content-Type: application/json" \
  -d '{"outcome": "underpaid"}'
```

| Outcome | Ends as | Webhooks |
| --- | --- | --- |
| `paid` | `settled` | `checkout.session.completed`, `payout.settled` |
| `overpaid` | `settled`, extra noted | Same as paid |
| `underpaid` | `underpaid` | `checkout.session.payment_detected`, `checkout.session.underpaid` |
| `expired` | `expired` | `checkout.session.expired` |
| `reorged` | back to `awaiting_payment` | `checkout.session.payment_detected` |
| `held` | `held` | `checkout.session.held` |

A live server has no simulation route (it answers `404`), and the SDK refuses a live key before sending. With the gateway (`pnpm --filter @recievr/api gateway`) both servers sit behind one address: test keys go to the sandbox, live keys to live, so only your key changes.

Working with an AI coding assistant? `packages/recievr-mcp` adds Recievr to your app and runs test checkouts, with test keys only. See `docs/recievr-integrate.md`.

## Running the server

```bash
pnpm install
pnpm test
pnpm build

pnpm recievr data-key new --id k1        # put it in RECIEVR_DATA_KEY; keep a copy offline
pnpm recievr owner add --email you@example.com
pnpm recievr projects add --name "My shop" --domain shop.example.com \
  --webhook https://shop.example.com/api/recievr --origin https://shop.example.com \
  --settle arbitrum:USDC:0xYourWallet --single-address

NODE_ENV=production pnpm --filter @recievr/api start
```

`projects add` prints the API key and webhook secret once. Payouts go to the address in `--settle`; that wallet address is all a project needs, on live and in the sandbox. Optionally, a developer can give `--settle-xpub` with the extended public key of the project's wallet, and each payment goes to a new address of the project's. The key must make the address in `--settle` (one of its first 20 addresses, or of its receiving branch when it is an account key) or it is refused, so no payout goes to an address the wallet doesn't show. The dashboards never ask for one. Other useful commands: `pnpm recievr projects list`, `pnpm recievr projects rotate-key <id>`, `pnpm recievr migrate`, `pnpm recievr backup`, `pnpm recievr ledger head`.

The API listens on `PORT` (8787). The owner dashboard listens on `127.0.0.1:8788` behind a reverse proxy on a private subdomain, with passkey sign-in only. Production setup, operations and security are in `docs/recievr-production.md`, `docs/recievr-operations.md` and `docs/recievr-security.md`.

## Environment variables

All settings start with `RECIEVR_`. The full annotated list is `services/recievr-api/.env.example`. `<CHAIN>` is the chain name in capitals: `ARBITRUM`, `BASE`, `ETHEREUM`, `TRON`, `BITCOIN`, and so on.

### Your app (calling Recievr)

| Variable | Required | Meaning |
| --- | --- | --- |
| `RECIEVR_API_KEY` | Yes | Your project's secret or restricted key |
| `RECIEVR_WEBHOOK_SECRET` | Yes | Webhook secret; several, comma separated, while rotating |
| `RECIEVR_API_BASE_URL` | No | Your own Recievr server. Default `https://pay.recievr.com` |

### Recievr server: core

| Variable | Required | Meaning |
| --- | --- | --- |
| `NODE_ENV`, `PORT` | | `production` on a live server; API port (8787) |
| `DATABASE_URL` or `RECIEVR_DATA_DIR` | One of them in production | Postgres, or a local folder for a single server. Neither means in memory |
| `RECIEVR_DATA_KEY` | Production | Encrypts every record at rest. Rotate by putting the new key first: `k2:...,k1:...` |
| `RECIEVR_PEPPER` | Yes | 32+ random characters; hashes API keys. Changing it invalidates every key (see `recievr pepper rotate` with `RECIEVR_OLD_PEPPER`) |
| `RECIEVR_CHECKOUT_ORIGIN` | Yes | Exact origin of the hosted checkout, e.g. `https://pay.recievr.com` |
| `RECIEVR_PUBLIC_URL` | the checkout origin | Public address of the API: in every payment, invoice and refund link a business copies, and in dashboard snippets |
| `RECIEVR_SITE_URL` | | Public site linked from checkout footers |
| `RECIEVR_DB_MIGRATE` | | `1` runs schema changes at start; `0` when the server uses a restricted database login |
| `RECIEVR_TRUST_PROXY` | | `1` behind a reverse proxy, so rate limits see the real address |
| `RECIEVR_ALLOW_ONBOARDING` | | `1` allows adding projects over HTTP; default off |
| `RECIEVR_LIMIT_CHECKOUT_CENTS`, `RECIEVR_LIMIT_DAILY_CENTS` | | Launch limits; default $5,000 per checkout and $25,000 per project per day. `0` turns one off |

### Recievr server: chains, wallets and the signer

| Variable | Required | Meaning |
| --- | --- | --- |
| `RECIEVR_RPC_<CHAIN>` | Per watched chain | Node providers, comma separated |
| `RECIEVR_WITNESS_RPC_<CHAIN>` | Live, per watched chain | A second provider from a different company; a payment counts only when both agree |
| `RECIEVR_RECONCILE_RPC_<CHAIN>` | | Nodes you run, for checking what Recievr's own addresses hold |
| `RECIEVR_PRIVATE_WATCH` | | `1` (default) keeps Recievr's addresses private from node providers |
| `RECIEVR_NATIVE_COINS` | | `1` (default) receives each watched network's own coin (ETH, BNB, POL, AVAX) as well, on networks with an xpub and a company wallet whose nodes answer for recent blocks. Needs `RECIEVR_PRIVATE_WATCH=0`: a balance can't be read without naming the address, so run your own nodes for privacy |
| `RECIEVR_LOCAL_PRICES` | | `1` (default) shows an approximate local price under the dollar price, from the European Central Bank's daily reference rates (one read of a public file every 3 hours; nothing about customers is sent). Display only: it never changes what is charged. Hidden when the rates are more than 6 days old. `0` turns it off |
| `RECIEVR_BITCOIN_ESPLORA` | Live, to receive Bitcoin | Two Bitcoin data services in the Esplora format, on different hosts, comma separated. A payment counts only when both report it in the same block. Also needs `RECIEVR_XPUB_BITCOIN`, `RECIEVR_HOT_BITCOIN` (Recievr's Bitcoin fee address, the signer's `feeAddress`) and `RECIEVR_PRIVATE_WATCH=0` |
| `RECIEVR_CARDS` | Off | `1` lets businesses connect their own card account (Stripe or Mollie) and take cards. Needs `RECIEVR_DATA_KEY`, since it holds their keys. Turned off, payments already made are still followed |
| `RECIEVR_SOLANA` | Off | `1` takes USDC and USDT on Solana. Needs the signer's Solana calls and `RECIEVR_SOLANA_RPC`, `RECIEVR_SOLANA_SIGNER_KEY`, `RECIEVR_HOT_SOLANA`: see [recievr-solana-signer.md](recievr-solana-signer.md) |
| `RECIEVR_XPUB_<CHAIN>` | Per chain | Public key for deposit addresses. Printed by the signer; a private key is refused |
| `RECIEVR_VAULT_XPUB_<CHAIN>` | Production, per chain with a hot wallet | Public key of the company-wallet branch. Printed by the signer |
| `RECIEVR_HOT_<CHAIN>` | | The signer's sending address for balance payouts. Printed by the signer. In production it needs `RECIEVR_VAULT_XPUB_<CHAIN>` for the same chain, or the server refuses to start. A sandbox with neither set uses a made-up test address, since it sends nothing |
| `RECIEVR_ROUTER_<CHAIN>` | | Router contract for wallet payments; empty until the audited router is deployed |
| `RECIEVR_TUNNEL_FACTORY_<CHAIN>` | | One-time forwarder factory; empty until deployed |
| `RECIEVR_TREASURY_<CHAIN>` | Live, per chain with a contract | Where Recievr's fees go: a multisig, never the hot wallet |
| `RECIEVR_REVENUE_MIN_DOLLARS` | | Move fees to the treasury once a wallet holds this much (default 100) |
| `RECIEVR_SIGNER_URL` | Live | The signer's `https://` address on the private network |
| `RECIEVR_SIGNER_KEY` | Live | Shared HMAC key for signer requests, at least 32 characters. Must equal the signer's client key file |
| `RECIEVR_SIGNER_CLIENT_CERT`, `RECIEVR_SIGNER_CLIENT_KEY`, `RECIEVR_SIGNER_CA` | Live | Files for mutual TLS: the API's client certificate and key (signed by the signer's `clientCa`), and the authority that signed the signer's own certificate |
| `RECIEVR_BLOCKLIST_FILE` | | JSON array of sanctioned addresses |
| `RECIEVR_DECOY_KEY_IDS` | | Decoy API key ids; any use pauses money going out |
| `RECIEVR_LEDGER_ANCHOR` | | The ledger checkpoint kept off the machine (`<row>:<hash>`) |

### Recievr server: dashboards and email

| Variable | Meaning |
| --- | --- |
| `RECIEVR_ADMIN_PORT`, `RECIEVR_ADMIN_HOST` | Owner dashboard listener (8788 on 127.0.0.1) |
| `RECIEVR_DASHBOARD_ORIGIN` | Exact https address owners open. Passkeys are tied to it, so pick it once |
| `RECIEVR_ADMIN_ALLOW_IPS` | Optional allow list for the dashboard |
| `RECIEVR_ADMIN_DIST` | Where the built dashboard lives |
| `RECIEVR_SMTP_URL`, `RECIEVR_ALERT_FROM` | Sign-in and change alerts by email |
| `RECIEVR_ALERT_PUSH_URL` | Every owner alert to your phone too: `https://ntfy.sh/<topic>` (or `ntfy+https://<your server>/<topic>`), `https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>`, or a chat webhook |
| `RECIEVR_APP_ORIGIN`, `RECIEVR_APP_PORT`, `RECIEVR_APP_SMTP_URL`, `RECIEVR_APP_MAIL_FROM`, `RECIEVR_APP_OTHER_URL` | Merchant dashboard: the test one on the sandbox server, the live one (business review first) on the live server; `RECIEVR_APP_OTHER_URL` is the other one, for the Test / Live switch |

### Recievr server: sandbox, gateway and backups

| Variable | Meaning |
| --- | --- |
| `RECIEVR_SANDBOX=1` and `RECIEVR_SANDBOX_CONFIRM=no-real-money` | Run as a sandbox. Both are needed. Refuses any signer or router setting |
| `RECIEVR_GATEWAY_LIVE_URL`, `RECIEVR_GATEWAY_SANDBOX_URL`, `RECIEVR_GATEWAY_PORT` | The gateway in front of both |
| `RECIEVR_BACKUP_KEY` | Seals backups. Keep a copy off the server |
| `RECIEVR_BACKUP_DIR`, `RECIEVR_BACKUP_KEEP` | Daily backups and how many to keep |
| `RECIEVR_BACKUP_S3_URL`, `RECIEVR_BACKUP_S3_REGION`, `RECIEVR_BACKUP_S3_KEY_ID`, `RECIEVR_BACKUP_S3_SECRET` | Copy sealed backups to S3-compatible storage |
| `RECIEVR_PG_BIN` | Folder with `pg_dump` and `pg_restore` |

## The signer

The signer (`services/signer` in the Senfive repo) is a Go service on its own machine, on a private network with no public address. It holds the keys, checks every request against its own rules, and signs only what passes. A compromised API can ask for a payment, but it can't get one the rules don't allow, and it can't approve one. The full operator manual is `services/signer/README.md`.

### Endpoints

| Endpoint | Client op | Signs |
| --- | --- | --- |
| `POST /v1/relay` | `relay` | The relayer's push of a one-time forwarder (`flush`, `flushSwap`) |
| `POST /v1/collect` | `collect` | A deposit address's coin moving to the company wallet |
| `POST /v1/convert` | `convert` | An exact approval and a swap from a deposit address |
| `POST /v1/forward` | `forward` | A payout from a company wallet to a merchant, plus the fee |
| `POST /v1/sweep` | `sweep` | A Bitcoin payout: every output one checkout's address received, to the business and Recievr's fee, in one transaction. Answers `merchantAmount` and `networkFee` too |
| `GET /v1/approvals` | `approvals` | Nothing: lists payouts waiting for a passkey |
| `POST /v1/approvals/{id}/approve` or `/reject` | `approvals` | Nothing: records a passkey decision |

Each client in the signer's config lists the ops it may call; anything else gets `403`. Bodies are limited to 256 KB and unknown fields are refused. Every signing request carries an `idempotencyKey` (1 to 160 characters from `A-Z a-z 0-9 : _ - .`).

### Authenticating a request

Every request carries two headers:

| Header | Value |
| --- | --- |
| `x-recievr-timestamp` | Current Unix time in seconds |
| `x-recievr-signature` | Lowercase hex HMAC-SHA256 (64 characters) of `"<timestamp>.<path>.<body>"` under the client's key |

- `<path>` is the URL path only, without the query string, for example `/v1/forward`.
- `<body>` is the exact bytes you send. For a `GET` it is empty, so the message ends with a dot: `1797446476./v1/approvals.`
- The timestamp must be within `maxSkewSeconds` (default 60) of the signer's clock. Keep both clocks on NTP.
- The key is at least 32 characters. On the Recievr API it is `RECIEVR_SIGNER_KEY`; on the signer it is the file named by that client's `keyFile` (mode `400`). No two clients may share a key.
- The signer tries every client's key, so the signature also says who is calling.
- A replayed signature is answered with the first answer and signs nothing new (every operation is idempotent), but it is counted in `signer_repeated_signatures_total`.

Node:

```ts
import { createHmac } from "node:crypto";

async function callSigner(path: string, body?: unknown) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = createHmac("sha256", process.env.RECIEVR_SIGNER_KEY!).update(`${ts}.${path}.${text}`).digest("hex");
  return fetch(`${process.env.RECIEVR_SIGNER_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      "x-recievr-timestamp": ts,
      "x-recievr-signature": sig,
    },
    body: body === undefined ? undefined : text, // send exactly the bytes you signed
  });
}
```

Shell:

```bash
BODY='{"idempotencyKey":"fwd:sess_abc12345","chain":"arbitrum","token":"0x...","to":"0x...","merchantAmount":"128305250","feeAmount":"644750","vault":0}'
TS=$(date +%s)
SIG=$(printf '%s.%s.%s' "$TS" "/v1/forward" "$BODY" | openssl dgst -sha256 -hmac "$RECIEVR_SIGNER_KEY" -hex | awk '{print $NF}')
curl --cacert ca.crt --cert client.crt --key client.key \
  -H "content-type: application/json" \
  -H "x-recievr-timestamp: $TS" -H "x-recievr-signature: $SIG" \
  -d "$BODY" "$RECIEVR_SIGNER_URL/v1/forward"
```

`--cert` and `--key` are needed only when the signer has `clientCa` set (mutual TLS).

### Answers

| Status | Body | Meaning |
| --- | --- | --- |
| `200` | `{ "txHash" }` | Signed, saved and sent to the network. Wait for the chain |
| `202` | `{ "pending", "reason" }` | Not refused, not yet. `approval` (with `approvalId`), `working`, `budget`, `network` or `store`. Ask again later with the same body |
| `400` | `{ "error" }` | Refused by a check. Don't loosen anything; find out why |
| `401` | `{ "error" }` | Unsigned, bad signature, or outside the time window |
| `403` | `{ "error" }` | This client may not call that op |
| `404` | `{ "error" }` | No such route or approval |
| `409` | `{ "error" }` | Idempotency key reused with a different body. Raises an alert |
| `413` | `{ "error" }` | Body over 256 KB |

### Setting it up

```bash
cd services/signer
go test ./...
signer keystore-new -out keystore.json -pass-file passphrase   # once, on an offline machine
signer keys -config /etc/signer/config.json                     # prints the values below
go run ./cmd/signer serve -config deploy/config.example.json
```

`signer keys` prints the values the Recievr API needs:

```
RECIEVR_XPUB_<CHAIN>=xpub...
RECIEVR_VAULT_XPUB_<CHAIN>=xpub...
relayer=0x...
RECIEVR_HOT_<CHAIN>=0x...
```

Copy them into the API's settings and into the signer's `expect*` config fields; the signer refuses to start if its keys don't match. Then:

1. Make a random key of at least 32 characters. Put it in `RECIEVR_SIGNER_KEY` on the API and in a `400` file on the signer.
2. Add a client to the signer's `config.json`:

   ```json
   { "name": "recievr-api", "keyFile": "/secrets/clients/recievr-api", "ops": ["relay", "collect", "convert", "forward", "approvals"] }
   ```

3. Set `RECIEVR_SIGNER_URL` to the signer's private `https://` address (port 8443). Allow inbound 8443 only from the API's private addresses.
4. Give the API a client certificate signed by the authority in the signer's `clientCa`, and set `RECIEVR_SIGNER_CLIENT_CERT`, `RECIEVR_SIGNER_CLIENT_KEY` and `RECIEVR_SIGNER_CA` (the authority that signed the signer's certificate). In production the signer refuses callers without one, and the API refuses to start without the three files.

The signer's other settings (chains, providers, quorum, fee caps, payout policy, passkey approvers, alerts) live in its JSON config, with secrets in separate files. `deploy/config.example.json` is a complete example, and `services/signer/README.md` explains each.

## Renamed headers and settings

The project used to be spelled "Recieve". Recievr itself now uses the new names everywhere. A few older names still work during the move:

| Now | Before | Old name still accepted? |
| --- | --- | --- |
| `x-recievr-timestamp`, `x-recievr-signature` (signer) | `x-recieve-timestamp`, `x-recieve-signature` | Yes, by the signer. When both are sent, the new one wins |
| `recievr-signature` (webhooks Recievr sends) | `recieve-signature` | Yes, by Senfive's webhook route, which reads the new header first |
| `RECIEVR_*` server settings | `RECIEVE_*` | No. Use the new names on a Recievr server |
| `pay.recievr.com` | `pay.recieve.to` | Use the new address |
| `Recievr`, `RecievrError` in the SDK | `Recieve`, `RecieveError` | Only in older copies of the SDK file |

### Senfive's own names

Senfive keeps its current names for now, so use these in Senfive's platform API:

| Senfive setting or route | Meaning |
| --- | --- |
| `RECIEVE_API_KEY` | Senfive's Recievr API key (the `RECIEVR_API_KEY` of this guide) |
| `RECIEVE_WEBHOOK_SECRET` | Webhook secret, several comma separated while rotating (`*_FILE` also works) |
| `RECIEVE_API_BASE_URL` | Optional Recievr server address |
| `POST /v1/webhooks/recieve` | Senfive's webhook URL to register for the project |
| `services/platform-api/src/lib/recieve-sdk.ts` | Senfive's vendored copy of the SDK |

## Checklist before going live

- [ ] API key and webhook secret are in your server's secret store, not in code or the browser.
- [ ] The webhook route verifies the raw body, de-duplicates on `event.id` and answers `2xx` quickly.
- [ ] Orders are fulfilled only on `checkout.session.completed`, after reading the session back and checking `reference` and `amount_cents`.
- [ ] A job reads back recent pending checkouts in case a webhook is lost.
- [ ] Every create call sends a stable `Idempotency-Key`.
- [ ] You tested every sandbox outcome end to end.
- [ ] You subscribed to the `project.*` alerts and know what to do if one arrives unexpectedly.
- [ ] The approval key is stored apart from the API key.
- [ ] (Server operators) `RECIEVR_DATA_KEY`, `RECIEVR_BACKUP_KEY` and the signer keystore with its passphrase are each backed up in two places.

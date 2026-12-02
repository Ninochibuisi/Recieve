# Using Covanto in your own projects

Covanto runs as **one server you own**. Every site or app you have (Senfive, a shop, a SaaS) is a *project* on that server, with its own API key, webhook secret and settlement wallet. Nobody else can sign up: projects are added on the server itself.

```
 your site's server ──(secret key)──▶ Covanto server ──▶ chain nodes
        ▲                                 │
        └────(signed webhook)─────────────┘
 customer's browser ──▶ hosted checkout page (served by the Covanto server)
```

## 1. Run the server once

```bash
pnpm covanto data-key new --id k1
```

Put the printed value in `COVANTO_DATA_KEY` and keep a copy somewhere safe, offline. Without it the records can't be read. Then set the rest of `services/covanto-api/.env.example`:

| Setting | What it's for |
| --- | --- |
| `DATABASE_URL` or `COVANTO_DATA_DIR` | Postgres, or a local folder for a single server |
| `COVANTO_DATA_KEY` | Encrypts every record at rest (required in production) |
| `COVANTO_PEPPER` | 32+ random characters; hashes API keys |
| `COVANTO_CHECKOUT_ORIGIN` | The https origin the checkout page is served from, e.g. `https://pay.yourdomain.com` |
| `COVANTO_XPUB_<CHAIN>` | Public keys for deposit addresses (never a private key; it is refused) |
| `COVANTO_HOT_<CHAIN>`, `COVANTO_SIGNER_URL`, `COVANTO_SIGNER_KEY` | The signer: the only thing that moves funds |

```bash
NODE_ENV=production pnpm --filter @covanto/api start
```

## 2. Add a project per site

The easiest way is the owner dashboard (below). The command line does the same:

```bash
pnpm covanto projects add --name "Senfive" --domain senfive.com \
  --webhook https://senfive.com/api/covanto --origin https://senfive.com \
  --settle arbitrum:USDC:0xYourWallet \
  --settle-xpub xpub6...   # optional: a fresh address of yours for every payment
```

It prints the API key and webhook secret **once**. Put them in that site's server secrets.

Other commands:

```bash
pnpm covanto projects list
```

```bash
pnpm covanto projects rotate-key <project id>
```

With a local data folder, stop the server before running these; only one process can open the folder. With Postgres they run any time.

## The owner dashboard

One place to add projects and run them: payments, payouts, webhooks, keys, settlement address, pause.

**Set up your sign-in once**, on the server:

```bash
pnpm covanto owner setup
```

It prints a strong generated password and an authenticator key, once. Save the password in a password manager, add the key to an authenticator app (1Password, Authy, Google Authenticator), then restart the API; the dashboard starts with it.

**Open it.** It listens only on the server itself (127.0.0.1:8788), never on the internet. From your computer:

```bash
ssh -L 8788:127.0.0.1:8788 you@your-server
```

Then go to http://127.0.0.1:8788/admin/ and sign in with your password and a code.

What keeps it safe:

- Password plus a code from your authenticator app; a code works once.
- 5 wrong tries per address in 15 minutes, and sign-in locks for everyone after 20 failures.
- Sessions end after 30 minutes idle, 12 hours at most.
- Anything touching keys or money (new project, new key, settlement address, pause, cancel a payout) asks for a fresh code.
- Approving a payout needs the project's approval key as well, which the dashboard never stores.
- A new settlement address can't receive for 24 hours; look-alike addresses are refused.
- API keys and webhook secrets are shown once. Lost? Replace them in Settings; the old webhook secret keeps working until the next change so you can switch over.
- Every sign-in and change goes to an encrypted activity log.

Lost your authenticator? On the server: `pnpm covanto owner setup --reset`.

## 3. Take a payment (server)

Copy `packages/covanto-node/src/index.ts` into the project, or depend on `@covanto/node` inside this repo. It is one file with no dependencies.

```ts
import { Covanto } from "@covanto/node";

const covanto = new Covanto({ apiKey: process.env.COVANTO_API_KEY!, baseUrl: "https://pay.yourdomain.com" });

// the price comes from your database, never from the browser
const checkout = await covanto.sessions.create({ amountCents: order.totalCents, reference: order.id });
// send the customer to checkout.checkoutUrl, or open it over your page (step 4)
```

A full Next.js example (start a checkout and receive the webhook) is in `packages/covanto-node/examples/next-app-router.ts`. Express is the same idea:

```ts
app.post("/api/covanto", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const event = await covanto.webhooks.verify(req.body, req.headers["covanto-signature"], process.env.COVANTO_WEBHOOK_SECRET!);
    if (event.type === "checkout.session.completed") {
      const s = await covanto.sessions.retrieve(String(event.data.session_id));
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
import { Covanto } from "@covanto/js";

Covanto.open(
  { url: checkoutUrl, onComplete: () => location.assign(`/orders/${id}`) },
  ["https://pay.yourdomain.com"], // your checkout origin; any other URL is refused
);
```

The page can only be framed by the origins you gave with `--origin`.

## 5. Send money out (optional)

```ts
const dest = await covanto.destinations.create({ chain: "arbitrum", symbol: "USDC", address: "0x...", label: "Treasury" });
// usable 24 hours later, so a stolen key can't redirect money at once
const payout = await covanto.payouts.create({ destinationId: dest.id, amount: "250.00", reference: "rent-dec" });
// above the approval limit it waits for: covanto.payouts.approve(payout.id, approvalKey)
```

Fund payouts by sending USDC to `await covanto.balance.topUpAddress("arbitrum")`.

## Checkout states

| State | Meaning | What to do |
| --- | --- | --- |
| `open`, `awaiting_payment` | Customer is choosing or hasn't paid | Nothing |
| `confirming` | Payment seen, waiting for the chain to make it final | Show "processing" |
| `paid`, `converting`, `forwarding` | Final; being converted and sent to you | You can fulfil |
| `settled` | Money is in your wallet | Fulfil |
| `underpaid`, `expired` | Not enough, or too late | Offer a new checkout |
| `held`, `failed`, `refunded` | Needs a person, or returned | Check the project's records |

## Privacy

What stays private to you, and what a public chain always shows, is covered in `docs/covanto-privacy.md`.

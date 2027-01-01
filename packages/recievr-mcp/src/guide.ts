/**
 * The integration guide an assistant reads before writing code. Kept short and
 * exact: what to build, the rules that keep the developer's money safe, and the
 * checklist before going live. Sections are addressable so an assistant can
 * fetch only what it needs.
 */

export const GUIDE_SECTIONS = {
  overview: `# Recievr in a project

Recievr takes crypto payments for a website or app and pays the money to the developer's own wallet. The project needs:

1. A server route that starts a checkout for an order (the secret key stays on the server).
2. The customer goes to the checkout page (a redirect, or the page opened over the site).
3. A webhook route that hears when a payment is final, verifies the signature, reads the checkout back and then fulfils the order.

Values the project needs, as environment variables on its server:

- RECIEVR_URL: optional. The Recievr API is https://pay.recievr.com; set this only for your own server
- RECIEVR_API_KEY: the secret key, rcsk_test_... while building, rcsk_live_... in production
- RECIEVR_WEBHOOK_SECRET: the webhook signing secret shown when the project was created

Money amounts are whole US cents (12900 is $129.00). Never send a float.`,

  keys: `# Keys

- Secret keys start with rcsk_test_ (test mode, no real money) or rcsk_live_ (real money).
- A secret key belongs on the server only. Never in browser code, a mobile app, a repository or a log line.
- Restricted keys (rcrk_...) can be limited, for example to starting checkouts only. Use one for any system that doesn't need the full key.
- Read keys from environment variables. Put .env in .gitignore.
- Build and test with a test key. Switching to live is a one-line change of environment variables, nothing in code.`,

  payment: `# Start a checkout (server)

POST https://pay.recievr.com/v1/sessions (or your RECIEVR_URL)
Authorization: Bearer {RECIEVR_API_KEY}
Idempotency-Key: a stable value per order attempt, for example checkout-{orderId}-{attempt}
Body: {"amount_cents": 12900, "reference": "order_1042"}

Response: {"id": "sess_...", "checkout_url": "https://...", "client_token": "...", "expires_at": "..."}

Rules:
- The amount comes from the developer's own database, never from the browser.
- reference is the developer's order id; it comes back on every event, so use it to find the order.
- Save the session id on the order.
- Retrying with the same Idempotency-Key returns the same checkout, never a second one.

With the Node server SDK (@recievr/node, one file, no dependencies):

    const recievr = new Recievr({ apiKey: process.env.RECIEVR_API_KEY! });
    const checkout = await recievr.sessions.create({ amountCents: order.totalCents, reference: order.id, idempotencyKey: \`checkout-\${order.id}\` });`,

  checkout: `# Show the checkout (browser)

Simplest: redirect the customer to checkout_url.

Or open it over the page with the browser script, passing the exact checkout origin so no other page can be opened:

    import { Recievr } from "@recievr/js";
    Recievr.open({ url: checkoutUrl, onComplete: () => location.assign("/orders/" + id) }, [process.env.NEXT_PUBLIC_RECIEVR_URL]);

Opening it over the page only works from the sites the project listed as allowed. onComplete only updates the screen: the order is fulfilled by the webhook, never by the browser.`,

  webhooks: `# Webhooks (server)

Recievr sends a POST to the project's webhook URL when something happens. Header:

    recievr-signature: t=1733300000,v1=<hex HMAC-SHA256>

The signature is HMAC-SHA256 with the webhook secret over the string "{t}.{raw body}". To verify:

1. Read the raw body as bytes or text. Do not parse JSON first: a parsed and re-serialised body won't match.
2. Split the header on commas; take t and every v1 value.
3. Refuse if t is more than 300 seconds from now (a replay).
4. Compute the HMAC and compare with each v1 in constant time.
5. Only then parse the JSON.

Then:
- De-duplicate on event.id: deliveries are at least once. Store handled ids.
- For checkout.session.completed, read the checkout back (GET /v1/sessions/{id}) and fulfil only if its state is paid, converting, forwarding or settled. The webhook says "look"; the checkout record is the truth.
- Reply 2xx quickly. Any other reply, or a timeout, is retried later with backoff.
- Return 400 for a bad signature so it shows up in the delivery log.

Events: checkout.session.payment_detected, checkout.session.completed, checkout.session.underpaid, checkout.session.expired, checkout.session.held, checkout.session.refund_due, checkout.session.refunded, checkout.session.disputed, checkout.session.protected, payout.sent, payout.settled, payout.failed, balance.credited.`,

  states: `# Checkout states

| State | Meaning | What the project does |
| --- | --- | --- |
| open, awaiting_payment | Customer is choosing or hasn't paid | Nothing |
| confirming | Payment seen, waiting for it to be final | Show "processing" |
| paid, converting, forwarding | Final; being converted and sent on | Fulfil |
| settled | Money is in the developer's wallet | Fulfil |
| underpaid | Not enough arrived; a top-up to the same address still completes it | Wait, ask for the rest, or refund |
| expired | Nothing arrived in time; a late payment still completes it | Offer a new checkout |
| held, failed, refunded | Needs a person, or returned | Check the project's records |

Fulfil once, keyed on the order, even if both a webhook and a page reload report success.`,

  testing: `# Testing

- Use a test key (rcsk_test_...). Test checkouts behave like live ones on test networks; no real money moves.
- Webhooks need a public https URL. While developing, use a tunnel to the local server and set it as the project's webhook URL.
- Check: a completed payment fulfils the order once; a replayed delivery is ignored; a delivery with a changed body is refused with 400; an expired checkout leaves the order unpaid; the browser can't change the amount.`,

  live: `# Before going live

- [ ] The secret key is only on the server and only in environment variables.
- [ ] The amount is read from the database on the server.
- [ ] The webhook route verifies the raw body before parsing, rejects stale timestamps and de-duplicates on event.id.
- [ ] Orders are fulfilled from the webhook plus a read-back of the checkout, never from the browser.
- [ ] The webhook route answers within a few seconds and does slow work afterwards.
- [ ] The live key and live webhook secret are set in production; the test ones are not used there.
- [ ] Failed webhook deliveries are watched (the project's dashboard shows them).`,
} as const;

export type GuideSection = keyof typeof GUIDE_SECTIONS;
export const GUIDE_SECTION_NAMES = Object.keys(GUIDE_SECTIONS) as GuideSection[];

export function guide(section?: GuideSection): string {
  if (section) return GUIDE_SECTIONS[section];
  return GUIDE_SECTION_NAMES.map((s) => GUIDE_SECTIONS[s]).join("\n\n");
}

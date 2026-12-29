# Getting paid, proving it, showing it

Three tools around a payment. None of them holds money or adds a signer operation.

## Invoice reminders

An invoice emailed with a due date (`bill` on its payment link, or any billing plan's invoice) reminds the customer
3 days before, on the day, then 3, 7 and 14 days after.

- **Never after payment.** Read from the invoice's own checkouts each time. Money still confirming holds reminders too.
- **Never twice.** Each is recorded before it's emailed, so a crash can lose one but not repeat it. After downtime only
  the latest goes out.
- **Easy to stop.** Every email has a link. It asks first, because mail scanners open links. The business can stop them
  too. Stopping is final for that invoice.
- **The address goes when reminding ends**: paid, stopped, closed or the last one sent.

Sent by the billing job (`services/recievr-api/src/billing.ts`), at most 3 a day to one address.

## Proof of payment

`/p/<payment>.<secret>`: a page that reads the payment again each time it's opened. It says Paid, Partly refunded,
Refunded, Being checked or Not paid. Made only once a payment is confirmed, by the customer on their receipt or by the
business on the payment's page. The page tells the reader to check the address bar, because a copy of the page could
still be made on another domain.

## Income record

`/i/<project>.<share>.<secret>`: monthly totals for a lender, landlord or accountant. Made by an owner, admin or finance
member with a passkey touch, ends within 90 days, and can be turned off.

- Months without a payment are shown, so a gap can't be hidden.
- It shows how many wallets paid and the largest one's share. A business can pay itself; this makes that visible, but
  doesn't prove the payments were sales.
- It never shows customers, orders or wallet addresses.
- Above 10,000 payments it refuses rather than show a total that leaves some out.

The gateway sends test links (`prft_`, `inct_`) to the sandbox and all others to live, with no fallback.

## Invoices in parts

A deposit now, the rest later, on one link.

- **Making one:** in the dashboard, tick "Take it in parts" on an invoice and name 2 to 6 parts. The last is whatever is left, so the parts always add up to the total.
- **Asking for the next part:** a person at the business presses "Ask for Balance". It is refused until the part before it is confirmed and past any review, read from its checkouts and not from a flag. A deposit that was refunded in full doesn't count as paid.
- **What the customer sees:** the same link each time. It takes the part that was asked for last. Between parts it says the part is paid and the business will ask for the next one.
- **No double payment:** once any checkout for a part is paid, the link won't open another for that part, even if the paid one had run out of time.
- **Paid short:** opening any invoice again, in parts or not, brings back the same checkout asking only for what's missing, for six days after it ran out. After that the link asks the customer to contact the business, and never asks for the whole price a second time.
- **References:** each payment comes back as `INV-7 part 1 of 2`, so a deposit is never booked as the whole invoice.
- **Fees:** each part is its own payment, so the minimum fee applies to each.
- **Limits:** no end date on an invoice in parts, since a balance could otherwise become unpayable. The customer's email address is kept only until the last part is asked for.

Code: `askNextPart` in `packages/recievr-engine/src/engine.ts`; tests in `packages/recievr-engine/test/parts.test.ts`.

## Approximate local price

The checkout shows about what the price is in the customer's own currency, from the European Central Bank's daily rates. See `RECIEVR_LOCAL_PRICES` in the developer guide. Shown only, never charged. Code: `services/recievr-api/src/local-prices.ts`.

## Saving a business's record

A business's settings, keys, payout addresses, links and plans are one record. Never write it whole with `putMerchant` after reading it: another change may have landed in between, and it would be undone. Use the engine's `save(before, after)`, which applies only what changed, inside the database's lock. `services/recievr-api/test/merchant-race.test.ts` proves it on two servers.

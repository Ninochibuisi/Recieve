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

# Recieve on receive.su

How the name and the domain show up everywhere a merchant, a developer or a
customer meets Recieve, on and off chain. No logo yet: everything below uses
the word mark and the domain, and a logo slots in later without changing any
contract.

## Domain layout

| Host | What it is | Notes |
| --- | --- | --- |
| `receive.su` | Public site: pricing, docs, sign-up, referral landing (`/?ref=CODE`) | `RECIEVE_SITE_URL`. Every checkout footer links here with the shop's referral code |
| `pay.receive.su` | Merchant API and hosted checkout | `RECIEVE_PUBLIC_URL` and the checkout origin. The default for `@recieve/node`, `@recieve/js` and the developer MCP server, so integrating needs only an API key |
| `desk-<random>.receive.su` | Owner dashboard | Not linked anywhere, not in public DNS listings beyond the record itself, passkey only. Pick a fresh random label; `desk-7k2` in `.env.example` is a placeholder |
| `alerts@receive.su` | Outbound alerts and receipts | Publish SPF, DKIM and DMARC (`p=reject`) before the first email goes out |

Turn on HSTS with preload for the apex once every subdomain serves https, and
add a CAA record limiting certificates to the one authority you use.

## Developers integrate against the domain

The SDKs default to `https://pay.receive.su`:

    import { Recieve } from "@recieve/node";
    const recieve = new Recieve({ apiKey: process.env.RECIEVE_API_KEY! });

`baseUrl` (or `RECIEVE_URL` for the MCP server and the snippets it writes) is
only for someone running their own Recieve server. Shorter setup means more
shops finish integrating, which is where volume comes from.

## On chain

Every payment touches a Recieve contract, so the chain itself is a place to be
seen and trusted.

1. **Contracts say who runs them.** The fee contract and the forwarder factory
   expose `site()`, which returns `https://receive.su`. Any explorer's "Read
   contract" tab shows it, and the test "every contract says who runs it, on
   chain" keeps it there. It's a constant: it costs no storage and cannot be
   changed by anyone.
2. **Verified source on every explorer.** Verify the router, fee contract,
   forwarder factory and forwarder implementation on each chain's explorer
   (Etherscan, Arbiscan, Basescan and the rest) from the exact compiler input
   in `packages/recieve-contracts`. Verified code is what a careful customer or
   a merchant's auditor checks first.
3. **Name tags.** Submit public name tags ("Recieve: Router", "Recieve: Fee",
   "Recieve: Forwarder Factory", "Recieve: Relayer") through each explorer's
   name tag form, linking `https://receive.su`. Wallets and explorers then show
   "Recieve" next to every payment instead of a bare address. Never tag deposit
   addresses: they are per payment and tagging them would undo customer privacy.
4. **ENS names.** `.su` is signed with DNSSEC, so `receive.su` can be imported
   into ENS as a DNS name without buying an `.eth`. Before doing it, confirm
   the live chain of trust (`dig +dnssec DS su.` and a DS record for
   `receive.su` from the registrar). Then set primary names for the relayer
   and the contracts (`router.receive.su`, `relayer.receive.su`) so wallets
   that resolve reverse names show them. The hot payout wallet gets no public
   name.

Nothing in this list touches keys. Name tags and ENS records are set from an
owner wallet that holds no customer funds; the signer stays the only thing
that moves money.

## In the product

- The checkout footer carries the mark and links to the site with the shop's
  referral code (merchant can turn the line off).
- The receipt asks "Did you enjoy paying with Recieve?" and the answer feeds
  the satisfaction score on the owner dashboard.
- Emails come from `alerts@receive.su`.

## Open decision

The product is spelled "Recieve" and the domain "receive.su". Customers who
type the name from memory will spell it the dictionary way. Either rename the
product to "Receive", or also register the misspelt domain and redirect it.

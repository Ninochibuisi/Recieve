# Recievr on recievr.com

How the name and the domain show up everywhere a merchant, a developer or a
customer meets Recievr, on and off chain. No logo yet: everything below uses
the word mark and the domain, and a logo slots in later without changing any
contract.

## The look

Every app takes its colours, type, menu, status marks, notes, empty and loading states from one file, `brand/look.css`.
Change it there, never in one app.

- **Ink holds the money, paper holds the list.** One dark panel a screen, with the amount.
- **Lime means here, or go.** The page you're on, the action on ink, money just in. Never decoration.
- **The block.** The small rounded square the logo is drawn in makes the charts, status marks and empty states.
- **A status is a block and a word.** Only what needs someone is filled in. A count shows only above zero.
- **Layers, not shadows.** A white card on a grey tray on the page.
- **Every shop has a card.** Its finish and its pattern of blocks come from the shop itself (`brand/pass.ts`), or from the
  colour it picked. The wallet on Home holds them; a slip (white on a tray, status on the edge) is one payment.
- **Buttons keep their own design in each app.** The shared file doesn't style them.
- **Things move as themselves.** What was tapped grows into its page and goes back to its place, the mark slides along
  the menu, a sheet leaves the way it came (`brand/move.ts`). None of it runs for people who ask for less motion, and a
  sheet that showed a secret is gone at once.
- **Every screen is checked for use.** The browser suites run `brand/test/usable.mjs` on each screen they reach: four
  widths, light and dark, thumb-sized controls, nothing cut or off the side, names, labels and contrast.
- Text meets WCAG AA in light and dark. `apps/recievr-checkout/test/contrast.test.ts` reads the file and checks.

## Domain layout

| Host | What it is | Notes |
| --- | --- | --- |
| `recievr.com` | Public site: pricing, docs, sign-up, referral landing (`/?ref=CODE`) | `RECIEVR_SITE_URL`. Every checkout footer links here with the shop's referral code |
| `pay.recievr.com` | Merchant API and hosted checkout | `RECIEVR_PUBLIC_URL` and the checkout origin. The default for `@recievr/node`, `@recievr/js` and the developer MCP server, so integrating needs only an API key |
| `app.recievr.com` | Merchant dashboard: sign-up, sign-in, projects | `RECIEVR_APP_ORIGIN`. Passkeys are tied to this exact name, so pick it once |
| `desk-<random>.recievr.com` | Owner dashboard | Not linked anywhere, not in public DNS listings beyond the record itself, passkey only. Pick a fresh random label; `desk-7k2` in `.env.example` is a placeholder |
| `alerts@recievr.com` | Outbound alerts and receipts | Publish SPF, DKIM and DMARC (`p=reject`) before the first email goes out |

`recievr.org` and `recievr.online` are held so nobody else can use them to imitate Recievr. Point both at a
permanent (301) redirect to `https://recievr.com`, serve nothing else on them, never send email from them, and
publish a reject-all mail policy so they can't be used to fake Recievr's email: an SPF record of `v=spf1 -all`,
DMARC `p=reject`, and a null MX record (`MX 0 .`). Keep auto-renewal on for all three.

Turn on HSTS with preload for the apex once every subdomain serves https, and
add a CAA record limiting certificates to the one authority you use.

## Developers integrate against the domain

The SDKs default to `https://pay.recievr.com`:

    import { Recievr } from "@recievr/node";
    const recievr = new Recievr({ apiKey: process.env.RECIEVR_API_KEY! });

`baseUrl` (or `RECIEVR_URL` for the MCP server and the snippets it writes) is
only for someone running their own Recievr server. Shorter setup means more
shops finish integrating, which is where volume comes from.

## On chain

Every payment touches a Recievr contract, so the chain itself is a place to be
seen and trusted.

1. **Contracts say who runs them.** The fee contract and the forwarder factory
   expose `site()`, which returns `https://recievr.com`. Any explorer's "Read
   contract" tab shows it, and the test "every contract says who runs it, on
   chain" keeps it there. It's a constant: it costs no storage and cannot be
   changed by anyone.
2. **Verified source on every explorer.** Verify the router, fee contract,
   forwarder factory and forwarder implementation on each chain's explorer
   (Etherscan, Arbiscan, Basescan and the rest) from the exact compiler input
   in `packages/recievr-contracts`. Verified code is what a careful customer or
   a merchant's auditor checks first.
3. **Name tags.** Submit public name tags ("Recievr: Router", "Recievr: Fee",
   "Recievr: Forwarder Factory", "Recievr: Relayer") through each explorer's
   name tag form, linking `https://recievr.com`. Wallets and explorers then show
   "Recievr" next to every payment instead of a bare address. Never tag deposit
   addresses: they are per payment and tagging them would undo customer privacy.
4. **ENS names.** ENS can import a DNS name only if its whole chain is
   signed with DNSSEC, and it is not settled that `.to` publishes a DS record
   in the root (`dig DS to. +dnssec` answers it in one line). If it does, sign
   `recievr.com` at the registrar and import it. If not, register `recievr.eth`
   and set its `url` text record to `https://recievr.com`. Either way, give the
   relayer and the contracts names (`router.recievr.eth` or
   `router.recievr.com`, `relayer...`) and set them as primary names so wallets
   that resolve reverse names show them. The hot payout wallet gets no public
   name.

Nothing in this list touches keys. Name tags and ENS records are set from an
owner wallet that holds no customer funds; the signer stays the only thing
that moves money.

## In the product

- The checkout footer carries the mark and links to the site with the shop's
  referral code (merchant can turn the line off).
- The receipt asks "Did you enjoy paying with Recievr?" and the answer feeds
  the satisfaction score on the owner dashboard.
- Emails come from `alerts@recievr.com`.

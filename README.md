# Recievr

Multi-asset crypto checkout, run as its own service. Projects (Senfive and others) create a checkout over the API, the customer pays in the token they hold, and the project receives a signed webhook once the payment is final on chain.

- Checkout and API: `pay.recievr.com`
- Owner dashboard: a private subdomain, passkey sign-in only

## Layout

| Path | What |
| --- | --- |
| `packages/recievr-core` | Chains, tokens, payment rules, webhooks. No I/O. |
| `packages/recievr-chain` | Watching chains, live prices, conversion quotes |
| `packages/recievr-engine` | Sessions, deposits, conversion, forwarding, payouts, storage |
| `packages/recievr-node` | Server SDK for projects (one file, no dependencies) |
| `packages/recievr-js` | Browser embed |
| `services/recievr-api` | HTTP API, owner dashboard server, `pnpm recievr` command line |
| `apps/recievr-checkout` | The page customers pay on |
| `apps/recievr-admin` | The owner dashboard |

## Run it

```bash
pnpm install
pnpm test
pnpm build
pnpm recievr owner add --email you@example.com
```

Developer guide (API, webhooks, settings, the signer): `docs/recievr-developers.md`. Configuration: `services/recievr-api/.env.example`. Integration, payment rules and the dashboard: `docs/recievr-integrate.md`. Security: `docs/recievr-security.md`.

Funds only ever move through the signer service. Recievr holds no keys of its own.

# Covanto

Multi-asset crypto checkout, run as its own service. Projects (Senfive and others) create a checkout over the API, the customer pays in the token they hold, and the project receives a signed webhook once the payment is final on chain.

- Checkout and API: `pay.senfive.com`
- Owner dashboard: a private subdomain, passkey sign-in only

## Layout

| Path | What |
| --- | --- |
| `packages/covanto-core` | Chains, tokens, payment rules, webhooks. No I/O. |
| `packages/covanto-chain` | Watching chains, live prices, conversion quotes |
| `packages/covanto-engine` | Sessions, deposits, conversion, forwarding, payouts, storage |
| `packages/covanto-node` | Server SDK for projects (one file, no dependencies) |
| `packages/covanto-js` | Browser embed |
| `services/covanto-api` | HTTP API, owner dashboard server, `pnpm covanto` command line |
| `apps/covanto-checkout` | The page customers pay on |
| `apps/covanto-admin` | The owner dashboard |

## Run it

```bash
pnpm install
pnpm test
pnpm build
pnpm covanto owner add --email you@example.com
```

Configuration: `services/covanto-api/.env.example`. Integration, payment rules and the dashboard: `docs/covanto-integrate.md`. Security: `docs/covanto-security.md`.

Funds only ever move through the signer service. Covanto holds no keys of its own.

# Recieve

Multi-asset crypto checkout, run as its own service. Projects (Senfive and others) create a checkout over the API, the customer pays in the token they hold, and the project receives a signed webhook once the payment is final on chain.

- Checkout and API: `pay.senfive.com`
- Owner dashboard: a private subdomain, passkey sign-in only

## Layout

| Path | What |
| --- | --- |
| `packages/recieve-core` | Chains, tokens, payment rules, webhooks. No I/O. |
| `packages/recieve-chain` | Watching chains, live prices, conversion quotes |
| `packages/recieve-engine` | Sessions, deposits, conversion, forwarding, payouts, storage |
| `packages/recieve-node` | Server SDK for projects (one file, no dependencies) |
| `packages/recieve-js` | Browser embed |
| `services/recieve-api` | HTTP API, owner dashboard server, `pnpm recieve` command line |
| `apps/recieve-checkout` | The page customers pay on |
| `apps/recieve-admin` | The owner dashboard |

## Run it

```bash
pnpm install
pnpm test
pnpm build
pnpm recieve owner add --email you@example.com
```

Configuration: `services/recieve-api/.env.example`. Integration, payment rules and the dashboard: `docs/recieve-integrate.md`. Security: `docs/recieve-security.md`.

Funds only ever move through the signer service. Recieve holds no keys of its own.

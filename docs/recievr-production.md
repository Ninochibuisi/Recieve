# Running Recievr in production

How to put Recievr on real servers. What to do when something goes wrong is in `recievr-operations.md`; what still stands between here and public money is in `recievr-launch-readiness.md`.

## What runs

| Process | What it does | Reachable from |
| --- | --- | --- |
| Live server (`api`) | API, hosted checkout, owner dashboard, timed jobs | The gateway; the owner dashboard only from the owners' networks |
| Sandbox server (`api` with `RECIEVR_SANDBOX=1`) | Test keys, simulated payments, merchant dashboard | The gateway and the merchant dashboard's address |
| Gateway (`gateway`) | One public address: test keys and test checkouts to the sandbox, everything else to live | The edge proxy |
| Postgres 16 | Records, ledger, locks. One database for live, another for the sandbox | Only the servers |
| Edge proxy (`deploy/nginx.conf`) | TLS, limits per address | The internet |
| Signer (separate service, its own machine) | The only thing that moves money | Only the live server |

Any number of live servers can answer requests; one at a time runs the timed jobs (chosen by a Postgres lock, taken over within a second if it stops). Schema changes also run one server at a time, so servers can start together.

## Steps

1. **Build the image.** `docker build -f deploy/Dockerfile -t recievr .` It runs as an unprivileged user on a read-only filesystem, with a health check on `/readyz`, and includes `pg_dump` for backups. It builds with the classic builder too (`DOCKER_BUILDKIT=0`), so a host without BuildKit should build this file rather than detect the app on its own. The public site has its own image, `deploy/site.Dockerfile`: a static server that sends the security headers written in `apps/recievr-site/public/_headers`. Use it wherever the host doesn't read `_headers` files.
2. **Settings.** Copy `services/recievr-api/.env.example` to `deploy/live.env` and `deploy/sandbox.env` and fill them in. Secrets stay in those files or your secret store; `deploy/*.env` is never committed. Businesses sign up and sign in on the live server's dashboard (`app.recievr.com`, port 8790). It is the only merchant dashboard. Test mode is a switch inside it: the live server passes those requests to the sandbox server over the signed test link (below), so there is no second sign-in. In `live.env` set `RECIEVR_APP_ORIGIN=https://app.recievr.com` and leave `RECIEVR_APP_OTHER_URL` empty. The sandbox server's own dashboard is never public: the edge sends `app.recievr.com` to the live server and `live.recievr.com` redirects there. Both need `RECIEVR_APP_SMTP_URL` and `RECIEVR_APP_MAIL_FROM` for sign-up codes.
3. **Database.** One Postgres per server kind. Run schema changes as the owner login: `docker compose -f deploy/compose.yml run --rm live cli migrate`. For the separate logins (the server can only add ledger rows, never change them) see `docs/sql/recievr-roles.sql`.
4. **Owners.** `... run --rm live cli owner add --email <owner>` for each of the two owners, then restart the live server so the owner dashboard starts. Each owner opens their link within 30 minutes and adds a passkey on the device they'll use, then a second passkey on another device.
5. **Revenue wallet** (below).
6. **Preflight.** `... run --rm live cli doctor`. Fix every `FIX` line; read every `check` line. It exits non-zero while anything blocks taking real money.
7. **Start.** `docker compose -f deploy/compose.yml up -d`, then the edge proxy. Check `/readyz` from inside the network (the proxy hides it from outside).
8. **Live businesses.** Businesses sign up on `app.recievr.com` and take live payments at once, with no limits of their own and no review, like other crypto-only gateways. Every payment is screened, and a flagged one is held until you look. The server-wide launch limits still apply to every project: `RECIEVR_LIMIT_CHECKOUT_CENTS` (default $5,000 a checkout) and `RECIEVR_LIMIT_DAILY_CENTS` (default $25,000 a project a day); 0 turns either off. Business details are optional. When a business sends them, approve or decline under Businesses in the owner dashboard (a passkey touch). Approving adds no limits; a decline stops live payments until they send again. To cap one business, set its level there. Businesses that signed up while sign-up set starter limits by itself keep them until you run `... run --rm live cli limits drop-starter` (a dry run) and then the same with `--apply`. `... run --rm live cli projects add ...` still works for a project you set up yourself.

## The revenue wallet: where Recievr's fees go

Recievr earns its fee on every settled payment. Depending on how the customer paid, the fee lands in one of two places, and both end in the same treasury:

| How the customer paid | Where the fee goes |
| --- | --- |
| From a wallet, through the payment contract | Straight to the treasury, in the same transaction, by the contract itself |
| To a one-time payment address (forwarder) | Straight to the treasury when the forwarder pays the merchant |
| The older address path | Into Recievr's own sending wallet first; the server moves it to the treasury once a wallet holds `RECIEVR_REVENUE_MIN_DOLLARS` (default $100) of fees |

To set it up:

1. **Make the treasury.** One multisig per chain that both owners control (for example 2 of 2, or 2 of 3 with a recovery key kept offline). It must be a contract, never a plain wallet and never the hot wallet. Write down its address with the exact capital letters.
2. **Deploy the payment contracts paying it.** The treasury is fixed into the contracts at deployment and can't be changed afterwards. `pnpm --filter @recievr/contracts deploy-plan <plan.json>` checks the plan before you sign anything: the chain is right, the treasury is a contract, the relayer is a plain wallet, every address has its exact capitals. It prints the unsigned deployment for the deployer to sign.
3. **Tell the servers.** `RECIEVR_TREASURY_<CHAIN>=<address>` in `live.env` for each chain. A live server refuses to start if a chain with a payment contract has no treasury, if the treasury isn't a contract, or if it differs from the one the contracts pay.
4. **Let the signer pay it.** The signer refuses transfers to addresses it doesn't know. Add each treasury to its list of allowed destinations, or fee moves from Recievr's wallets will be refused (the owners get an alert after five tries, and the fees stay where they are).
5. **Watch it.** The owner dashboard's Overview shows fees earned: in the treasury, waiting in Recievr's wallets, and on the way. `recievr revenue report [--days 30]` prints the same; `recievr revenue plan` shows what the next run would move, without moving anything.

## Backups

Set `RECIEVR_BACKUP_KEY` (`recievr backup-key new`; keep a copy off the server, without it a backup can't be read), `RECIEVR_BACKUP_DIR`, and the `RECIEVR_BACKUP_S3_*` settings for a copy off the machine. The server running the timed jobs takes one sealed backup a day, uploads it, keeps the newest `RECIEVR_BACKUP_KEEP`, and alerts the owners if any step fails. Restore with `recievr restore <file> --into <empty database>`; it checks every row count and the whole ledger. Practise a restore every quarter.

## Edge and limits

`deploy/nginx.conf` ends TLS and limits each address: API 20 requests a second, checkout 10, sign-in 10 a minute. Behind it the servers keep their own limits per key and per session, and the money limits (payouts a day, checkouts a day, sign-in failures) are shared by every server through Postgres. Set `RECIEVR_TRUST_PROXY=1` only when nothing but the proxy can reach the servers. Put a CDN or WAF in front for network floods. Install it as `/etc/nginx/conf.d/recievr.conf`; it passes `nginx -t` against the stock nginx config. Run `nginx -t` again after adding your certificates.

## Changing secrets

The data key, backup key and webhook secrets rotate as `recievr-operations.md` describes. For the pepper: set the new `RECIEVR_PEPPER` and `RECIEVR_OLD_PEPPER` to the old one, pause money going out, stop every server, run `recievr pepper rotate` (a dry run that changes nothing and shows one sample of each kind of change), then `recievr pepper rotate --apply`. It rebuilds the merchant account and team activity lookups in one transaction and signs everyone out. API keys and approval keys can't be rebuilt, because Recievr never kept them: reissue them (`recievr projects rotate-key`) and tell each merchant.

### Test mode inside the live dashboard

Merchants have one account, on the live dashboard. Test mode is a switch at the top of it that shows their test projects, served by the sandbox server through a private, one-way link. Set the same random secret (at least 32 characters) on both servers:

- `live.env`: `RECIEVR_TEST_LINK_URL=http://sandbox:8789` and `RECIEVR_TEST_LINK_SECRET=<secret>`
- `sandbox.env`: `RECIEVR_TEST_LINK_SECRET=<secret>`

The live server can ask the sandbox for a signed-in person's test projects. The sandbox has no way into the live server. The edge proxy refuses `/internal/` from the internet.

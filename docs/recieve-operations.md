# Running Recieve

How Recieve is run day to day: what to set up, what alerts mean, what to do when something goes wrong, and the drills that prove the safety parts work. Build plan M7.

## 1. What a live server needs

| Part | Setting | Why |
| --- | --- | --- |
| A second node provider per chain | `RECIEVE_WITNESS_RPC_<CHAIN>`, from a different company than `RECIEVE_RPC_<CHAIN>` | No payment counts until the second provider holds the same transfer in the same block. A live server refuses to start without one for every chain it watches, or with one from the same provider. |
| Postgres | `DATABASE_URL` | Every server shares it. Several servers can answer requests; one at a time runs the timed jobs (below). |
| Backup key | `RECIEVE_BACKUP_KEY`, made with `pnpm recieve backup-key new`; a copy kept off the server | Backups are sealed with it. Without the key a backup is useless, to an attacker and to you. |
| Owner alert email | `RECIEVE_SMTP_URL`, `RECIEVE_ALERT_FROM` | Every alert below goes to the owners by email. Without them alerts only reach the server log. |
| Ledger anchor | `RECIEVE_LEDGER_ANCHOR`, from the daily checkpoint email | Lets the ledger check prove nothing before it was rewritten. |

### Several servers, one set of timed jobs

Any number of servers can answer the merchant dashboard and the API. The timed jobs (reconciliation, the daily ledger checkpoint, clearing old sign-in records, clearing expired dashboard sessions) run in one server only: the one holding a Postgres advisory lock on its own connection (`services/recieve-api/src/leader.ts`). Every server checks the lock every 5 seconds and before each job. If the holder stops, Postgres drops its connection and the lock with it, and the next server to check takes over. The others log "another server runs the timed jobs; this one answers requests and stands by".

The M4 load test showed the dashboard needs two or more processes to hold sign-in times under a flood. Run at least two.

### Two providers must agree

Before a payment counts, the server asks the second provider for the block at that height and the transfer log in it (`packages/recieve-chain/src/witness.ts`). It asks only about block numbers, block hashes and the token contract, never about Recieve's addresses, so the second provider learns no more than the first. Until it agrees the payment is held one confirmation short:

- it disagrees (a different block, or the transfer is missing or different): owners are alerted at once;
- it is behind or can't be reached: owners are alerted if this lasts 15 minutes.

Known limit: outgoing payout confirmations and transaction lookups still read from one provider. They move money only after the signer's own checks, which have their own two providers (signer service).

## 2. Alerts

Every alert reaches both owners by email and the server log. Each kind is sent at most once an hour (`services/recieve-api/src/alarms.ts`).

| Alert | Raised when | First thing to do |
| --- | --- | --- |
| The signer refused or failed a request | Any call to the signer fails, except when it is only waiting for an approval | Look at the payout or forward it was for. Many refusals in a row: pause. |
| A payout above normal | At least $500 and more than three times the project's largest recent payout, or $1,000 or more as a first payout | Check the project's activity log for a new destination or key change. |
| A new payout address | A destination is added, or a project's settlement address changes | Confirm with the merchant through a channel you already know is theirs. |
| A sign-in surge | 200 failed sign-ins a minute across the dashboard | Usually an attack the shield is absorbing; watch that real sign-ins still work. |
| A watcher fell behind or stopped | A chain's watcher has not read the chain for 10 minutes, or is more than about 15 minutes of blocks behind | Check the node providers; payments wait, nothing is lost. |
| Money going out paused | Anyone pulled the stop switch, a decoy API key was used, or reconciliation found a difference (this includes any gap in the ledger's hash chain) | Follow the runbook below. |
| A held payment | The two providers disagree, or the second has not answered for 15 minutes | Disagreement: treat as a possible attack on a provider. Behind: check the provider. |
| Ledger checkpoint (daily) | Every day | Keep the line somewhere off the server. |

## 3. Incident runbook

### Who can stop money going out

Either owner, alone, with one passkey touch: owner dashboard, Overview, "Stop all money going out". It stops every payout, refund and forward on every server at once. Payments coming in are still recorded and credited. Starting again needs both owners, each with their own passkey, within an hour. The switch survives restarts.

Decoy API keys and reconciliation pull the same switch on their own.

### When something looks wrong

1. **Stop first, look second.** Pull the stop switch. It costs a delay, never money.
2. **Write down what you saw and when**, in one place both owners can read. The activity log in the owner dashboard already records who did what.
3. **Find the scope.** One project, one chain, one key, or everything? Run `pnpm recieve ledger verify --anchor <latest checkpoint>` and look at the latest reconciliation in the dashboard.
4. **Close the hole** with the steps below.
5. **Tell the merchants affected** (below).
6. **Start again** only when both owners agree the cause is fixed. Waiting payouts go out on the next run.
7. **Write it up** within a week: what happened, how it was found, what changes.

### Rotating secrets

| Secret | How | What breaks |
| --- | --- | --- |
| A project's API key | Owner dashboard, project, Settings, Replace (passkey), or `pnpm recieve projects rotate-key <id>` | The old key stops at once. Send the new one to the merchant. |
| A project's webhook secret | Owner dashboard, project, Settings, replace webhook secret (passkey) | The merchant must update their server. |
| A project's payout approval key | Owner dashboard, project, Settings, issue approval key (passkey) | The old one stops at once. |
| The data key (`RECIEVE_DATA_KEY`) | `pnpm recieve data-key new`, put the new key first, keep the old one listed until every record has been rewritten | Nothing, while the old key is still listed. |
| The backup key | `pnpm recieve backup-key new`, put it first in `RECIEVE_BACKUP_KEY`, keep older keys while their backups are kept | Nothing. |
| The pepper (`RECIEVE_PEPPER`) | `recieve pepper rotate`, dry run first. See below. | Every API key, approval key, referral code, team invite and dashboard session. |

**The pepper.** It is the key for every lookup hash: API keys, approval keys, merchant account email lookups, dashboard sessions, invites, referral codes and failure counters. A leaked pepper alone does not let anyone in (keys are random secrets; the pepper only hashes them), but with a copy of the database it lets someone test guesses, such as whether an email has an account. To change it: pull the stop switch and stop every server. Set the new `RECIEVE_PEPPER`, and `RECIEVE_OLD_PEPPER` to the old one. Run `recieve pepper rotate`: a dry run that writes nothing and prints the counts with one sample of each kind of change. Then `recieve pepper rotate --apply`, which rebuilds the merchant account email lookups and team activity lookups in one transaction (all or nothing; a row that doesn't match the old pepper stops it) and signs everyone out of the merchant dashboard. Start the servers, then reissue every project's API key and approval key and tell each merchant: those can't be rebuilt, because Recieve never kept them. Referral codes change too.

### Telling merchants

There is no broadcast to merchants yet. List the projects (`pnpm recieve projects list`) and write to each affected merchant directly, from the address they already know. Say what happened, what it means for their money, what they need to do (for example, put in a new API key) and when you will write again. Plain words, no internal names. Never ask them to send a key, a code or a recovery code by email.

### Restoring from backup

```bash
pnpm recieve restore <file> --into <url of an empty database>
```

It refuses a database that isn't empty, checks the file was not changed before loading anything, then checks every row count and the whole ledger against the head recorded at backup time. Point the servers at the new database only after it prints that everything matches.

### Practice

Every quarter, both owners together:

- run the pause drill (`pnpm --filter @recieve/api drill:pause` against a scratch Postgres) and pull and lift the real switch on the live dashboard at a quiet hour;
- restore the latest real backup into a scratch database and check it;
- stop the server holding the timed jobs and watch another take over;
- read this runbook and fix anything that no longer matches.

## 4. Drills

### Restore drill, run 2026-12-08

`services/recieve-api/test/backup.test.ts`, *restore drill*, against Postgres 16 (`RECIEVE_TEST_DATABASE_URL`, `RECIEVE_PG_BIN`).

1. A real database with the payout ledger and 25 posted entries across three projects.
2. `backup`: one repeatable-read snapshot records the ledger head and every table's row count, then `pg_dump --snapshot` dumps exactly that state. Sealed with AES-256-GCM under the backup key; the file is readable by its owner only.
3. `restore` into a second, empty database: the file opened, its tag checked, then loaded; row counts matched.
4. The restored ledger checked out end to end against the head recorded at backup time, and every balance matched the original.
5. The restored ledger was still append-only: an `update` was refused.
6. Restoring into a database that is not empty: refused.
7. A file with one byte changed: refused, and nothing was loaded.
8. The right file with the wrong data keys: the ledger check failed.

Result: passed. Run again with the leader tests: 6 passed, 0 failed.

The same run found a real fault: when Postgres closed an idle connection (for example after a database restart), the server crashed on an unhandled error. Fixed in `runtime.ts`; test *a database connection dropped while idle is replaced; the server doesn't stop*.

### Pause drill, run 2026-12-08

`pnpm --filter @recieve/api drill:pause` (`services/recieve-api/drills/pause-drill.ts`) with `DRILL_DATABASE_URL` pointing at a fresh Postgres 16 database. Every piece is built as `main.ts` builds it: the signer behind the switch and the alarms, the real owner dashboard server over HTTP, two owners signing in with passkeys. The sandbox chain stands in for the network and keeps balances, so nothing can be sent that isn't held.

```
0.22 s  setting up: a project with a funded balance and a payout address, two owners with passkeys
0.30 s  before the pause: a payout of 100 USDC went out (sent)
0.33 s  Ada pulled the stop with one passkey touch: 22 ms from asking to paused
0.34 s  while paused: a new payout of 250 USDC stays "queued" ("waiting on the signer: money going out is
        paused until two owners lift it"); the chain shows nothing more sent
0.34 s  while paused: a 500 USDC payment coming in was still recorded and credited
0.37 s  Ada asked to lift it twice: still paused (it needs a second owner)
0.42 s  after a restart: still paused, and the waiting payout still hasn't gone
0.46 s  Ada and Grace both lifted it with passkeys: 16 ms for the second vote
0.47 s  after lifting: the waiting 250 USDC payout went out on the next run
0.49 s  the ledger checks out end to end (12 rows); balance left 1150 USDC = 1000 + 500 in, 350 out
0.50 s  owner alerts sent: a new payout address was added | paused all money going out | resumed money going out

PAUSE DRILL PASSED
```

Result: passed. The run found that the owner dashboard had no control for the switch (it existed only as an API call, which nobody can make calmly in an incident). The Overview page now has it, with a browser test (*stop switch: one owner stops all money going out; starting again takes both*).

### Failover drill, run 2026-12-08

Two sandbox servers on one Postgres (ports 8801 and 8802). Server A took the timed jobs; B logged that it stood by. A was killed with `kill -9`. B took the jobs over 411 ms later (the worst case is about 5 seconds, one check interval). A, started again, came back as standby. At every point exactly one advisory lock was held. Also covered by tests in `services/recieve-api/test/leader.test.ts`, including against a real Postgres.

## 5. Staff security (platform plan 5.3)

These are habits and settings for people, so code can't enforce them. Each owner confirms each line, and the list is checked again at every quarterly practice.

- [ ] Work is done on a managed device used for nothing else. No code from a recruiter, a "technical test" or a stranger's repository is ever run on it.
- [ ] Every account that touches Recieve (GitHub, npm, the cloud, the domain registrar, DNS, email) uses FIDO security keys or passkeys only. Text-message and app codes are turned off where the service allows it.
- [ ] Each owner has two security keys enrolled, one kept away from the other.
- [ ] Recovery codes for the owner dashboard are printed or in a password manager, not on the work device's desktop.
- [ ] No email asking to "update your 2FA", "verify your account" or "approve a login" is acted on from a link; go to the site directly.
- [ ] Nobody shares a key, a recovery code or a passkey prompt with anyone, including the other owner.
- [ ] A phishing and fake-recruiter drill once a quarter.
- [ ] Releases need two people: one writes, one approves. Only CI deploys.

Status: written down here; not yet confirmed by the owners.

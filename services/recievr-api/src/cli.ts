/**
 * Owner tools. Projects (one per site or app that takes payments) are added
 * here, on the server, not over the internet.
 *
 *   pnpm recievr projects add --name "Senfive" --domain senfive.com \
 *     --webhook https://senfive.com/api/recievr --origin https://senfive.com \
 *     --settle arbitrum:USDC:0xYourWallet [--settle-xpub xpub... (optional)]
 *   pnpm recievr projects list
 *   pnpm recievr projects rotate-key <project id>
 *   pnpm recievr data-key new
 *   pnpm recievr owner add --email you@example.com
 *   pnpm recievr decoy-key new
 *   pnpm recievr ledger verify | head | open [--apply]
 *   pnpm recievr revenue report | plan
 *   pnpm recievr backup --out <file>   /   pnpm recievr restore <file> --into <url>
 *
 * It uses the same settings as the server (DATABASE_URL or RECIEVR_DATA_DIR,
 * RECIEVR_DATA_KEY, RECIEVR_PEPPER). With a local data folder, stop the server
 * first: only one process can open it.
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import type { ChainId } from "@recievr/core";
import { issueApiKey } from "@recievr/core";
import { AesGcmSealer, RecievrEngine, RevenueService, SqlPayoutStore, SqlRevenueStore, type EnginePorts } from "@recievr/engine";
import { RefusingSigner } from "./adapters.js";
import { doctor } from "./doctor.js";
import { backup, parseBackupKeys, restore } from "./backup.js";
import { engineSettings, loadConfig, parseAnchor } from "./config.js";
import { AccountStore } from "./accounts.js";
import { openRuntime, pgClient, withMigrationLock } from "./runtime.js";
import { addOwner, newEnrollLink, resetBackup } from "./owner.js";

const USAGE = `usage:
  recievr doctor                               checks every production setting against the database and chains
  recievr projects add --name <name> --domain <domain> --webhook <https url> --origin <https origin> [--origin ...]
                       --settle <chain>:<USDC|USDT>:<address> [--settle-xpub <xpub>]  (optional; the address alone is enough)
  recievr projects list
  recievr projects rotate-key <project id>
  recievr data-key new [--id k2]
  recievr owner add --email <address>          at most two owners; prints a passkey setup link
  recievr owner link --email <address>         a new passkey setup link (30 minutes)
  recievr owner reset-backup --email <address> new backup authenticator key and recovery codes
  recievr owner remove --email <address>
  recievr owner list
  recievr migrate                              schema changes; run as the database owner login
  recievr pepper rotate [--apply]              after a pepper change (RECIEVR_OLD_PEPPER to RECIEVR_PEPPER): rebuilds account lookups; dry run unless --apply
  recievr decoy-key new [--test]              a key that pauses money going out if anyone uses it
  recievr ledger verify [--anchor <n>:<hash>]  checks the ledger end to end
  recievr ledger head                          the ledger's latest row and hash, to keep off this machine
  recievr ledger open [--apply]                opening entries for balances older than the ledger (dry run unless --apply)
  recievr revenue report [--days 30]           Recievr's fees: in the treasury, waiting in its wallets, on the way
  recievr revenue plan                         dry run: what the next run would move to the treasury
  recievr limits drop-starter [--apply]        live businesses on the starter limits sign-up used to set: takes them off (dry run unless --apply)
  recievr backup-key new [--id b2]             a key for encrypting backups (RECIEVR_BACKUP_KEY); keep a copy off the server
  recievr backup --out <file>                  an encrypted backup of the database, with its ledger head and row counts
  recievr restore <file> --into <empty database url>
                                               restores, then checks every row count and the whole ledger against the backup`;

async function main(argv: string[]): Promise<number> {
  const [group, cmd, ...rest] = argv;

  if (group === "data-key" && cmd === "new") {
    const { values } = parseArgs({ args: rest, options: { id: { type: "string", default: `k${Date.now().toString(36)}` } } });
    console.log(`${values.id}:${randomBytes(32).toString("base64")}`);
    console.error("Put this first in RECIEVR_DATA_KEY (comma separated, newest first). Keep older keys listed until every record has been rewritten.");
    return 0;
  }
  if (group === "backup-key" && cmd === "new") {
    const { values } = parseArgs({ args: rest, options: { id: { type: "string", default: `b${Date.now().toString(36)}` } } });
    console.log(`${values.id}:${randomBytes(32).toString("base64")}`);
    console.error("Put this first in RECIEVR_BACKUP_KEY (comma separated, newest first) where backups are made and restored. Keep a copy somewhere that isn't this server and isn't with the backups: without it no backup can be read.");
    return 0;
  }
  if (group === "backup") {
    const cfg = loadConfig();
    const { values } = parseArgs({ args: [cmd ?? "", ...rest].filter(Boolean), options: { out: { type: "string" } } });
    const keys = parseBackupKeys(process.env.RECIEVR_BACKUP_KEY);
    if (!cfg.databaseUrl || !values.out || !keys[0]) {
      console.error("backup needs DATABASE_URL, RECIEVR_BACKUP_KEY and --out <file>");
      return 2;
    }
    const m = await backup({ url: cfg.databaseUrl, key: keys[0], out: values.out });
    const total = Object.values(m.rows).reduce((a, b) => a + b, 0);
    console.log(`Backup written to ${values.out}: ${Object.keys(m.rows).length} tables, ${total} rows, ledger at row ${m.ledger.n}. Encrypted with backup key ${keys[0][0]}.`);
    return 0;
  }
  if (group === "restore") {
    const cfg = loadConfig();
    const { values, positionals } = parseArgs({ args: [cmd ?? "", ...rest].filter(Boolean), options: { into: { type: "string" } }, allowPositionals: true });
    const keys = parseBackupKeys(process.env.RECIEVR_BACKUP_KEY);
    const file = positionals[0];
    if (!file || !values.into || keys.length === 0) {
      console.error("restore needs RECIEVR_BACKUP_KEY, a backup file and --into <empty database url>");
      return 2;
    }
    const m = await restore({ file, keys, into: values.into });
    console.log(`Restored ${Object.keys(m.rows).length} tables from the backup made ${m.createdAt}; every row count matches.`);
    // The ledger, end to end, up to the head recorded when the backup was made. Needs the same data keys.
    const db = pgClient(values.into);
    const problems = await new SqlPayoutStore(db, new AesGcmSealer(cfg.dataKeys)).verifyLedger(m.ledger);
    if (problems.length) {
      for (const p of problems) console.log(`problem: ${p}`);
      return 1;
    }
    console.log(`The restored ledger checks out: ${m.ledger.n} rows, every journal balanced, balances match, and its last row matches the backup's head.`);
    return 0;
  }
  if (group === "migrate") {
    const cfg = loadConfig();
    const rt = await openRuntime({ ...cfg, migrate: true });
    if (cfg.app.origin) await withMigrationLock(cfg.databaseUrl, () => new AccountStore(rt.db, rt.sealer, cfg.pepper).migrate());
    console.log(`Schema up to date (${rt.where}), with the ledger's append-only guards in place.`);
    return 0;
  }
  if (group === "pepper" && cmd === "rotate") {
    // The old pepper comes by environment, never the command line, so it stays out of the process list.
    const { values } = parseArgs({ args: rest, options: { apply: { type: "boolean", default: false } } });
    const old = process.env.RECIEVR_OLD_PEPPER ?? "";
    if (old.length < 32) {
      console.error("Set RECIEVR_OLD_PEPPER to the pepper being replaced, and RECIEVR_PEPPER to the new one.");
      return 2;
    }
    const cfg = loadConfig();
    const rt = await openRuntime(cfg);
    const accounts = new AccountStore(rt.db, rt.sealer, cfg.pepper);
    await withMigrationLock(cfg.databaseUrl, () => accounts.migrate());
    const r = await accounts.rekey(old, values.apply === true);
    console.log(`${values.apply ? "Done" : "Dry run, nothing written"}: ${r.accounts} account email lookups and ${r.activity} team activity lookups ${values.apply ? "moved" : "would move"} to the new pepper.`);
    for (const x of r.samples) console.log(`  ${x}`);
    console.log("\nThe pepper also hashes things that can't be rebuilt, because Recievr never kept them:");
    console.log("  every project's API key and approval key: reissue them (pnpm recievr projects rotate-key <project id>) and tell each merchant");
    console.log("  referral codes: they change, so links shared with the old code stop crediting");
    if (!values.apply) console.log("\nRun again with --apply, with every server stopped and money going out paused.");
    return 0;
  }
  if (group === "decoy-key" && cmd === "new") {
    const { values } = parseArgs({ args: rest, options: { test: { type: "boolean", default: false } } });
    const k = issueApiKey("secret", values.test ? "test" : "live", randomBytes(32).toString("hex"));
    console.log(k.plaintext);
    console.error(`Add ${k.keyId} to RECIEVR_DECOY_KEY_IDS (comma separated) and restart. Then plant the key where a thief would look: an old backup, a config file, a password vault entry named for production.`);
    console.error("If anyone ever uses it, money going out pauses and every owner is told. Nobody honest has a reason to.");
    return 0;
  }
  if (group === "ledger") {
    const cfg = loadConfig();
    const rt = await openRuntime(cfg);
    const { values } = parseArgs({ args: rest, options: { anchor: { type: "string" }, apply: { type: "boolean", default: false } } });
    if (cmd === "head") {
      const h = await rt.payoutStore.ledgerHead();
      console.log(`${h.n}:${h.hash}`);
      console.error("Keep this somewhere off this machine. Later, RECIEVR_LEDGER_ANCHOR or --anchor with it proves the ledger up to here was never rewritten.");
      return 0;
    }
    if (cmd === "verify") {
      const anchor = parseAnchor(values.anchor ?? cfg.ledgerAnchor);
      const problems = await rt.payoutStore.verifyLedger(anchor ?? undefined);
      const h = await rt.payoutStore.ledgerHead();
      if (problems.length === 0) {
        console.log(`The ledger checks out: ${h.n} rows, every journal balanced, balances match${anchor ? `, and row ${anchor.n} matches the copy kept off this machine` : ""}.`);
        return 0;
      }
      for (const p of problems) console.log(`problem: ${p}`);
      return 1;
    }
    if (cmd === "open") {
      const plan = await rt.payoutStore.openFromBalances(values.apply);
      if (plan.length === 0) {
        console.log("Every balance is already in the ledger. Nothing to do.");
        return 0;
      }
      // Sample of each kind of entry, so the run can be checked before it's applied.
      const kinds = new Map<string, typeof plan>();
      for (const j of plan) {
        const kind = j.legs.map((l) => (l.amount > 0n ? "+" : "-") + l.account).join(" ");
        kinds.set(kind, [...(kinds.get(kind) ?? []), j]);
      }
      for (const [kind, js] of kinds) {
        console.log(`${js.length} opening entr${js.length === 1 ? "y" : "ies"} of shape ${kind}, for example:`);
        for (const j of js.slice(0, 3)) console.log(`  ${j.merchantId} ${j.symbol} on ${j.chain}: ${j.legs.map((l) => `${l.account} ${l.amount}`).join(", ")}`);
      }
      console.log(values.apply ? `Written: ${plan.length} opening entries.` : "Dry run: nothing written. Run again with --apply to write these.");
      return 0;
    }
    console.error(USAGE);
    return 2;
  }
  if (group === "owner") {
    const cfg = loadConfig();
    const rt = await openRuntime(cfg);
    const { values } = parseArgs({ args: rest, options: { email: { type: "string" } } });
    const link = (token: string) => `${cfg.admin.origin}/admin/#/setup/${token}`;
    const log = (action: string, by?: string) => rt.owner.audit({ at: new Date().toISOString(), action, ...(by ? { by } : {}), ip: "server" });
    if (!rt.encrypted) console.error("note: records are not encrypted at rest (set RECIEVR_DATA_KEY)");
    try {
      if (cmd === "list") {
        for (const o of await rt.owner.list()) console.log(`${o.email}\t${o.passkeys.length} passkey(s)\trecovery address: ${o.recoveryEmail ?? "none"}\t${o.recoveryCodes.length} recovery codes left`);
        return 0;
      }
      if (!values.email) {
        console.error(USAGE);
        return 2;
      }
      if (cmd === "add") {
        const r = await addOwner(rt.owner, values.email);
        await log("owner added", r.owner.email);
        console.log(`\nOwner added: ${r.owner.email}\n`);
        console.log(`1. Open this link within 30 minutes on the device you'll sign in with, and add a passkey:\n   ${link(r.enrollToken)}\n`);
        console.log(`2. Backup authenticator key (add it to an authenticator app; used only for recovery):\n   ${r.totpSecret}\n   ${r.otpauth}\n`);
        console.log(`3. Recovery codes (each works once; keep them offline):\n   ${r.recoveryCodes.join("\n   ")}\n`);
        console.error("Shown once. If the link expires: recievr owner link --email " + r.owner.email);
        if ((await rt.owner.list()).length === 1) console.error("This is the first owner: restart the server so the owner dashboard starts, then open the link.");
        return 0;
      }
      if (cmd === "link") {
        const r = await newEnrollLink(rt.owner, values.email);
        await log("passkey setup link made", values.email);
        console.log(`Open within 30 minutes to add a passkey:\n${link(r.enrollToken)}`);
        return 0;
      }
      if (cmd === "reset-backup") {
        const r = await resetBackup(rt.owner, values.email);
        await log("backup authenticator and recovery codes replaced", values.email);
        console.log(`New backup authenticator key:\n   ${r.totpSecret}\n   ${r.otpauth}\n\nNew recovery codes:\n   ${r.recoveryCodes.join("\n   ")}`);
        console.error("Shown once. The old key and codes no longer work.");
        return 0;
      }
      if (cmd === "remove") {
        const o = await rt.owner.byEmail(values.email);
        if (!o) throw new Error("no owner with that email");
        await rt.owner.remove(o.id);
        await log("owner removed", o.email);
        console.log(`Removed ${o.email}. Their sessions end on their next request.`);
        return 0;
      }
    } catch (err) {
      console.error((err as Error).message);
      return 1;
    }
    console.error(USAGE);
    return 2;
  }
  if (group === "doctor") {
    const found = await doctor();
    for (const f of found) console.log(`${f.level === "ok" ? "  ok   " : f.level === "fix" ? "  FIX  " : "  check"} ${f.what}`);
    const fixes = found.filter((f) => f.level === "fix").length;
    console.log(fixes ? `\n${fixes} thing${fixes === 1 ? "" : "s"} to fix before this server takes real money.` : "\nNothing blocks a launch. Read the check lines too.");
    return fixes ? 1 : 0;
  }
  if (group === "revenue" && (cmd === "report" || cmd === "plan")) {
    // Read only: the server records each payment's fee and moves them to the treasury every 10 minutes.
    const cfg = loadConfig();
    const rt = await openRuntime(cfg);
    const rev = new SqlRevenueStore(rt.db, rt.sealer);
    await withMigrationLock(cfg.databaseUrl, () => rev.migrate());
    const svc = new RevenueService(rt.store, rev, new RefusingSigner(), { treasuries: cfg.treasuries, hotWallets: cfg.hotWallets, minimumDollars: cfg.revenueMinimumDollars, maxSignerAttempts: 1, now: () => new Date(), id: () => "dry-run", lookup: async () => [] });
    const fmt = RevenueService.amount;
    if (cmd === "report") {
      const { values } = parseArgs({ args: rest, options: { days: { type: "string", default: "30" } } });
      const days = Math.max(1, Math.min(3660, Number(values.days) || 30));
      const r = await svc.report(new Date(Date.now() - days * 86_400_000));
      console.log(`Fees from ${r.payments} payments in the last ${days} days`);
      if (!r.totals.length) console.log("  none yet");
      for (const t of r.totals) console.log(`  ${t.symbol} on ${t.chain}: ${fmt(t.inTreasury, t.decimals)} in the treasury, ${fmt(t.heldInWallets, t.decimals)} waiting in Recievr's wallets, ${fmt(t.moving, t.decimals)} on the way`);
      for (const sw of await rev.sweeps(10)) console.log(`  move ${sw.id}: ${fmt(sw.amount, sw.decimals)} ${sw.symbol} on ${sw.chain} from ${sw.from} to ${sw.to}, ${sw.status}${sw.hashes[0] ? ` (${sw.hashes[0]})` : ""}`);
      return 0;
    }
    const p = await svc.plan();
    console.log("Dry run: what the next run would move to the treasury. Nothing is moved by this command.");
    for (const m of p.moves) console.log(`  move ${fmt(m.amount, m.decimals)} ${m.symbol} on ${m.chain} from ${m.from}${m.vault !== undefined ? ` (company wallet ${m.vault})` : ""} to ${m.to}: fees of ${m.payments} payments, for example ${m.sample.join(", ")}`);
    for (const m of p.waiting) console.log(`  wait  ${fmt(m.amount, m.decimals)} ${m.symbol} on ${m.chain} in ${m.from}: under the ${cfg.revenueMinimumDollars} dollar minimum (${m.payments} payments, for example ${m.sample.join(", ")})`);
    for (const c of p.noTreasury) console.log(`  keep  fees on ${c} stay in Recievr's wallets: set RECIEVR_TREASURY_${c.toUpperCase()}`);
    if (!p.moves.length && !p.waiting.length && !p.noTreasury.length) console.log("  nothing waiting");
    return 0;
  }
  if ((group !== "projects" && !(group === "limits" && cmd === "drop-starter")) || !cmd) {
    console.error(USAGE);
    return 2;
  }

  const cfg = loadConfig();
  const rt = await openRuntime(cfg);
  const OPTIONAL_PORTS = new Set<PropertyKey>(["payTo", "checkXpub", "vaults", "tunnel", "txLookup"]);
  const deny = () => {
    throw new Error("not available in the owner tool");
  };
  const ports = new Proxy(
    {
      clock: { now: () => new Date() },
      random: { id: (p: string) => `${p}_${Date.now().toString(36)}${randomBytes(10).toString("hex")}`.slice(0, 40), float: () => Math.random() },
      payTo: rt.payTo,
      checkXpub: rt.checkXpub,
      ...(rt.vaults ? { vaults: rt.vaults } : {}),
    } as Partial<EnginePorts>,
    // An optional port the tool doesn't have is absent, as the engine expects; any other refuses when used.
    { get: (t, k) => (k in t ? t[k as keyof typeof t] : OPTIONAL_PORTS.has(k) ? undefined : deny) },
  ) as EnginePorts;
  const engine = new RecievrEngine(ports, engineSettings(cfg), rt.store);
  if (!rt.encrypted) console.error("note: records are not encrypted at rest (set RECIEVR_DATA_KEY)");

  if (group === "limits") {
    // New live businesses have no limits of their own. This takes off the starter limits sign-up used to set,
    // from the business and from each of its projects, so only the server-wide launch limits apply.
    const { values } = parseArgs({ args: rest, options: { apply: { type: "boolean", default: false } } });
    const accounts = new AccountStore(rt.db, rt.sealer, cfg.pepper);
    await withMigrationLock(cfg.databaseUrl, () => accounts.migrate());
    const found = await accounts.automaticStarters(false);
    console.log(`${values.apply ? "Taking off" : "Dry run, nothing written. Would take off"} the starter limits of ${found.length} live business${found.length === 1 ? "" : "es"}.`);
    for (const o of found.slice(0, 20)) console.log(`  ${o.id}  ${o.name}  ${o.projects.length} project${o.projects.length === 1 ? "" : "s"}  review ${o.review?.status ?? "none"}`);
    if (found.length > 20) console.log(`  … and ${found.length - 20} more`);
    if (!values.apply) {
      if (found.length) console.log("\nRun again with --apply to take them off.");
      return 0;
    }
    const done = await accounts.automaticStarters(true);
    let projects = 0;
    for (const o of done) {
      if (!o.projects.length) continue;
      await engine.setBusinessLimits(o.projects, null);
      projects += o.projects.length;
    }
    console.log(`Done: ${done.length} business${done.length === 1 ? "" : "es"} and ${projects} project${projects === 1 ? "" : "s"} have no starter limits now.`);
    return 0;
  }

  if (cmd === "add") {
    const { values } = parseArgs({
      args: rest,
      options: {
        name: { type: "string" },
        domain: { type: "string" },
        webhook: { type: "string" },
        origin: { type: "string", multiple: true },
        settle: { type: "string" },
        "settle-xpub": { type: "string" },
        "single-address": { type: "boolean" },
      },
    });
    const [chain, symbol, address] = (values.settle ?? "").split(":");
    if (!values.name || !values.domain || !values.webhook || !values.origin?.length || !chain || !symbol || !address) {
      console.error(USAGE);
      return 2;
    }
    const r = await engine.registerMerchant({
      name: values.name,
      domain: values.domain,
      webhookUrl: values.webhook,
      allowedOrigins: values.origin,
      settlement: { chain: chain as ChainId, symbol, address },
      ...(values["settle-xpub"] ? { settlementXpub: values["settle-xpub"] } : {}),
      ...(values["single-address"] ? { singleAddress: true } : {}),
    });
    console.log(`project   ${r.merchant.id}  ${r.merchant.name} (${r.merchant.domain})`);
    console.log(`settles   ${symbol} on ${chain} to ${r.merchant.settlementXpub ? "a fresh address of yours for every payment" : r.merchant.settlement.address}`);
    console.log(`api key   ${r.apiKey}`);
    console.log(`webhook   ${r.webhookSecret}`);
    console.error("\nThe key and webhook secret are shown once. Put them in that project's server secrets, never in its website code.");
    return 0;
  }
  if (cmd === "list") {
    const all = await engine.merchants();
    if (all.length === 0) console.log("no projects yet: recievr projects add ...");
    for (const m of all) console.log(`${m.id}  ${m.name.padEnd(24)} ${m.domain.padEnd(28)} ${m.settlement.chain}  ${m.settlementXpub ? "fresh address per payment" : m.settlement.address}  key ${m.apiKey.keyId}`);
    return 0;
  }
  if (cmd === "rotate-key" && rest[0]) {
    const key = await engine.rotateApiKey(rest[0]);
    console.log(`api key   ${key}`);
    console.error("The old key stopped working just now. Update that project's server secret.");
    return 0;
  }
  console.error(USAGE);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);

/**
 * The preflight: every setting a live server needs, checked against the real database and chains, in plain
 * words. Run before the first launch and after every change to the servers' settings:
 *
 *   pnpm recievr doctor
 *
 * It reads and asks; it changes nothing. "fix" lines stop a launch; "check" lines are worth a look.
 */
import { newestBackup } from "./backup-schedule.js";
import { statSync } from "node:fs";
import { CHAINS, type ChainId } from "@recievr/core";
import { DEFAULT_ENDPOINTS, JsonRpc, defaultRpcs, treasuryProblems } from "@recievr/chain";
import { BlocklistScreening, HttpSigner, signerFetch } from "./adapters.js";
import { loadConfig, witnessProblems, type Config } from "./config.js";
import { openRuntime } from "./runtime.js";

export type Finding = { level: "ok" | "fix" | "check"; what: string };

export async function doctor(env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<Finding[]> {
  const out: Finding[] = [];
  const ok = (what: string) => out.push({ level: "ok", what });
  const fix = (what: string) => out.push({ level: "fix", what });
  const check = (what: string) => out.push({ level: "check", what });

  if (env.NODE_ENV !== "production") fix("NODE_ENV is not production: the production checks below are not enforced by the server");
  if (env.RECIEVR_SANDBOX === "1") check("this is the sandbox server (test money only)");
  let cfg: Config;
  try {
    cfg = loadConfig(env);
    ok("settings load with every production rule");
  } catch (err) {
    for (const line of (err as Error).message.split("\n").map((l) => l.replace(/^\s*-\s*/, "").trim()).filter((l) => l && !/^refusing to start/.test(l))) fix(line);
    return out;
  }

  /* records */
  if (!cfg.databaseUrl && !cfg.dataDir) fix("no database: records would live in memory and vanish on restart (set DATABASE_URL)");
  else try {
    const rt = await openRuntime({ ...cfg, migrate: false });
    await rt.db.query("select 1");
    ok(`database answers (${rt.where})`);
    if (!rt.encrypted) fix("records are not encrypted at rest: set RECIEVR_DATA_KEY");
    else ok("records are encrypted at rest");
    const owners = await rt.owner.list();
    const ready = owners.filter((o) => o.passkeys.length > 0);
    if (ready.length < 2) fix(`${ready.length} owner${ready.length === 1 ? "" : "s"} with a passkey: two are needed, since lifting the stop switch takes both`);
    else ok("two owners have passkeys");
    for (const o of ready) if (o.passkeys.length < 2) check(`${o.email} has one passkey: add a second security key, kept apart from the first`);
  } catch (err) {
    fix(`the database can't be opened: ${(err as Error).message.split("\n")[0]}`);
  }

  /* money going out */
  if (cfg.livemode) {
    if (cfg.signerUrl && cfg.signerKey) {
      const signer = new HttpSigner(cfg.signerUrl, cfg.signerKey, cfg.signerTls ? signerFetch(cfg.signerTls) : fetch);
      await signer.approvals().then(
        () => ok("the signer answers"),
        (err: Error) => fix(`the signer doesn't answer: ${err.message.slice(0, 120)}`),
      );
    }
    if (!cfg.limits.maxCheckoutCents || !cfg.limits.dailyCheckoutCents) check("launch limits are off: keep them on for the first months");
    else ok(`launch limits on: $${cfg.limits.maxCheckoutCents / 100} a checkout, $${cfg.limits.dailyCheckoutCents / 100} a project a day`);
  }

  /* chains */
  const rpcs = defaultRpcs({ ...DEFAULT_ENDPOINTS, ...cfg.rpcs });
  const evm = (cs: string[]) => cs.filter((c) => CHAINS[c as ChainId]?.family === "evm" && rpcs[c as ChainId]) as ChainId[];
  const chains = [...new Set([...evm(Object.keys(cfg.xpubs)), ...evm(Object.keys(cfg.hotWallets)), ...evm(Object.keys(cfg.routers)), ...evm(Object.keys(cfg.tunnels))])];
  if (!cfg.sandbox) {
    const w = witnessProblems(chains, Object.fromEntries(chains.map((c) => [c, rpcs[c]!.endpoints])), cfg.witnessRpcs);
    if (w.length) for (const p of w) fix(`second node provider: ${p}`);
    else ok(`a second node provider is set for ${chains.length} network${chains.length === 1 ? "" : "s"}`);
    for (const c of chains) {
      const urls = cfg.witnessRpcs[c];
      if (!urls?.length) continue;
      const [a, b] = await Promise.all([rpcs[c]!.call<string>("eth_chainId", []).catch(() => null), new JsonRpc(urls).call<string>("eth_chainId", []).catch(() => null)]);
      if (!a || !b) fix(`${c}: ${!a ? "the main node" : "the second provider"} doesn't answer`);
      else if (Number(a) !== CHAINS[c].evmChainId || Number(b) !== CHAINS[c].evmChainId) fix(`${c}: a node is on the wrong network (${Number(a)} and ${Number(b)}, expected ${CHAINS[c].evmChainId})`);
    }
    for (const c of Object.keys(cfg.hotWallets) as ChainId[]) if (!cfg.reconcileRpcs[c]?.length && cfg.privateWatch) check(`${c}: no node of your own for reconciliation (RECIEVR_RECONCILE_RPC_${c.toUpperCase()}); the chain check is skipped`);
  }

  /* fees */
  for (const c of new Set([...Object.keys(cfg.routers), ...Object.keys(cfg.tunnels)]) as Set<ChainId>) {
    const t = cfg.treasuries[c];
    const rpc = rpcs[c];
    if (!t || !rpc) continue;
    const contracts = [...(cfg.routers[c] ? [{ name: "router", address: cfg.routers[c] as string }] : []), ...(cfg.tunnels[c] ? [{ name: "forwarder factory", address: cfg.tunnels[c] as string }] : [])];
    const p = await treasuryProblems(rpc, c, t, contracts).catch((err: Error) => [`${c}: couldn't check the treasury (${err.message})`]);
    if (p.length) p.forEach(fix);
    else ok(`${c}: every contract pays the treasury, and it is a multisig`);
  }
  for (const c of Object.keys(cfg.hotWallets) as ChainId[]) if (!cfg.treasuries[c] && !cfg.sandbox) check(`${c}: no treasury (RECIEVR_TREASURY_${c.toUpperCase()}): fees stay in the hot wallet`);

  /* sanctions */
  if (!cfg.sandbox && cfg.blocklistFile) {
    try {
      const list = new BlocklistScreening(cfg.blocklistFile);
      const age = (now - statSync(cfg.blocklistFile).mtimeMs) / 3_600_000;
      if (list.size === 0) fix("the sanctions list is empty");
      else if (age > 36) fix(`the sanctions list is ${Math.round(age)} hours old: refresh it at least daily`);
      else ok(`sanctions list: ${list.size} addresses, ${Math.round(age)} hours old`);
    } catch (err) {
      fix(`the sanctions list can't be read: ${(err as Error).message}`);
    }
  }

  /* response */
  if (!cfg.admin.smtpUrl || !cfg.admin.alertFrom) fix("owner alerts only reach the server log: set RECIEVR_SMTP_URL and RECIEVR_ALERT_FROM");
  else ok("owner alerts go out by email");
  if (!env.RECIEVR_BACKUP_KEY) fix("no backup key: set RECIEVR_BACKUP_KEY (pnpm recievr backup-key new) and keep a copy off the server");
  else ok("a backup key is set");
  if (!cfg.backups) check("backups aren't scheduled on this server (RECIEVR_BACKUP_DIR); make sure another job runs them daily");
  else {
    const last = await newestBackup(cfg.backups.dir, new Date(now));
    if (!last) check(`no backup in ${cfg.backups.dir} yet: the server takes the first one within an hour of starting`);
    else if (last.hours > 26) fix(`the newest backup is ${Math.round(last.hours)} hours old: the daily backup isn't running`);
    else ok(`newest backup is ${Math.round(last.hours)} hours old`);
    if (!cfg.backups.offsite) fix("backups stay on this server only: set RECIEVR_BACKUP_S3_URL so a copy leaves the machine");
    else ok("each backup is copied off the server");
  }
  if (!cfg.ledgerAnchor) check("no ledger anchor yet (RECIEVR_LEDGER_ANCHOR): set it from the first daily checkpoint email");
  if (!cfg.decoyKeyIds.length) check("no decoy API keys: plant one or two (pnpm recievr decoy-key new)");
  if (cfg.production && !cfg.admin.allowIps.length) check("the owner dashboard answers any network: consider RECIEVR_ADMIN_ALLOW_IPS");
  if (cfg.production && !cfg.trustProxy) check("RECIEVR_TRUST_PROXY is off: behind a load balancer, every visitor looks like one address to the limits");
  return out;
}

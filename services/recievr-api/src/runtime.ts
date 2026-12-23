/**
 * What the server and the owner CLI share: the database, encryption at rest,
 * and fresh per-payment settlement addresses.
 */
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import type { ChainId, VaultPort } from "@recievr/core";
import { settlementXpubFor, XpubAddresses } from "@recievr/chain";
import { AesGcmSealer, PLAIN, SqlFailureStore, SqlControlStore, SqlPayoutStore, SqlStore, type Merchant, type Sealer, type SqlClient } from "@recievr/engine";
import { sqlCounter } from "./adapters.js";
import { OwnerStore } from "./owner.js";
import type { Config } from "./config.js";

export function pgClient(url: string): SqlClient & { end(): Promise<void> } {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  // An idle connection the database drops (a restart, a failover, a killed session) is replaced on the next query.
  // Without this handler Node treats it as an uncaught error and the whole server stops.
  pool.on("error", (e) => console.error("[recievr] a database connection was dropped; it will be replaced:", e.message));
  const wrap = (q: { query: pg.Pool["query"] }): SqlClient => ({
    query: (text, params) => q.query(text, params as unknown[]) as never,
    transaction: async (fn) => {
      const c = await pool.connect();
      try {
        await c.query("begin");
        const r = await fn(wrap(c as never));
        await c.query("commit");
        return r;
      } catch (e) {
        await c.query("rollback");
        throw e;
      } finally {
        c.release();
      }
    },
  });
  return { ...wrap(pool), end: () => pool.end() };
}

export function pgliteClient(db: PGlite): SqlClient & { end(): Promise<void> } {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return { ...wrap(db), end: () => db.close() };
}

/** Which kind of server a database belongs to. Recorded on first start; never changes after. */
const ENVIRONMENTS = { live: 1, sandbox: 2, development: 3 } as const;
export type Environment = keyof typeof ENVIRONMENTS;

export function environmentOf(cfg: Pick<Config, "livemode" | "sandbox">): Environment {
  return cfg.livemode ? "live" : cfg.sandbox ? "sandbox" : "development";
}

/**
 * Refuses to start on a database another kind of server has used, so a sandbox can never be pointed at
 * live records, nor a live server at the sandbox's.
 */
export async function claimEnvironment(store: { getCursor(name: string): Promise<number | null>; setCursor(name: string, n: number): Promise<void> }, kind: Environment): Promise<void> {
  const have = await store.getCursor("environment");
  if (have === null) return store.setCursor("environment", ENVIRONMENTS[kind]);
  if (have !== ENVIRONMENTS[kind]) {
    const owner = (Object.keys(ENVIRONMENTS) as Environment[]).find((k) => ENVIRONMENTS[k] === have) ?? "unknown";
    throw new Error(`refusing to start: this database belongs to the ${owner} server, and this is the ${kind} server`);
  }
}

/**
 * The ledger must be guarded by the database before any money moves: refuse
 * to start without the append-only triggers. In production, also say so
 * loudly if this login could change ledger rows (the roles aren't separated).
 */
export async function ledgerReady(db: SqlClient, production: boolean): Promise<void> {
  const t = await db.query<{ n: string | number }>(
    `select count(*) as n from pg_trigger where tgname in ('recievr_ledger_frozen', 'recievr_ledger_no_truncate', 'recievr_journals_frozen', 'recievr_journals_no_truncate') and tgenabled <> 'D'`,
  );
  if (Number(t.rows[0]?.n ?? 0) !== 4) throw new Error("refusing to start: the ledger's append-only guards are missing or switched off. Run: recievr migrate (as the database owner login)");
  if (!production) return;
  const p = await db.query<{ can: boolean }>(`select has_table_privilege(current_user, 'recievr_ledger', 'UPDATE') or has_table_privilege(current_user, 'recievr_ledger', 'DELETE') or has_table_privilege(current_user, 'recievr_ledger', 'TRUNCATE') as can`);
  if (p.rows[0]?.can) console.warn("[recievr] WARNING: this database login could change ledger rows. Run the server with its own login (docs/sql/recievr-roles.sql) so only inserting is possible.");
}

/**
 * Runs schema changes one process at a time. Two servers starting together (scaling out, a rolling restart, a
 * command run during start) would otherwise race on the same "create" statements and one would fail to start.
 * The lock is held on its own connection and is released when `fn` ends, or by Postgres if this process dies.
 */
export async function withMigrationLock<T>(url: string | null, fn: () => Promise<T>): Promise<T> {
  if (!url) return fn();
  const c = new pg.Client({ connectionString: url, application_name: "recievr migrate lock" });
  await c.connect();
  try {
    await c.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
    return await fn();
  } finally {
    await c.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    await c.end().catch(() => {});
  }
}
/** Fixed key for the schema lock; distinct from the timed-jobs lock in leader.ts. */
const MIGRATION_LOCK = 0x5265_6369_6d67; // "Recimg"

export async function openRuntime(cfg: Config) {
  const db = cfg.databaseUrl ? pgClient(cfg.databaseUrl) : pgliteClient(new PGlite(cfg.dataDir ?? undefined));
  const where = cfg.databaseUrl ? "Postgres" : cfg.dataDir ? `local database in ${cfg.dataDir}` : "memory (lost on restart)";
  const sealer: Sealer = cfg.dataKeys.length ? new AesGcmSealer(cfg.dataKeys) : PLAIN;
  // With separate database logins (docs/sql/recievr-roles.sql) the server's own login can't change the
  // schema: `recievr migrate` runs as the owner login, and the server starts with RECIEVR_DB_MIGRATE=0.
  const migrating = cfg.migrate !== false;
  const up = (m: { migrate(): Promise<void> }) => (migrating ? m.migrate() : Promise.resolve());
  const store = new SqlStore(db, sealer);
  const payoutStore = new SqlPayoutStore(db, sealer);
  const controls = new SqlControlStore(db, sealer);
  const counter = sqlCounter(db);
  const owner = new OwnerStore(db, sealer);
  // Sign-in failure counts every server shares.
  const failures = new SqlFailureStore(db, cfg.pepper);
  await withMigrationLock(migrating ? cfg.databaseUrl : null, async () => {
    await up(store);
    await up(payoutStore);
    await ledgerReady(db, cfg.production);
    await claimEnvironment(store, environmentOf(cfg));
    await up(controls);
    await up(counter);
    await up(owner);
    await up(failures);
  });

  // One deriver per merchant xpub, each with its own counter.
  const derivers = new Map<string, XpubAddresses>();
  const payTo = async (m: Merchant): Promise<string> => {
    const xpub = m.settlementXpub as string;
    const chain = m.settlement.chain;
    let d = derivers.get(`${chain}:${xpub}`);
    if (!d) derivers.set(`${chain}:${xpub}`, (d = new XpubAddresses({ [chain]: xpub }, (c) => counter.next(`settle:${c}`))));
    return (await d.allocate(chain)).address;
  };
  // Throws on private or malformed keys; null when the key isn't the payout address's wallet.
  const checkXpub = (chain: ChainId, xpub: string, address: string): string | null => settlementXpubFor(chain, xpub, address);

  // Each company's own wallet: child n of the signer's company-wallet branch, from public keys only.
  const vaultKeys = new XpubAddresses(cfg.vaultXpubs, async () => 0);
  const vaults: VaultPort | undefined = Object.keys(cfg.vaultXpubs).length
    ? { address: (chain, index) => (vaultKeys.supports(chain) ? vaultKeys.derive(chain, index) : null), next: () => counter.next("vault") }
    : undefined;

  return { migrating, db, sealer, store, payoutStore, controls, counter, owner, failures, payTo, checkXpub, vaults, where, encrypted: sealer !== PLAIN };
}


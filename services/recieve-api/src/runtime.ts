/**
 * What the server and the owner CLI share: the database, encryption at rest,
 * and fresh per-payment settlement addresses.
 */
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import type { ChainId, VaultPort } from "@recieve/core";
import { XpubAddresses } from "@recieve/chain";
import { AesGcmSealer, PLAIN, SqlFailureStore, SqlControlStore, SqlPayoutStore, SqlStore, type Merchant, type Sealer, type SqlClient } from "@recieve/engine";
import { sqlCounter } from "./adapters.js";
import { OwnerStore } from "./owner.js";
import type { Config } from "./config.js";

export function pgClient(url: string): SqlClient & { end(): Promise<void> } {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  // An idle connection the database drops (a restart, a failover, a killed session) is replaced on the next query.
  // Without this handler Node treats it as an uncaught error and the whole server stops.
  pool.on("error", (e) => console.error("[recieve] a database connection was dropped; it will be replaced:", e.message));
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

export function pgliteClient(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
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
    `select count(*) as n from pg_trigger where tgname in ('recieve_ledger_frozen', 'recieve_ledger_no_truncate', 'recieve_journals_frozen', 'recieve_journals_no_truncate') and tgenabled <> 'D'`,
  );
  if (Number(t.rows[0]?.n ?? 0) !== 4) throw new Error("refusing to start: the ledger's append-only guards are missing or switched off. Run: recieve migrate (as the database owner login)");
  if (!production) return;
  const p = await db.query<{ can: boolean }>(`select has_table_privilege(current_user, 'recieve_ledger', 'UPDATE') or has_table_privilege(current_user, 'recieve_ledger', 'DELETE') or has_table_privilege(current_user, 'recieve_ledger', 'TRUNCATE') as can`);
  if (p.rows[0]?.can) console.warn("[recieve] WARNING: this database login could change ledger rows. Run the server with its own login (docs/sql/recieve-roles.sql) so only inserting is possible.");
}

export async function openRuntime(cfg: Config) {
  const db = cfg.databaseUrl ? pgClient(cfg.databaseUrl) : pgliteClient(new PGlite(cfg.dataDir ?? undefined));
  const where = cfg.databaseUrl ? "Postgres" : cfg.dataDir ? `local database in ${cfg.dataDir}` : "memory (lost on restart)";
  const sealer: Sealer = cfg.dataKeys.length ? new AesGcmSealer(cfg.dataKeys) : PLAIN;
  // With separate database logins (docs/sql/recieve-roles.sql) the server's own login can't change the
  // schema: `recieve migrate` runs as the owner login, and the server starts with RECIEVE_DB_MIGRATE=0.
  const migrating = cfg.migrate !== false;
  const up = (m: { migrate(): Promise<void> }) => (migrating ? m.migrate() : Promise.resolve());
  const store = new SqlStore(db, sealer);
  await up(store);
  const payoutStore = new SqlPayoutStore(db, sealer);
  await up(payoutStore);
  await ledgerReady(db, cfg.production);
  await claimEnvironment(store, environmentOf(cfg));
  const controls = new SqlControlStore(db, sealer);
  await up(controls);
  const counter = sqlCounter(db);
  await up(counter);
  const owner = new OwnerStore(db, sealer);
  await up(owner);
  // Sign-in failure counts every server shares.
  const failures = new SqlFailureStore(db, cfg.pepper);
  await up(failures);

  // One deriver per merchant xpub, each with its own counter.
  const derivers = new Map<string, XpubAddresses>();
  const payTo = async (m: Merchant): Promise<string> => {
    const xpub = m.settlementXpub as string;
    const chain = m.settlement.chain;
    let d = derivers.get(`${chain}:${xpub}`);
    if (!d) derivers.set(`${chain}:${xpub}`, (d = new XpubAddresses({ [chain]: xpub }, (c) => counter.next(`settle:${c}`))));
    return (await d.allocate(chain)).address;
  };
  const checkXpub = (chain: ChainId, xpub: string): void => {
    const d = new XpubAddresses({ [chain]: xpub }, async () => 0); // throws on private or malformed keys
    d.derive(chain, 0);
  };

  // Each company's own wallet: child n of the signer's company-wallet branch, from public keys only.
  const vaultKeys = new XpubAddresses(cfg.vaultXpubs, async () => 0);
  const vaults: VaultPort | undefined = Object.keys(cfg.vaultXpubs).length
    ? { address: (chain, index) => (vaultKeys.supports(chain) ? vaultKeys.derive(chain, index) : null), next: () => counter.next("vault") }
    : undefined;

  return { migrating, db, sealer, store, payoutStore, controls, counter, owner, failures, payTo, checkXpub, vaults, where, encrypted: sealer !== PLAIN };
}


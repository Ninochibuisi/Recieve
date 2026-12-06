/**
 * What the server and the owner CLI share: the database, encryption at rest,
 * and fresh per-payment settlement addresses.
 */
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import type { ChainId, VaultPort } from "@recieve/core";
import { XpubAddresses } from "@recieve/chain";
import { AesGcmSealer, PLAIN, SqlFailureStore, SqlPayoutStore, SqlStore, type Merchant, type Sealer, type SqlClient } from "@recieve/engine";
import { sqlCounter } from "./adapters.js";
import { OwnerStore } from "./owner.js";
import type { Config } from "./config.js";

function pgClient(url: string): SqlClient {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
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
  return wrap(pool);
}

export function pgliteClient(db: PGlite): SqlClient {
  const wrap = (q: Pick<PGlite, "query">): SqlClient => ({
    query: (text, params) => q.query(text, params ?? []) as never,
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
  });
  return wrap(db);
}

export async function openRuntime(cfg: Config) {
  const db = cfg.databaseUrl ? pgClient(cfg.databaseUrl) : pgliteClient(new PGlite(cfg.dataDir ?? undefined));
  const where = cfg.databaseUrl ? "Postgres" : cfg.dataDir ? `local database in ${cfg.dataDir}` : "memory (lost on restart)";
  const sealer: Sealer = cfg.dataKeys.length ? new AesGcmSealer(cfg.dataKeys) : PLAIN;
  const store = new SqlStore(db, sealer);
  await store.migrate();
  const payoutStore = new SqlPayoutStore(db, sealer);
  await payoutStore.migrate();
  const counter = sqlCounter(db);
  await counter.migrate();
  const owner = new OwnerStore(db, sealer);
  await owner.migrate();
  // Sign-in failure counts every server shares.
  const failures = new SqlFailureStore(db, cfg.pepper);
  await failures.migrate();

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

  return { db, store, payoutStore, counter, owner, failures, payTo, checkXpub, vaults, where, encrypted: sealer !== PLAIN };
}


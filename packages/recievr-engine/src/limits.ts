/**
 * Failure counts shared by every API server, in Postgres. Sign-in and sign-up
 * limits must hold across servers, or each extra server multiplies them.
 *
 * Keys name client addresses and accounts, so they are stored only as keyed
 * hashes under the server pepper. One statement adds a failure atomically, so
 * two servers counting at once never lose a count.
 */
import { createHmac } from "node:crypto";
import type { FailureRule, FailureState, FailureStore } from "@recievr/core";
import type { SqlClient } from "./store.js";

export const LIMITS_SCHEMA = `
create unlogged table if not exists recievr_failures (
  key_hash text primary key,
  count integer not null check (count > 0),
  last_ms bigint not null
);
create index if not exists recievr_failures_last on recievr_failures (last_ms);
`;

export class SqlFailureStore implements FailureStore {
  constructor(
    private readonly db: SqlClient,
    private readonly pepper: string,
  ) {
    if (pepper.length < 32) throw new Error("the pepper must be at least 32 characters");
  }

  async migrate(): Promise<void> {
    for (const stmt of LIMITS_SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) await this.db.query(stmt);
  }

  private hash(key: string): string {
    return createHmac("sha256", this.pepper).update(`failure:${key}`).digest("base64url");
  }

  async get(key: string): Promise<FailureState | undefined> {
    const r = await this.db.query<{ count: number; last_ms: string }>("select count, last_ms::text as last_ms from recievr_failures where key_hash = $1", [this.hash(key)]);
    const row = r.rows[0];
    return row ? { count: Number(row.count), last: Number(row.last_ms) } : undefined;
  }

  async fail(key: string, rule: FailureRule, nowMs: number): Promise<FailureState> {
    const r = await this.db.query<{ count: number; last_ms: string }>(
      `insert into recievr_failures (key_hash, count, last_ms) values ($1, 1, $2::bigint)
       on conflict (key_hash) do update set
         count = case when $2::bigint - recievr_failures.last_ms >= $3::bigint then 1 else least(recievr_failures.count + 1, 1000000) end,
         last_ms = greatest(recievr_failures.last_ms, $2::bigint)
       returning count, last_ms::text as last_ms`,
      [this.hash(key), Math.floor(nowMs), Math.floor(rule.windowMs)],
    );
    const row = r.rows[0]!;
    return { count: Number(row.count), last: Number(row.last_ms) };
  }

  async clear(key: string): Promise<void> {
    await this.db.query("delete from recievr_failures where key_hash = $1", [this.hash(key)]);
  }

  /** Drops counts quiet for longer than any rule remembers. Run now and then. */
  async prune(nowMs: number, olderThanMs: number): Promise<number> {
    const r = await this.db.query("delete from recievr_failures where last_ms < $1::bigint", [Math.floor(nowMs - olderThanMs)]);
    return r.affectedRows ?? r.rowCount ?? 0;
  }
}

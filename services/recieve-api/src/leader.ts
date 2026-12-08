/**
 * Which server runs the timed jobs: watching the chain, advancing payments,
 * sending payouts, reconciliation, sweeps and the daily ledger checkpoint.
 *
 * Any number of servers can answer requests, but those jobs must run in one
 * place at a time, or two watchers would read the same blocks and two payout
 * loops would race. Each server tries to take one Postgres advisory lock on a
 * connection of its own. Postgres releases it the moment that connection
 * ends, so if the server holding it dies or loses the database, a standby
 * takes it within one check (5 seconds) and carries on from the saved cursors.
 *
 * Before every run the holder asks Postgres whether it still holds the lock,
 * so a server cut off from the database stops running jobs instead of
 * carrying on alongside the new holder.
 */
import pg from "pg";

/** "recieve jobs v1" as a 63-bit number, the same in every server. Advisory locks are per database. */
export const JOBS_LOCK = 0x7265636965766531n;

export interface Leadership {
  /** True only while this server holds the lock, as of the last check. */
  readonly leading: boolean;
  /** Takes the lock if it's free, or confirms it's still held. */
  check(): Promise<boolean>;
  close(): Promise<void>;
}

/** A server with its own database (in-process): nobody else can run the jobs. */
export function soleLeader(): Leadership {
  return { leading: true, check: async () => true, close: async () => {} };
}

type Client = { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void>; on(event: "error" | "end", f: () => void): unknown };

export class PgLeader implements Leadership {
  private client: Client | null = null;
  private held = false;
  private checking: Promise<boolean> | null = null;

  constructor(
    private readonly connect: () => Promise<Client>,
    private readonly onChange: (leading: boolean) => void = () => {},
    private readonly key: bigint = JOBS_LOCK,
  ) {}

  static fromUrl(url: string, onChange?: (leading: boolean) => void): PgLeader {
    return new PgLeader(async () => {
      const c = new pg.Client({ connectionString: url, application_name: "recieve jobs lock" });
      await c.connect();
      return c as unknown as Client;
    }, onChange);
  }

  get leading(): boolean {
    return this.held;
  }

  check(): Promise<boolean> {
    // One check at a time; callers in the same tick share it.
    this.checking ??= this.run().finally(() => (this.checking = null));
    return this.checking;
  }

  private async run(): Promise<boolean> {
    try {
      if (!this.client) {
        const c = await this.connect();
        const lost = () => {
          if (this.client === c) this.client = null;
          this.set(false);
        };
        c.on("error", lost);
        c.on("end", lost);
        this.client = c;
      }
      const key = String(this.key);
      if (this.held) {
        // Still ours? Asked of Postgres itself, not remembered.
        const r = await this.client.query("select 1 from pg_locks where locktype = 'advisory' and objsubid = 1 and granted and pid = pg_backend_pid() and ((classid::bigint << 32) | objid::bigint) = $1::bigint", [key]);
        this.set(r.rows.length > 0);
      } else {
        const r = await this.client.query("select pg_try_advisory_lock($1::bigint) as ok", [key]);
        this.set(r.rows[0]?.ok === true);
      }
    } catch {
      // No database, no lock: drop the connection so Postgres frees the lock if it still thinks we hold it.
      const c = this.client;
      this.client = null;
      this.set(false);
      await c?.end().catch(() => {});
    }
    return this.held;
  }

  private set(leading: boolean): void {
    if (leading !== this.held) {
      this.held = leading;
      this.onChange(leading);
    }
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    this.set(false);
    await c?.end().catch(() => {});
  }
}

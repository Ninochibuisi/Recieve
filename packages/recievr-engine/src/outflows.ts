/**
 * The outflow pause: one switch that stops every movement of money out.
 *
 * - Anything can pull it: reconciliation finding a difference, a decoy key
 *   being used, a broken ledger chain, or one owner.
 * - Only two different owners can push it back, each confirming with a
 *   passkey, within an hour of each other. One stolen session isn't enough.
 * - While it is on, every request to the signer is answered "not yet", the
 *   answer the engine and payouts already treat as "wait and ask again". So
 *   nothing fails and nothing is lost: payments and payouts hold where they
 *   are and carry on once it is lifted. Money coming in is still recorded.
 */
import { SignerPending, type SignerPort } from "@recievr/core";
import { PLAIN, type Sealer, type SqlClient } from "./store.js";

export type PauseState = {
  paused: boolean;
  reason: string;
  since: string;
  by: string;
  /** Owners who have asked to lift it, while paused. */
  votes: { owner: string; at: string }[];
  /** Bumped on every change, so two writers can't overwrite each other. */
  version: number;
};

const OPEN: PauseState = { paused: false, reason: "", since: "", by: "", votes: [], version: 0 };

export interface ControlStore {
  read(): Promise<PauseState>;
  /** Writes `next` only if the stored version is still `next.version - 1`. */
  write(next: PauseState): Promise<boolean>;
}

export class MemoryControlStore implements ControlStore {
  private s = OPEN;
  async read() {
    return structuredClone(this.s);
  }
  async write(next: PauseState) {
    if (this.s.version !== next.version - 1) return false;
    this.s = structuredClone(next);
    return true;
  }
}

export class SqlControlStore implements ControlStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer = PLAIN,
  ) {}
  async migrate() {
    await this.db.query(`create table if not exists recievr_controls (name text primary key, version integer not null, sealed text not null)`);
  }
  async read(): Promise<PauseState> {
    const r = await this.db.query<{ version: number; sealed: string }>(`select version, sealed from recievr_controls where name = 'outflows'`);
    const row = r.rows[0];
    if (!row) return OPEN;
    const s = JSON.parse(this.sealer.open(row.sealed, `control:outflows:${row.version}`)) as PauseState;
    if (s.version !== Number(row.version)) throw new Error("the outflow switch doesn't match its record");
    return s;
  }
  async write(next: PauseState) {
    const sealed = this.sealer.seal(JSON.stringify(next), `control:outflows:${next.version}`);
    const r =
      next.version === 1
        ? await this.db.query(`insert into recievr_controls (name, version, sealed) values ('outflows', 1, $1) on conflict (name) do nothing`, [sealed])
        : await this.db.query(`update recievr_controls set version = $1, sealed = $2 where name = 'outflows' and version = $3`, [next.version, sealed, next.version - 1]);
    return (r.affectedRows ?? r.rowCount ?? 0) === 1;
  }
}

export type OutflowAlert = (subject: string, text: string) => void;

export class Outflows {
  static readonly RESUME_WINDOW_MS = 60 * 60_000;
  /** The newest switch this process has seen. An older one read back means someone put an old record back. */
  private seen = 0;

  constructor(
    private readonly store: ControlStore,
    private readonly opts: { now: () => Date; alert?: OutflowAlert },
  ) {}

  async state(): Promise<PauseState> {
    const s = await this.store.read();
    if (s.version < this.seen) return { ...s, paused: true, reason: "the outflow switch was set back to an older record", votes: [] };
    this.seen = s.version;
    return s;
  }

  async paused(): Promise<boolean> {
    // If the switch can't be read, money stays put.
    return (await this.state().catch(() => ({ paused: true }))).paused;
  }

  /** Stops money going out. Already paused: keeps the first reason, and clears any votes to lift it. */
  async pause(reason: string, by: string): Promise<PauseState> {
    for (;;) {
      const cur = await this.store.read();
      const next: PauseState = cur.paused ? { ...cur, votes: [], version: cur.version + 1 } : { paused: true, reason: reason.slice(0, 500), since: this.opts.now().toISOString(), by, votes: [], version: cur.version + 1 };
      if (cur.paused && cur.votes.length === 0) return cur;
      if (await this.store.write(next)) {
        if (!cur.paused) this.opts.alert?.("Recievr paused all money going out", `Money going out (payouts, conversions and forwarding to merchants) is paused.\n\nWhy: ${next.reason}\nBy: ${by}\nAt: ${next.since}\n\nPayments coming in are still recorded. Payouts and forwards wait and carry on once two owners lift the pause from the owner dashboard, each with their passkey.`);
        return next;
      }
    }
  }

  /**
   * One owner's request to lift the pause. Lifts it when a second, different
   * owner asks within the hour. Returns whether money is moving again.
   */
  async voteResume(owner: string): Promise<{ resumed: boolean; waitingFor: number }> {
    for (;;) {
      const cur = await this.store.read();
      if (!cur.paused) return { resumed: true, waitingFor: 0 };
      const now = this.opts.now();
      const recent = cur.votes.filter((v) => now.getTime() - Date.parse(v.at) < Outflows.RESUME_WINDOW_MS && v.owner !== owner);
      const votes = [...recent, { owner, at: now.toISOString() }];
      const resumed = votes.length >= 2;
      const next: PauseState = resumed ? { ...OPEN, version: cur.version + 1 } : { ...cur, votes, version: cur.version + 1 };
      if (await this.store.write(next)) {
        if (resumed) this.opts.alert?.("Recievr resumed money going out", `Two owners lifted the pause on money going out (${votes.map((v) => v.owner).join(" and ")}) at ${now.toISOString()}. It was paused because: ${cur.reason}`);
        return { resumed, waitingFor: resumed ? 0 : 1 };
      }
    }
  }
}

/** The signer, behind the switch: while paused, every request is "not yet". */
export function guardSigner(signer: SignerPort, outflows: Outflows): SignerPort {
  const hold = async () => {
    if (await outflows.paused()) throw new SignerPending("money going out is paused until two owners lift it", "paused");
  };
  const guarded: SignerPort = {
    convert: async (r) => (await hold(), signer.convert(r)),
    forward: async (p) => (await hold(), signer.forward(p)),
  };
  if (signer.collect) guarded.collect = async (r) => (await hold(), signer.collect!(r));
  if (signer.flush) guarded.flush = async (r) => (await hold(), signer.flush!(r));
  if (signer.payDirect) guarded.payDirect = async (r) => (await hold(), signer.payDirect!(r));
  if (signer.sweep) guarded.sweep = async (r) => (await hold(), signer.sweep!(r));
  // Anything else the signer offers (approvals, decisions) passes through untouched.
  return new Proxy(signer, { get: (t, k, rcv) => (k in guarded ? guarded[k as keyof SignerPort] : Reflect.get(t, k, rcv)) });
}

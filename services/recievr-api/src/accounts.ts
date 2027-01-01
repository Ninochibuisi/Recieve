/**
 * Merchant accounts: the people who sign in to the merchant dashboard, the
 * organisations they belong to, and what each of them may do.
 *
 *  - Sign-up is an email address, a password and the 6-digit code we email
 *    (kept as a keyed hash, good for 10 minutes and 5 tries). Nothing is
 *    created until the code checks out, and the reply to "send me a code" is
 *    the same whether or not the address has an account.
 *  - Sign-in is one flow: email and password, then a passkey if the account
 *    has one (or the emailed code or link when the passkey isn't at hand), an
 *    authenticator app code if one was added, otherwise the emailed code or
 *    link. A passkey on its own also signs in. A wrong password and an unknown
 *    address get the same answer.
 *  - Extra protection (passkey, authenticator app) is recommended, never forced.
 *  - A password reset by email locks keys, addresses and payouts for 24 hours,
 *    so an inbox taken over alone can't move money the same day.
 *  - Sessions are stored as keyed hashes in the database every server shares,
 *    end after 30 idle minutes or 12 hours, and can all be ended at once.
 *    A sign-in from a network the account hasn't used before is emailed.
 *  - Changes to keys, money or where money goes need a fresh passkey touch,
 *    the right role, and no recovery in progress on the account.
 *  - Recovery: a recovery code AND an email code start a 72-hour wait. The
 *    account's address and its recovery contact are told at once and can
 *    cancel. After the wait the person may add a passkey and nothing else.
 *  - Five roles. A large payout needs a second person to approve it.
 *  - On the sandbox server new accounts open in test mode. On the live server a
 *    new organisation takes crypto payments at once, with no limits of its own
 *    and no review: every payment is screened, and a flagged one is held, not
 *    paid out. Business details are optional unless we ask for them. An owner
 *    of Recievr can still put limits on one business, and a declined business
 *    can do nothing with money. The server-wide launch limits
 *    (RECIEVR_LIMIT_CHECKOUT_CENTS, RECIEVR_LIMIT_DAILY_CENTS) still apply.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";

type Transports = NonNullable<NonNullable<Parameters<typeof generateAuthenticationOptions>[0]["allowCredentials"]>[number]["transports"]>;
import { FailureGuard, MemoryFailureStore, SIGN_IN_RULES } from "@recievr/core";
import type { Sealer, SqlClient } from "@recievr/engine";
import type { Mail } from "./email.js";
import { promisify } from "node:util";
import { scrypt as scryptCb } from "node:crypto";
import { base32, cleanRecoveryCode, matchTotp, normalizeEmail, recoveryCodes, sha, unbase32, validEmail, waitWords, type Notifier, type Passkey, type RelyingParty } from "./owner.js";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/** A stored password: "s1$salt$hash", scrypt N=2^15. */
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pw.normalize("NFKC"), salt, 32, SCRYPT);
  return `s1$${salt.toString("base64url")}$${h.toString("base64url")}`;
}
export async function checkPassword(stored: string | null | undefined, pw: string): Promise<boolean> {
  const [v, salt, hash] = (stored ?? "s1$AAAAAAAAAAAAAAAAAAAAAA$").split("$");
  const h = await scrypt(pw.normalize("NFKC"), Buffer.from(salt ?? "", "base64url"), 32, SCRYPT);
  return v === "s1" && !!stored && !!hash && timingSafeEqual(h, Buffer.from(hash, "base64url").length === 32 ? Buffer.from(hash, "base64url") : Buffer.alloc(32));
}
/** Why a new password won't do, in plain words, or null when it's fine. */
export function passwordProblem(pw: unknown, email: string): string | null {
  if (typeof pw !== "string" || pw.length < 10) return "Use at least 10 characters.";
  if (pw.length > 128) return "Use 128 characters or fewer.";
  const low = pw.toLowerCase();
  const name = email.split("@")[0] ?? "";
  if (name.length >= 4 && low.includes(name)) return "Leave your email address out of your password.";
  if (new Set(pw).size < 5 || COMMON.some((c) => low.includes(c))) return "That password is too easy to guess. Try a few unrelated words together.";
  return null;
}
const COMMON = ["password", "123456", "qwerty", "letmein", "welcome", "abc123", "iloveyou", "admin", "recievr", "111111", "000000"];

/* ---------- roles ---------- */

export const ROLES = ["owner", "admin", "developer", "finance", "viewer", "cashier"] as const;
export type Role = (typeof ROLES)[number];

export type Action = "view" | "payments.take" | "business.manage" | "projects.develop" | "projects.create" | "keys.manage" | "addresses.manage" | "payouts.create" | "payouts.approve" | "members.manage" | "income.view" | "income.share";

const CAN: Record<Action, readonly Role[]> = {
  view: ROLES,
  /** Taking a payment at the till: starts a checkout for an amount. Moves nothing out and changes no setting. */
  "payments.take": ["owner", "admin", "finance", "cashier"],
  /** Business details: optional, sent by the business or when Recievr asks, and reviewed by an owner of Recievr. */
  "business.manage": ["owner", "admin"],
  /** Setting up an integration: the project's use case and test sends to its own webhook. Moves nothing and reveals no secret. */
  "projects.develop": ["owner", "admin", "developer"],
  "projects.create": ["owner", "admin", "developer"],
  "keys.manage": ["owner", "admin", "developer"],
  "addresses.manage": ["owner", "admin"],
  /** Seeing and switching off shared income records. Making one is separate: it shows income outside, so it's confirmed. */
  "income.view": ["owner", "admin", "finance"],
  "income.share": ["owner", "admin", "finance"],
  "payouts.create": ["owner", "admin", "finance"],
  "payouts.approve": ["owner", "admin", "finance"],
  "members.manage": ["owner", "admin"],
};

/** Actions that touch keys, money, where money goes, or who has access: a fresh passkey touch, and never during a recovery. */
const SENSITIVE = new Set<Action>(["business.manage", "projects.create", "keys.manage", "addresses.manage", "payouts.create", "payouts.approve", "members.manage", "income.share"]);

export const can = (role: Role, action: Action) => CAN[action].includes(role);

/** On the live dashboard these stop if Recievr has declined the business. */
const NEEDS_APPROVAL = new Set<Action>(["payments.take", "projects.develop", "projects.create", "keys.manage", "addresses.manage", "payouts.create", "payouts.approve"]);

/* ---------- records ---------- */

export type PendingRecovery = { startedAt: string; readyAt: string; tokenHash: string; cancelHash: string; ip: string };
export type Account = {
  id: string;
  email: string;
  /** WebAuthn user handle: random, never the email. */
  userHandle: string;
  passkeys: Passkey[];
  /** Keyed hash of each unused recovery code. */
  recoveryCodes: string[];
  /** Optional second address: told about every recovery and able to cancel it. */
  recoveryContact: string | null;
  recovery: PendingRecovery | null;
  /** Keyed hashes of networks this account has signed in from (most recent last). */
  networks: string[];
  createdAt: string;
  /** scrypt hash of the password, when the person chose one. */
  password?: string | null;
  /** Authenticator app (base32 secret), when added. The record is sealed at rest. */
  totp?: { secret: string; lastStep: number; addedAt: string } | null;
  /** Keys, addresses and payouts stay locked until then (set by a password reset). */
  holdUntil?: string | null;
  /** Test dashboard only: the live account this one was opened from. */
  linkedLive?: string | null;
  /** Set by a Recievr owner: the person can't sign in or act until it's lifted. */
  suspended?: { at: string; by: string; reason: string } | null;
};
export type Mode = "test" | "live";
export const VOLUMES = ["under-10k", "10k-100k", "100k-1m", "over-1m"] as const;
export type Business = {
  legalName: string;
  /** ISO 3166-1 alpha-2, upper case. */
  country: string;
  website: string;
  /** What the business sells, in its own words. */
  sells: string;
  /** Expected payments a month, in US dollars. */
  monthlyVolume: (typeof VOLUMES)[number];
  /** The person applying: their job at the business. */
  applicantRole: string;
};
export type PeopleStats = {
  businesses: number;
  liveBusinesses: number;
  withProjects: number;
  people: number;
  withPasskey: number;
  suspended: number;
  newPeople7d: number;
  newBusinesses7d: number;
  reviewsWaiting: number;
  daily: { day: string; people: number; businesses: number }[];
};
export type ReviewStatus = "draft" | "submitted" | "approved" | "declined";
export type Review = {
  status: ReviewStatus;
  business: Business | null;
  submittedAt: string | null;
  submittedBy: string | null;
  decidedAt: string | null;
  /** The Recievr owner who decided (their email). */
  decidedBy: string | null;
  /** Shown to the business with a decline, so they know what to change. */
  note: string | null;
};
export type Org = {
  id: string;
  name: string;
  /** Older records have no mode and are test organisations. */
  mode: Mode;
  /** Live organisations only: the business review that unlocks live payments. */
  review?: Review;
  projects: string[];
  /** The referral code the person arrived with, kept for when the business goes live (test projects earn nobody anything). */
  referral?: string;
  /** Live organisations: limits an owner of Recievr has put on this business. Unset: no limits of its own. */
  level?: Level;
  /** A request from the business for higher limits, waiting for Recievr's owners. */
  raise?: RaiseRequest;
  createdAt: string;
};

/**
 * Verification levels. Basic needs only the approved business details. Verified needs the owners' identity and
 * proof of the business, checked by Recievr. Enhanced has limits set by hand after a closer look.
 * Limits count every project of the business together: one checkout, and all checkouts over 30 days.
 */
export type Tier = "starter" | "basic" | "verified" | "enhanced";
export const TIERS: Record<Exclude<Tier, "enhanced">, { perCheckoutCents: number; monthlyCents: number }> = {
  // Set only by an owner of Recievr, on a business that needs a closer look. New businesses have no level.
  starter: { perCheckoutCents: 50_000, monthlyCents: 200_000 },
  basic: { perCheckoutCents: 100_000, monthlyCents: 500_000 },
  verified: { perCheckoutCents: 1_000_000, monthlyCents: 5_000_000 },
};
export type Level = { tier: Tier; perCheckoutCents: number; monthlyCents: number; setAt: string; setBy: string };
export type RaiseRequest = { at: string; by: string; monthlyCents: number; note: string };
export type Member = { orgId: string; accountId: string; role: Role; addedAt: string; addedBy: string | null; roleSince?: string; /** Which emails this person gets about the business. Unset means the defaults for their role. */ alerts?: { paid?: boolean; attention?: boolean; webhooks?: boolean } };
export type Invite = { id: string; orgId: string; email: string; role: Role; tokenHash: string; expiresAt: string; by: string };
export type AccountAudit = { at: string; action: string; by?: string; org?: string; detail?: string; ip: string };

export type AppSession = { accountId: string; kind: "full" | "recovery"; created: number; seen: number };
/** A refusal, with the HTTP status and code the server answers with. */
export type No = { refused: string; status: number; code: string; retryAfterMs?: number };

const no = (refused: string, status = 400, code = "INVALID_REQUEST", retryAfterMs?: number): No => ({ refused, status, code, ...(retryAfterMs ? { retryAfterMs } : {}) });
export const isNo = (x: unknown): x is No => typeof x === "object" && x !== null && "refused" in x;

/* ---------- storage: every server shares it ---------- */

export class AccountStore {
  constructor(
    private readonly db: SqlClient,
    private readonly sealer: Sealer,
    private readonly pepper: string,
  ) {}

  async migrate() {
    await this.db.query(`create table if not exists recievr_accounts (id text primary key, email_tag text not null unique, sealed text not null)`);
    await this.db.query(`create table if not exists recievr_orgs (id text primary key, sealed text not null)`);
    await this.db.query(`create table if not exists recievr_members (org_id text not null, account_id text not null, sealed text not null, primary key (org_id, account_id))`);
    await this.db.query(`create table if not exists recievr_invites (id text primary key, org_id text not null, token_tag text not null unique, sealed text not null)`);
    await this.db.query(`create table if not exists recievr_app_sessions (tag text primary key, account_id text not null, sealed text not null)`);
    // Short-lived things: sign-up codes, passkey challenges, passkey proofs, counters.
    await this.db.query(`create table if not exists recievr_app_kv (k text primary key, v text not null, expires bigint not null)`);
    await this.db.query(`create table if not exists recievr_account_audit (n bigserial primary key, org_id text, sealed text not null)`);
  }

  /**
   * Moves the lookup columns from an old pepper to this store's pepper, for a pepper change. Account email
   * lookups and team activity lookups are rebuilt and their records sealed again to the new rows. Every row is
   * first checked to open and to match its old lookup; one that doesn't stops the whole run. Sign-in links,
   * invites and sessions are short-lived and are cleared instead (people sign in again). With apply false
   * nothing is written: the counts and one sample per kind are what the real run would do.
   */
  async rekey(oldPepper: string, apply: boolean): Promise<{ accounts: number; activity: number; cleared: { sessions: number; invites: number; shortLived: number }; samples: string[] }> {
    if (oldPepper === this.pepper) throw new Error("the old and new pepper are the same");
    const oldTag = (v: string) => createHmac("sha256", oldPepper).update(v).digest("base64url");
    const run = async (db: SqlClient) => {
      const samples: string[] = [];
      const accts = (await db.query<{ id: string; email_tag: string; sealed: string }>(`select id, email_tag, sealed from recievr_accounts order by id for update`)).rows;
      const nextAccts = accts.map((r) => {
        const a = this.open<Account>(r.sealed, `account:${r.id}:${r.email_tag}`);
        if (oldTag(`email:${a.email}`) !== r.email_tag) throw new Error(`account ${r.id}: its email lookup wasn't made with the old pepper; nothing was changed`);
        const tag = this.tag(`email:${a.email}`);
        return { id: r.id, tag, sealed: this.seal(a, `account:${r.id}:${tag}`), was: r.email_tag };
      });
      if (nextAccts[0]) samples.push(`account ${nextAccts[0].id}: email lookup ${nextAccts[0].was.slice(0, 6)}… becomes ${nextAccts[0].tag.slice(0, 6)}…, record opens and matches`);
      const audit = (await db.query<{ n: string; org_id: string | null; sealed: string }>(`select n::text as n, org_id, sealed from recievr_account_audit order by n for update`)).rows;
      const nextAudit = audit.map((r) => {
        const e = this.open<AccountAudit>(r.sealed, `audit:${r.org_id ?? ""}`);
        if (!e.org) {
          if (r.org_id !== null) throw new Error(`activity ${r.n}: has a team lookup but no team; nothing was changed`);
          return null;
        }
        if (oldTag(`org:${e.org}`) !== r.org_id) throw new Error(`activity ${r.n}: its team lookup wasn't made with the old pepper; nothing was changed`);
        const tag = this.tag(`org:${e.org}`);
        return { n: r.n, tag, sealed: this.seal(e, `audit:${tag}`) };
      }).filter((x): x is { n: string; tag: string; sealed: string } => x !== null);
      if (nextAudit[0]) samples.push(`activity ${nextAudit[0].n}: team lookup becomes ${nextAudit[0].tag.slice(0, 6)}…, record opens and matches`);
      const count = async (t: string) => Number((await db.query<{ c: string }>(`select count(*)::text as c from ${t}`)).rows[0]?.c ?? 0);
      const cleared = { sessions: await count("recievr_app_sessions"), invites: await count("recievr_invites"), shortLived: await count("recievr_app_kv") };
      samples.push(`cleared: ${cleared.sessions} dashboard sessions, ${cleared.invites} open invites, ${cleared.shortLived} short-lived codes`);
      if (apply) {
        // Two steps, so a new lookup can never collide with an old one still in the unique column.
        for (const a of nextAccts) await db.query(`update recievr_accounts set email_tag = $2 where id = $1`, [a.id, `rekey:${a.id}`]);
        for (const a of nextAccts) await db.query(`update recievr_accounts set email_tag = $2, sealed = $3 where id = $1`, [a.id, a.tag, a.sealed]);
        for (const e of nextAudit) await db.query(`update recievr_account_audit set org_id = $2, sealed = $3 where n = $1`, [e.n, e.tag, e.sealed]);
        await db.query(`delete from recievr_app_sessions`);
        await db.query(`delete from recievr_invites`);
        await db.query(`delete from recievr_app_kv`);
      }
      return { accounts: nextAccts.length, activity: nextAudit.length, cleared, samples };
    };
    return this.db.transaction(run);
  }

  /** Keyed hash for lookup columns: found by exact value, never readable, useless without the server's secret. */
  tag(v: string) {
    return createHmac("sha256", this.pepper).update(v).digest("base64url");
  }
  // Every record is sealed to the row it lives in (see Sealer): a copy moved
  // to another row, say a member record pasted into someone else's team, won't open.
  private open<T>(s: string, bind: string): T {
    return JSON.parse(this.sealer.open(s, bind)) as T;
  }
  private seal(v: unknown, bind: string) {
    return this.sealer.seal(JSON.stringify(v), bind);
  }

  /* accounts */
  async byEmail(email: string): Promise<Account | null> {
    const r = await this.db.query<{ id: string; email_tag: string; sealed: string }>(`select id, email_tag, sealed from recievr_accounts where email_tag = $1`, [this.tag(`email:${normalizeEmail(email)}`)]);
    const row = r.rows[0];
    return row ? this.open<Account>(row.sealed, `account:${row.id}:${row.email_tag}`) : null;
  }
  /** Every account, for the owners' counts. Opened one by one; one row per person. */
  async accountsAll(limit = 50_000): Promise<Account[]> {
    const r = await this.db.query<{ id: string; email_tag: string; sealed: string }>(`select id, email_tag, sealed from recievr_accounts order by id limit $1`, [limit]);
    return r.rows.map((x) => this.open<Account>(x.sealed, `account:${x.id}:${x.email_tag}`));
  }
  async byId(id: string): Promise<Account | null> {
    const r = await this.db.query<{ email_tag: string; sealed: string }>(`select email_tag, sealed from recievr_accounts where id = $1`, [id]);
    const row = r.rows[0];
    return row ? this.open<Account>(row.sealed, `account:${id}:${row.email_tag}`) : null;
  }
  /** Fails if another account already has the address. */
  async insert(a: Account) {
    await this.db.query(`insert into recievr_accounts (id, email_tag, sealed) values ($1, $2, $3)`, [a.id, this.tag(`email:${a.email}`), this.seal(a, `account:${a.id}:${this.tag(`email:${a.email}`)}`)]);
  }
  async put(a: Account) {
    await this.db.query(`update recievr_accounts set sealed = $2 where id = $1`, [a.id, this.seal(a, `account:${a.id}:${this.tag(`email:${a.email}`)}`)]);
  }

  /* organisations and members */
  async org(id: string): Promise<Org | null> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recievr_orgs where id = $1`, [id]);
    return r.rows[0] ? this.open<Org>(r.rows[0].sealed, `org:${id}`) : null;
  }
  /**
   * Read, change and write an organisation as one step: the row is locked
   * until the change is written, so two requests at once can't both pass a
   * limit or overwrite each other's change.
   */
  async updateOrg<T>(id: string, change: (o: Org) => Promise<{ org: Org; result: T }>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const r = await tx.query<{ sealed: string }>(`select sealed from recievr_orgs where id = $1 for update`, [id]);
      if (!r.rows[0]) throw new Error("no such organisation");
      const { org, result } = await change(this.open<Org>(r.rows[0].sealed, `org:${id}`));
      if (org.id !== id) throw new Error("organisation id can't change");
      await tx.query(`update recievr_orgs set sealed = $2 where id = $1`, [id, this.seal(org, `org:${id}`)]);
      return result;
    });
  }
  /**
   * Live businesses still on the starter limits that sign-up used to set by itself. With apply, each loses that
   * level (re-checked under the row lock, so a level an owner set since is kept). Dry run without it.
   */
  async automaticStarters(apply: boolean): Promise<Org[]> {
    const auto = (o: Org) => o.mode === "live" && o.level?.tier === "starter" && o.level.setBy === "automatic";
    const found = (await this.orgs()).filter(auto);
    if (!apply) return found;
    const done: Org[] = [];
    for (const o of found) {
      const changed = await this.updateOrg(o.id, async (cur) => {
        if (!auto(cur)) return { org: cur, result: null };
        const { level: _starter, ...rest } = cur;
        return { org: rest, result: rest };
      });
      if (changed) done.push(changed);
    }
    return done;
  }
  /** Every organisation, for the owners' review list. Small by nature: one row per business. */
  async orgs(limit = 5000): Promise<Org[]> {
    const r = await this.db.query<{ id: string; sealed: string }>(`select id, sealed from recievr_orgs order by id limit $1`, [limit]);
    return r.rows.map((x) => this.open<Org>(x.sealed, `org:${x.id}`));
  }
  async putOrg(o: Org) {
    await this.db.query(`insert into recievr_orgs (id, sealed) values ($1, $2) on conflict (id) do update set sealed = excluded.sealed`, [o.id, this.seal(o, `org:${o.id}`)]);
  }
  async member(orgId: string, accountId: string): Promise<Member | null> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recievr_members where org_id = $1 and account_id = $2`, [orgId, accountId]);
    return r.rows[0] ? this.open<Member>(r.rows[0].sealed, `member:${orgId}:${accountId}`) : null;
  }
  async members(orgId: string): Promise<Member[]> {
    const r = await this.db.query<{ account_id: string; sealed: string }>(`select account_id, sealed from recievr_members where org_id = $1`, [orgId]);
    return r.rows.map((x) => this.open<Member>(x.sealed, `member:${orgId}:${x.account_id}`));
  }
  async membershipsOf(accountId: string): Promise<Member[]> {
    const r = await this.db.query<{ org_id: string; sealed: string }>(`select org_id, sealed from recievr_members where account_id = $1`, [accountId]);
    return r.rows.map((x) => this.open<Member>(x.sealed, `member:${x.org_id}:${accountId}`));
  }
  async putMember(m: Member) {
    await this.db.query(`insert into recievr_members (org_id, account_id, sealed) values ($1, $2, $3) on conflict (org_id, account_id) do update set sealed = excluded.sealed`, [m.orgId, m.accountId, this.seal(m, `member:${m.orgId}:${m.accountId}`)]);
  }
  async removeMember(orgId: string, accountId: string) {
    await this.db.query(`delete from recievr_members where org_id = $1 and account_id = $2`, [orgId, accountId]);
  }

  /* invitations */
  async putInvite(i: Invite) {
    await this.db.query(`insert into recievr_invites (id, org_id, token_tag, sealed) values ($1, $2, $3, $4)`, [i.id, i.orgId, i.tokenHash, this.seal(i, `invite:${i.orgId}:${i.id}:${i.tokenHash}`)]);
  }
  async takeInvite(tokenHash: string): Promise<Invite | null> {
    const r = await this.db.query<{ id: string; org_id: string; sealed: string }>(`delete from recievr_invites where token_tag = $1 returning id, org_id, sealed`, [tokenHash]);
    const row = r.rows[0];
    return row ? this.open<Invite>(row.sealed, `invite:${row.org_id}:${row.id}:${tokenHash}`) : null;
  }
  async invites(orgId: string): Promise<Invite[]> {
    const r = await this.db.query<{ id: string; token_tag: string; sealed: string }>(`select id, token_tag, sealed from recievr_invites where org_id = $1`, [orgId]);
    return r.rows.map((x) => this.open<Invite>(x.sealed, `invite:${orgId}:${x.id}:${x.token_tag}`));
  }

  /* sessions */
  async session(tag: string): Promise<AppSession | null> {
    const r = await this.db.query<{ account_id: string; sealed: string }>(`select account_id, sealed from recievr_app_sessions where tag = $1`, [tag]);
    const row = r.rows[0];
    return row ? this.open<AppSession>(row.sealed, `app-session:${tag}:${row.account_id}`) : null;
  }
  async putSession(tag: string, s: AppSession) {
    await this.db.query(`insert into recievr_app_sessions (tag, account_id, sealed) values ($1, $2, $3) on conflict (tag) do update set sealed = excluded.sealed`, [tag, s.accountId, this.seal(s, `app-session:${tag}:${s.accountId}`)]);
  }
  async dropSession(tag: string) {
    await this.db.query(`delete from recievr_app_sessions where tag = $1`, [tag]);
  }
  async dropSessionsOf(accountId: string, keep?: string) {
    await this.db.query(`delete from recievr_app_sessions where account_id = $1 and tag <> $2`, [accountId, keep ?? ""]);
  }

  /* short-lived values */
  async kvPut(k: string, v: unknown, expires: number) {
    await this.db.query(`insert into recievr_app_kv (k, v, expires) values ($1, $2, $3) on conflict (k) do update set v = excluded.v, expires = excluded.expires`, [k, this.seal(v, `kv:${k}`), expires]);
  }
  async kvGet<T>(k: string, now: number): Promise<T | null> {
    const r = await this.db.query<{ v: string; expires: string | number }>(`select v, expires from recievr_app_kv where k = $1`, [k]);
    const row = r.rows[0];
    return row && Number(row.expires) >= now ? this.open<T>(row.v, `kv:${k}`) : null;
  }
  /** Read and delete in one step, so a value can be used once even with many servers. */
  async kvTake<T>(k: string, now: number): Promise<T | null> {
    const r = await this.db.query<{ v: string; expires: string | number }>(`delete from recievr_app_kv where k = $1 returning v, expires`, [k]);
    const row = r.rows[0];
    return row && Number(row.expires) >= now ? this.open<T>(row.v, `kv:${k}`) : null;
  }
  async kvDel(k: string) {
    await this.db.query(`delete from recievr_app_kv where k = $1`, [k]);
  }
  /** Adds one to a counter that starts over each window; returns the new count. */
  async count(k: string, windowMs: number, now: number): Promise<number> {
    const r = await this.db.query<{ v: string }>(
      `insert into recievr_app_kv (k, v, expires) values ($1, '1', $2)
       on conflict (k) do update set
         v = case when recievr_app_kv.expires < $3 then '1' else (recievr_app_kv.v::int + 1)::text end,
         expires = case when recievr_app_kv.expires < $3 then $2 else recievr_app_kv.expires end
       returning v`,
      [k, now + windowMs, now],
    );
    return Number(r.rows[0]?.v ?? 1);
  }
  async sweep(now: number) {
    await this.db.query(`delete from recievr_app_kv where expires < $1`, [now]);
  }

  /* activity */
  async audit(e: AccountAudit) {
    await this.db.query(`insert into recievr_account_audit (org_id, sealed) values ($1, $2)`, [e.org ? this.tag(`org:${e.org}`) : null, this.seal(e, `audit:${e.org ? this.tag(`org:${e.org}`) : ""}`)]);
  }
  async activity(orgId: string, limit = 100): Promise<AccountAudit[]> {
    const r = await this.db.query<{ sealed: string }>(`select sealed from recievr_account_audit where org_id = $1 order by n desc limit $2`, [this.tag(`org:${orgId}`), limit]);
    return r.rows.map((x) => this.open<AccountAudit>(x.sealed, `audit:${this.tag(`org:${orgId}`)}`));
  }
}

/* ---------- rules ---------- */

/**
 * An organisation's name goes into emails Recievr sends to other people
 * (invitations), so it may not carry a link, a web address or anything that
 * reads as one: otherwise anyone could sign up and send convincing messages
 * from Recievr's own address. Returns null when the name isn't allowed.
 */
export function cleanOrgName(raw: unknown): string | null {
  const name = String(raw ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!name || name.length > 60) return null;
  // Letters and digits in any script, spaces and a little punctuation. No control or invisible characters.
  if (!/^[\p{L}\p{M}\p{N} &'.,()+-]+$/u.test(name)) return null;
  // Nothing that reads as a web address: "word.word", "www", "http".
  if (/[\p{L}\p{N}-]\.[\p{L}\p{N}]{2,}/u.test(name) || /\b(www|https?)\b/i.test(name)) return null;
  return name;
}

const IF_NOT_YOU = "If this wasn't you, sign in with your passkey, remove anything you don't recognise and sign out everywhere.";

/** Set while answering a page that says nobody has touched it lately. */
export const nobodyThere = new AsyncLocalStorage<true>();
const MIN = 60_000;
const HOUR = 60 * MIN;
export const LIMITS = Object.freeze({
  codeMs: 10 * MIN,
  codeTries: 5,
  codesPerEmailPerHour: 3,
  codesPerNetworkPerHour: 20,
  ticketMs: 15 * MIN,
  idleMs: 30 * MIN,
  maxMs: 12 * HOUR,
  recoverySessionMs: 15 * MIN,
  recoveryWaitMs: 72 * HOUR,
  flowMs: 3 * MIN,
  proofMs: 2 * MIN,
  inviteMs: 7 * 24 * HOUR,
  /** A new member, or one just given a role that approves payouts, waits this long before approving. */
  approverWaitMs: 24 * HOUR,
  maxPasskeys: 10,
  signInMs: 10 * MIN,
  /** Wrong sign-in, confirmation or authenticator codes an account can take in this window, from anywhere. */
  wrongCodesPerAccount: 10,
  wrongCodeWindowMs: 6 * HOUR,
  holdAfterResetMs: 24 * HOUR,
  maxProjectsPerOrg: 20,
});

/**
 * Addresses from throwaway inbox services. Sign-up refuses them; the abuse
 * layer (build plan M4) replaces this short list with a maintained one.
 */
const DISPOSABLE = new Set([
  "mailinator.com", "guerrillamail.com", "guerrillamail.net", "sharklasers.com", "10minutemail.com", "temp-mail.org", "tempmail.com", "throwawaymail.com",
  "yopmail.com", "trashmail.com", "getnada.com", "dispostable.com", "maildrop.cc", "fakeinbox.com", "mintemail.com", "mohmal.com", "emailondeck.com", "tempail.com",
  "spamgourmet.com", "mailnesia.com", "burnermail.io", "tempr.email", "moakt.com", "mailpoof.com", "inboxkitten.com", "1secmail.com",
]);
export const disposable = (email: string) => {
  const d = email.split("@")[1] ?? "";
  return [...DISPOSABLE].some((x) => d === x || d.endsWith(`.${x}`));
};

/** The network an address belongs to for counting: the address itself for IPv4, the /56 for IPv6. */
export function networkOf(ip: string): string {
  const v4 = ip.replace(/^::ffff:/i, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) return v4;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const a = head ? head.split(":") : [];
  const b = tail ? tail.split(":") : [];
  const full = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b].map((x) => x.padStart(4, "0"));
  return `${full.slice(0, 3).join(":")}:${(full[3] ?? "0000").slice(0, 2)}::/56`;
}

const sixDigits = () => String(randomInt(0, 1_000_000)).padStart(6, "0");
const token = () => randomBytes(32).toString("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

type Code = { hash: string; tries: number; expires: number };
type Ticket = { email: string; userHandle: string };
type Flow = { challenge: string; purpose: "signup" | "login" | "step-up" | "add-passkey"; accountId: string | null; session?: string; ticket?: string; orgName?: string };
/** A sign-in under way without a passkey: what has been checked and what comes next. */
type SignIn = { accountId: string | null; step: "email" | "authenticator" | "passkey"; codeHash: string | null; tries: number; expires: number; challenge?: string };
export type SignInStep = { flow: string; next: "email" | "authenticator" | "passkey"; sent?: string; options?: PublicKeyCredentialRequestOptionsJSON };
export type StepUpMethod = "passkey" | "authenticator" | "email";
const SENT_SIGNIN = "If that address has an account, a sign-in code and link are on the way. They work for 10 minutes.";

const SENT = "If that address can sign up, a code is on its way. It works for 10 minutes.";

/* ---------- the service ---------- */

/** "Northwind (northwind.example)", or just the name for a business without a website. */
const withSite = (name: string, domain: string) => (domain ? `${name} (${domain})` : name);

export class Accounts {
  private readonly decoyKey = randomBytes(32);

  constructor(
    readonly store: AccountStore,
    readonly rp: RelyingParty,
    private readonly mail: Notifier,
    private readonly clock: () => number = Date.now,
    private readonly guard: FailureGuard = new FailureGuard(new MemoryFailureStore(), SIGN_IN_RULES, clock),
    /** Which server this is: the sandbox (test) or the live server. */
    readonly mode: Mode = "test",
  ) {}

  private now() {
    return this.clock();
  }
  private iso() {
    return new Date(this.clock()).toISOString();
  }

  private async gate(ip: string, account?: string): Promise<No | null> {
    const wait = await this.guard.wait(ip, account);
    return wait > 0 ? no(`Too many tries from here. Try again in ${waitWords(wait)}.`, 429, "RATE_LIMITED", wait) : null;
  }

  /**
   * An invoice a business sends to its customer. Plain text in Recievr's own words, naming the business and its
   * website, so it can't be dressed up as a message from anyone else. 30 a day per business and 3 a day to one
   * address, so it can't be used to send mail in bulk.
   */
  async mailInvoice(orgId: string, input: { to: string; merchantName: string; domain: string; label: string; reference: string; totalCents: number; items?: { label: string; quantity: number; unitCents: number }[]; url: string; dueAt?: Date; expiresAt?: Date; part?: { number: number; of: number; label: string; amountCents: number } }): Promise<{ sent: boolean; error?: string }> {
    const to = normalizeEmail(input.to);
    if (!validEmail(to)) return { sent: false, error: "That isn't an email address." };
    const now = this.now();
    if ((await this.store.count(`n:invoice:${orgId}`, 24 * HOUR, now)) > 30) return { sent: false, error: "You've sent 30 invoices today. Share the link instead, or send more tomorrow." };
    if ((await this.store.count(`n:invoice-to:${this.store.tag(to)}`, 24 * HOUR, now)) > 3) return { sent: false, error: "This address has had 3 invoices today. Share the link instead." };
    const money = (c: number) => `$${(c / 100).toFixed(2)}`;
    const part = input.part;
    const lines = input.items?.length ? input.items.map((it) => `  ${it.label}${it.quantity > 1 ? ` x ${it.quantity}` : ""}: ${money(it.quantity * it.unitCents)}`).join("\n") + "\n" : "";
    const text =
      `${withSite(input.merchantName, input.domain)} sent you an invoice.\n\n` +
      `${input.label}\nInvoice: ${input.reference}\n${lines}Total: ${money(input.totalCents)}\n${part ? `\nTo pay now, part ${part.number} of ${part.of}: ${part.label}, ${money(part.amountCents)}\n${part.number < part.of ? `${input.merchantName} will ask for the next part when it's due. This link stays the same.\n` : "This is the last part.\n"}` : ""}${input.dueAt ? `Due by: ${input.dueAt.toUTCString()}\n` : ""}\n` +
      `Pay it here: ${input.url}\n` +
      (input.expiresAt ? `It can be paid until ${input.expiresAt.toUTCString()}.\n` : "") +
      `\nYou pay in crypto, from any wallet or exchange. Recievr handles the payment for ${input.merchantName} and never asks for your password or recovery words.\n` +
      `If you weren't expecting this, you can ignore it.`;
    this.send([to], `Invoice from ${input.merchantName}: ${part ? `${part.label}, ${money(part.amountCents)}` : money(input.totalCents)}`, text);
    return { sent: true };
  }

  /**
   * A billing plan's invoice. Sent by the timed job, so there's no person to tell when it can't go: the result
   * says why, for the log. The same 3 a day to one address applies as for invoices sent by hand.
   */
  async mailPlanInvoice(input: { to: string; merchantName: string; domain: string; label: string; reference: string; totalCents: number; items?: { label: string; quantity: number; unitCents: number }[]; url: string; dueAt: Date; number: number; every: "week" | "month" }): Promise<{ sent: boolean; error?: string }> {
    const to = normalizeEmail(input.to);
    if (!validEmail(to)) return { sent: false, error: "not an email address" };
    if ((await this.store.count(`n:invoice-to:${this.store.tag(to)}`, 24 * HOUR, this.now())) > 3) return { sent: false, error: "3 invoices today to this address" };
    const money = (c: number) => `$${(c / 100).toFixed(2)}`;
    const lines = input.items?.length ? input.items.map((it) => `  ${it.label}${it.quantity > 1 ? ` x ${it.quantity}` : ""}: ${money(it.quantity * it.unitCents)}`).join("\n") + "\n" : "";
    const text =
      `${withSite(input.merchantName, input.domain)} sent you invoice ${input.number} of your ${input.every === "week" ? "weekly" : "monthly"} plan.\n\n` +
      `${input.label}\nInvoice: ${input.reference}\n${lines}Total: ${money(input.totalCents)}\n` +
      `Due by: ${input.dueAt.toUTCString()}\n\n` +
      `Pay it here: ${input.url}\n\n` +
      `You pay in crypto, from any wallet or exchange. Recievr handles the payment for ${input.merchantName} and never asks for your password or recovery words.\n` +
      `To change or stop this plan, contact ${input.merchantName}. If you weren't expecting this, you can ignore it.`;
    this.send([to], `Invoice ${input.number} from ${input.merchantName}: ${money(input.totalCents)}`, text);
    return { sent: true };
  }

  /** A reminder about an unpaid invoice. States the date plainly, says how to stop them, and never threatens. */
  async mailReminder(input: { to: string; merchantName: string; domain: string; label: string; reference: string; totalCents: number; url: string; stopUrl: string; dueAt: Date; day: number }): Promise<{ sent: boolean; error?: string }> {
    const to = normalizeEmail(input.to);
    if (!validEmail(to)) return { sent: false, error: "not an email address" };
    if ((await this.store.count(`n:remind-to:${this.store.tag(to)}`, 24 * HOUR, this.now())) > 3) return { sent: false, error: "3 reminders today to this address" };
    const total = `$${(input.totalCents / 100).toFixed(2)}`;
    const date = input.dueAt.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
    const when = input.day < 0 ? `is due on ${date}` : input.day === 0 ? "is due today" : `was due on ${date}`;
    this.send(
      [to],
      `Invoice from ${input.merchantName}: ${total} ${when}`,
      `Your invoice from ${withSite(input.merchantName, input.domain)} ${when}.\n\n` +
        `${input.label}\nInvoice: ${input.reference}\nTotal: ${total}\n\n` +
        `Pay it here: ${input.url}\n\n` +
        `Already paid another way? Tell ${input.merchantName}, so they can stop these.\n\n` +
        `Stop reminders for this invoice: ${input.stopUrl}\n\n` +
        `You pay in crypto, from any wallet or exchange. Recievr handles the payment for ${input.merchantName} and never asks for your password or recovery words.`,
    );
    return { sent: true };
  }

  private send(to: (string | null)[], subject: string, text: string, mail?: Mail) {
    const list = [...new Set(to.filter((x): x is string => !!x))];
    if (list.length) void this.mail.send(list, subject, text, mail).catch(() => {});
  }
  private tell(a: Account, subject: string, text: string, extra: (string | null)[] = [], mail?: Mail) {
    this.send([a.email, a.recoveryContact, ...extra], subject, `${text}\n\n${IF_NOT_YOU}`, mail && { ...mail, footnote: mail.footnote ?? IF_NOT_YOU });
  }

  /* ----- email codes ----- */

  /**
   * Sends a code if the limits allow: 3 an hour per address, 20 an hour per
   * network. Over a limit, nothing is sent and the reply doesn't change.
   */
  private async sendCode(ip: string, email: string, purpose: "signup" | "recover" | "reset"): Promise<void> {
    const now = this.now();
    const perEmail = await this.store.count(`n:email:${this.store.tag(email)}`, HOUR, now);
    const perNet = await this.store.count(`n:net:${this.store.tag(networkOf(ip))}`, HOUR, now);
    if (perEmail > LIMITS.codesPerEmailPerHour || perNet > LIMITS.codesPerNetworkPerHour) return;
    const code = sixDigits();
    await this.store.kvPut(`code:${purpose}:${this.store.tag(email)}`, { hash: this.store.tag(`code:${purpose}:${email}:${code}`), tries: 0, expires: now + LIMITS.codeMs } satisfies Code, now + LIMITS.codeMs);
    const what = purpose === "signup" ? "Your Recievr sign-up code" : purpose === "reset" ? "Your Recievr password reset code" : "Your Recievr recovery code";
    this.send([email], `${what} is ${code}`, `${what} is ${code}. It works for 10 minutes. Nobody from Recievr will ever ask you for it.`, {
      heading: purpose === "signup" ? "Your sign-up code" : purpose === "reset" ? "Reset your password" : "Your recovery code",
      body: [purpose === "signup" ? "Enter the code below to **finish creating your account**. It expires in 10 minutes." : purpose === "reset" ? "Enter the code below to **choose a new password**. It expires in 10 minutes." : "Enter the code below with a recovery code to **start recovering your account**. It expires in 10 minutes."],
      code,
      footnote: "Nobody from Recievr will ever ask you for this code. If you didn't request it, you can ignore this email and nothing will change.",
    });
  }

  /** True once for the right code; a wrong one uses up a try, and the fifth wrong one ends the code. */
  private async checkCode(email: string, purpose: "signup" | "recover" | "reset", code: string): Promise<boolean> {
    const k = `code:${purpose}:${this.store.tag(email)}`;
    const now = this.now();
    const c = await this.store.kvTake<Code>(k, now);
    if (!c) return false;
    const ok = /^\d{6}$/.test(code) && same(c.hash, this.store.tag(`code:${purpose}:${email}:${code}`));
    // A wrong try puts the code back with one try fewer and its original expiry; the fifth wrong try ends it.
    if (!ok && c.tries + 1 < LIMITS.codeTries) await this.store.kvPut(k, { ...c, tries: c.tries + 1 }, c.expires);
    return ok;
  }

  /* ----- sign-up ----- */

  /** Step 1. The same answer for every well-formed address, account or not. */
  async signupStart(ip: string, emailIn: unknown): Promise<{ sent: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    if (!validEmail(email)) return no("That isn't an email address.");
    if (disposable(email)) return no("Use an address you'll keep. Throwaway inboxes can't hold an account.");
    const g = await this.gate(ip);
    if (g) return g;
    if (await this.store.byEmail(email)) {
      // No code: a code can't do anything for an account that exists. Say so to the owner of the inbox.
      const now = this.now();
      const n = await this.store.count(`n:email:${this.store.tag(email)}`, HOUR, now);
      if (n <= LIMITS.codesPerEmailPerHour) this.send([email], "Someone tried to sign up with your address", "Someone tried to start a new Recievr account with this address, which already has one. Nothing changed. To get in, just sign in.", {
          heading: "Someone tried to sign up",
          body: ["Someone tried to start a new Recievr account with this address, which **already has one**. Nothing changed."],
          action: { label: "Sign in", url: `${this.rp.origin}/signin` },
          footnote: "If this was you, just sign in. If it wasn't, you don't need to do anything.",
        });
      return { sent: SENT };
    }
    await this.sendCode(ip, email, "signup");
    return { sent: SENT };
  }

  /** Step 2. A right code gives a short ticket to register the first passkey. Still nothing is stored but the ticket. */
  async signupVerify(ip: string, emailIn: unknown, code: unknown): Promise<{ ticket: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    const account = `signup:${this.store.tag(email)}`;
    const g = await this.gate(ip, account);
    if (g) return g;
    if (!validEmail(email) || !(await this.checkCode(email, "signup", String(code ?? "")))) {
      await this.guard.failed(ip, account);
      return no("That code isn't right, or it has expired. Check the newest email, or ask for a new code.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip, account);
    const t = token();
    await this.store.kvPut(`ticket:${this.store.tag(t)}`, { email, userHandle: token() } satisfies Ticket, this.now() + LIMITS.ticketMs);
    return { ticket: t };
  }

  /** Step 3. Passkey options for the new account. Refused if the address already has an account. */
  async signupPasskeyOptions(ticketIn: unknown, orgName?: unknown): Promise<{ flow: string; options: PublicKeyCredentialCreationOptionsJSON } | No> {
    const t = typeof ticketIn === "string" && ticketIn.length <= 64 ? ticketIn : "";
    const ticket = t ? await this.store.kvGet<Ticket>(`ticket:${this.store.tag(t)}`, this.now()) : null;
    if (!ticket) return no("This sign-up has expired. Start again with your email.", 401, "UNAUTHORIZED");
    if (await this.store.byEmail(ticket.email)) return no("This address already has an account. Sign in with your passkey.", 409, "CONFLICT");
    const options = await generateRegistrationOptions({
      rpName: this.rp.rpName,
      rpID: this.rp.rpID,
      userName: ticket.email,
      userDisplayName: ticket.email,
      userID: Buffer.from(ticket.userHandle, "base64url"),
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      timeout: 180_000,
    });
    const name = orgName === undefined || String(orgName).trim() === "" ? "" : cleanOrgName(orgName);
    if (name === null) return no("Use your business name in letters and numbers, without a web address.");
    return { flow: await this.newFlow({ challenge: options.challenge, purpose: "signup", accountId: null, ticket: this.store.tag(t), ...(name ? { orgName: name } : {}) }), options };
  }

  /** Step 4. The passkey checks out: now the account, its organisation (test mode) and its recovery codes are made. */
  async signupFinish(ip: string, ticketIn: unknown, flowId: unknown, response: RegistrationResponseJSON, name: unknown): Promise<{ token: string; account: Account; org: Org; recoveryCodes: string[] } | No> {
    const t = typeof ticketIn === "string" && ticketIn.length <= 64 ? ticketIn : "";
    const f = await this.takeFlow(flowId, "signup");
    if (!t || !f || f.ticket !== this.store.tag(t)) return no("Start again.", 401, "UNAUTHORIZED");
    const ticket = await this.store.kvTake<Ticket>(`ticket:${this.store.tag(t)}`, this.now());
    if (!ticket) return no("This sign-up has expired. Start again with your email.", 401, "UNAUTHORIZED");
    const pk = await this.verifyRegistration(f.challenge, response, name);
    if (!pk) {
      await this.guard.failed(ip);
      return no("That passkey couldn't be saved. Try again.", 400);
    }
    return this.openAccount(ip, ticket, [pk], null, f.orgName);
  }

  /** Step 3: the password chosen on the first screen opens the account. A passkey can be added next. */
  async signupWithout(ip: string, ticketIn: unknown, password: unknown, orgName?: unknown): Promise<{ token: string; account: Account; org: Org; recoveryCodes: string[] } | No> {
    const t = typeof ticketIn === "string" && ticketIn.length <= 64 ? ticketIn : "";
    const peek = t ? await this.store.kvGet<Ticket>(`ticket:${this.store.tag(t)}`, this.now()) : null;
    if (!peek) return no("This sign-up has expired. Start again with your email.", 401, "UNAUTHORIZED");
    const name = orgName === undefined || String(orgName).trim() === "" ? "" : cleanOrgName(orgName);
    if (name === null) return no("Use your business name in letters and numbers, without a web address.");
    const p = passwordProblem(password, peek.email);
    if (p) return no(p);
    const hash = await hashPassword(password as string);
    const ticket = await this.store.kvTake<Ticket>(`ticket:${this.store.tag(t)}`, this.now());
    if (!ticket) return no("This sign-up has expired. Start again with your email.", 401, "UNAUTHORIZED");
    return this.openAccount(ip, ticket, [], hash, name || undefined);
  }

  private async openAccount(ip: string, ticket: Ticket, passkeys: Passkey[], password: string | null, orgName: string | undefined): Promise<{ token: string; account: Account; org: Org; recoveryCodes: string[] } | No> {
    const codes = recoveryCodes();
    const account: Account = {
      id: `acct_${randomBytes(9).toString("hex")}`,
      email: ticket.email,
      userHandle: ticket.userHandle,
      passkeys,
      password,
      totp: null,
      holdUntil: null,
      recoveryCodes: codes.stored.map((h) => this.store.tag(`rc:${h}`)),
      recoveryContact: null,
      recovery: null,
      networks: [this.store.tag(`net:${networkOf(ip)}`)],
      createdAt: this.iso(),
    };
    try {
      await this.store.insert(account);
    } catch {
      return no("This address already has an account. Sign in instead.", 409, "CONFLICT");
    }
    const live = this.mode === "live";
    const org: Org = {
      id: `org_${randomBytes(9).toString("hex")}`,
      name: orgName || "My business",
      mode: this.mode,
      // No limits of its own: like any crypto-only gateway, a live business is checked when a payment is flagged.
      ...(live ? { review: { status: "draft" as const, business: null, submittedAt: null, submittedBy: null, decidedAt: null, decidedBy: null, note: null } } : {}),
      projects: [],
      createdAt: this.iso(),
    };
    await this.store.putOrg(org);
    await this.store.putMember({ orgId: org.id, accountId: account.id, role: "owner", addedAt: this.iso(), addedBy: null });
    await this.store.audit({ at: this.iso(), action: "account opened", by: account.id, org: org.id, ip });
    const opened = live ? "Your live account is open. You can take real payments now." : "Your account is open in test mode.";
    this.send([account.email], "Welcome to Recievr", `${opened} For extra protection, add a passkey or an authenticator app from Security, and keep your recovery codes somewhere safe and offline.`, {
      heading: "Welcome to Recievr",
      body: [live ? "Your **live** account is open. Send your business details from the dashboard; once we've checked them you can take real payments." : "Your account is open in **test mode**.", "For extra protection, add a passkey or an authenticator app from Security, and keep your recovery codes somewhere safe and offline."],
      action: { label: "Open your dashboard", url: `${this.rp.origin}/` },
    });
    return { token: await this.startSession(account, "full"), account, org, recoveryCodes: codes.shown };
  }

  /* ----- passkeys ----- */

  private async newFlow(f: Flow): Promise<string> {
    const id = randomUUID();
    await this.store.kvPut(`flow:${id}`, f, this.now() + LIMITS.flowMs);
    return id;
  }
  private async takeFlow(id: unknown, purpose: Flow["purpose"]): Promise<Flow | null> {
    if (typeof id !== "string" || id.length > 40) return null;
    const f = await this.store.kvTake<Flow>(`flow:${id}`, this.now());
    return f && f.purpose === purpose ? f : null;
  }

  private async verifyRegistration(challenge: string, response: RegistrationResponseJSON, name: unknown): Promise<Passkey | null> {
    try {
      const v = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: this.rp.origin, expectedRPID: this.rp.rpID, requireUserVerification: true });
      if (!v.verified || !v.registrationInfo.userVerified) return null;
      const c = v.registrationInfo.credential;
      return {
        id: c.id,
        publicKey: Buffer.from(c.publicKey).toString("base64url"),
        counter: c.counter,
        ...(c.transports?.length ? { transports: c.transports as string[] } : {}),
        name: String(name ?? "").trim().slice(0, 40) || "Passkey",
        createdAt: this.iso(),
        lastUsedAt: null,
        backedUp: v.registrationInfo.credentialBackedUp,
      };
    } catch {
      return null;
    }
  }

  private async verifyAssertion(a: Account, challenge: string, response: AuthenticationResponseJSON): Promise<boolean> {
    const pk = typeof response?.id === "string" ? a.passkeys.find((p) => p.id === response.id) : undefined;
    if (!pk) return false;
    try {
      const v = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.rp.origin,
        expectedRPID: this.rp.rpID,
        requireUserVerification: true,
        credential: { id: pk.id, publicKey: Buffer.from(pk.publicKey, "base64url"), counter: pk.counter, ...(pk.transports ? { transports: pk.transports } : {}) },
      });
      if (!v.verified || !v.authenticationInfo.userVerified) return false;
      const n = v.authenticationInfo.newCounter;
      if ((n > 0 || pk.counter > 0) && n <= pk.counter) return false; // a copied authenticator
      const fresh = (await this.store.byId(a.id)) ?? a;
      await this.store.put({ ...fresh, passkeys: fresh.passkeys.map((p) => (p.id === pk.id ? { ...p, counter: n, lastUsedAt: this.iso() } : p)) });
      return true;
    } catch {
      return false;
    }
  }

  /* ----- sign-in ----- */

  /** Looks the same for an address with no account (a stable made-up passkey id), so the form can't find accounts. */
  async loginOptions(ip: string, emailIn: unknown): Promise<{ flow: string; options: PublicKeyCredentialRequestOptionsJSON } | No> {
    const g = await this.gate(ip);
    if (g) return g;
    const email = normalizeEmail(String(emailIn ?? ""));
    const a = validEmail(email) ? await this.store.byEmail(email) : null;
    // Every address gets the same answer shape: ten ids, every transport, in an
    // order that only the server can work out. Real ids are mixed with stand-ins
    // derived from the address, so the list neither says whether an account
    // exists nor how many passkeys it has, and asking twice gives the same list.
    const mac = (x: string) => createHmac("sha256", this.decoyKey).update(x).digest();
    const ids = (a?.passkeys ?? []).map((p) => p.id);
    for (let i = 0; ids.length < LIMITS.maxPasskeys; i++) {
      const d = mac(`decoy:${email}:${i}`);
      const len = [16, 20, 32, 48, 64][d[0]! % 5]!;
      ids.push(Buffer.concat([d, mac(`decoy2:${email}:${i}`)]).subarray(0, len).toString("base64url"));
    }
    const allow = ids
      .map((id) => ({ id, transports: ["internal", "hybrid", "usb", "nfc", "ble"] as Transports, k: mac(`order:${email}:${id}`).toString("hex") }))
      .sort((x, y) => (x.k < y.k ? -1 : 1))
      .map(({ id, transports }) => ({ id, transports }));
    const options = await generateAuthenticationOptions({ rpID: this.rp.rpID, allowCredentials: allow, userVerification: "required", timeout: 120_000 });
    return { flow: await this.newFlow({ challenge: options.challenge, purpose: "login", accountId: a?.id ?? null }), options };
  }

  async loginFinish(ip: string, flowId: unknown, response: AuthenticationResponseJSON): Promise<{ token: string; account: Account } | No> {
    const g = await this.gate(ip);
    if (g) return g;
    const f = await this.takeFlow(flowId, "login");
    const a = f?.accountId ? await this.store.byId(f.accountId) : null;
    if (!a || !f || !(await this.verifyAssertion(a, f.challenge, response))) {
      await this.guard.failed(ip);
      return no("That passkey wasn't accepted. Try again.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip);
    return this.finishSignIn(a, ip, "a passkey");
  }

  private async finishSignIn(a: Account, ip: string, how: string): Promise<{ token: string; account: Account } | No> {
    // A network this account hasn't used before: tell the person.
    const net = this.store.tag(`net:${networkOf(ip)}`);
    const fresh = (await this.store.byId(a.id)) ?? a;
    if (fresh.suspended) return SUSPENDED;
    if (!fresh.networks.includes(net)) {
      await this.store.put({ ...fresh, networks: [...fresh.networks, net].slice(-20) });
      this.tell(fresh, "New sign-in to your Recievr account", `Someone signed in to ${fresh.email} with ${how} from a network this account hasn't used before (${ip}), at ${new Date(this.now()).toUTCString()}.`);
    }
    return { token: await this.startSession(fresh, "full"), account: fresh };
  }

  /* ----- guessable codes: a limit per account, whatever network the guesses come from ----- */

  private async wrongCodes(accountId: string): Promise<number> {
    return (await this.store.kvGet<number>(`cf:${this.store.tag(accountId)}`, this.now())) ?? 0;
  }
  private async wrongCode(accountId: string) {
    await this.store.kvPut(`cf:${this.store.tag(accountId)}`, (await this.wrongCodes(accountId)) + 1, this.now() + LIMITS.wrongCodeWindowMs);
  }
  private tooManyWrong(): No {
    return no("Too many wrong codes on this account. Try again in a few hours, or reset your password.", 429, "RATE_LIMITED", LIMITS.wrongCodeWindowMs);
  }

  /* ----- sign-in without a passkey ----- */

  private async newSignIn(x: SignIn): Promise<string> {
    const id = randomUUID();
    await this.store.kvPut(`signin:${id}`, x, x.expires);
    return id;
  }

  /** Emails a sign-in code and a one-tap link for this sign-in, within the hourly limits. */
  private async mailSignIn(ip: string, a: Account, flow: string, x: SignIn): Promise<SignIn> {
    const now = this.now();
    const perEmail = await this.store.count(`n:email:${this.store.tag(a.email)}`, HOUR, now);
    const perNet = await this.store.count(`n:net:${this.store.tag(networkOf(ip))}`, HOUR, now);
    if (perEmail > LIMITS.codesPerEmailPerHour + 3 || perNet > LIMITS.codesPerNetworkPerHour) return x;
    const code = sixDigits();
    const link = token();
    await this.store.kvPut(`signin-link:${this.store.tag(link)}`, flow, x.expires);
    this.send([a.email], `Your Recievr sign-in code is ${code}`, `Your Recievr sign-in code is ${code}. Or open this link to sign in: ${this.rp.origin}/signin#link=${link}\n\nBoth work once, for 10 minutes. Nobody from Recievr will ever ask you for them.`, {
      heading: "Sign in to Recievr",
      body: ["Enter this code, or tap the button, to **finish signing in**. Both work once, for 10 minutes."],
      code,
      action: { label: "Sign in", url: `${this.rp.origin}/signin#link=${link}` },
      footnote: "Nobody from Recievr will ever ask you for this code. If you didn't try to sign in, you can ignore this email; your password, if you have one, is still needed.",
    });
    return { ...x, codeHash: this.store.tag(`signin:${flow}:${code}`) };
  }

  /** Email and password. Then an authenticator code if the account has one, otherwise an emailed code or link. */
  async signInPassword(ip: string, emailIn: unknown, password: unknown): Promise<SignInStep | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    const a = validEmail(email) ? await this.store.byEmail(email) : null;
    // Guesses at one address from many networks slow that address down, except from networks the
    // account has signed in from before: a stranger can't lock the owner out of their own sign-in.
    const known = !!a && a.networks.includes(this.store.tag(`net:${networkOf(ip)}`));
    const account = known ? undefined : `pw:${this.store.tag(email)}`;
    const g = await this.gate(ip, account);
    if (g) return g;
    // The hash always runs, so an unknown address takes as long as a wrong password.
    const right = await checkPassword(a?.password, typeof password === "string" ? password.slice(0, 128) : "");
    if (!a || !a.password || !right) {
      await this.guard.failed(ip, account);
      return no("That email and password don't match.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip, account);
    const expires = this.now() + LIMITS.signInMs;
    if (a.passkeys.length) {
      const options = await generateAuthenticationOptions({ rpID: this.rp.rpID, allowCredentials: a.passkeys.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports as Transports } : {}) })), userVerification: "required", timeout: 120_000 });
      return { flow: await this.newSignIn({ accountId: a.id, step: "passkey", codeHash: null, tries: 0, expires, challenge: options.challenge }), next: "passkey", options };
    }
    if (a.totp) return { flow: await this.newSignIn({ accountId: a.id, step: "authenticator", codeHash: null, tries: 0, expires }), next: "authenticator" };
    return this.emailStep(ip, a, expires);
  }

  private async emailStep(ip: string, a: Account, expires: number): Promise<SignInStep> {
    const x: SignIn = { accountId: a.id, step: "email", codeHash: null, tries: 0, expires };
    const flow = await this.newSignIn(x);
    await this.store.kvPut(`signin:${flow}`, await this.mailSignIn(ip, a, flow, x), expires);
    return { flow, next: "email", sent: `We emailed a sign-in code and link to ${a.email}. They work for 10 minutes.` };
  }

  /** The second step with the account's passkey. */
  async signInPasskey(ip: string, flowId: unknown, response: AuthenticationResponseJSON): Promise<{ token: string; account: Account } | No> {
    const id = typeof flowId === "string" && flowId.length <= 40 ? flowId : "";
    const g = await this.gate(ip, `signin:${id}`);
    if (g) return g;
    const x = id ? await this.store.kvTake<SignIn>(`signin:${id}`, this.now()) : null;
    const a = x?.accountId && x.step === "passkey" ? await this.store.byId(x.accountId) : null;
    if (!a || !x?.challenge || !(await this.verifyAssertion(a, x.challenge, response))) {
      await this.guard.failed(ip, `signin:${id}`);
      return no("That passkey wasn't accepted. Try again, or get an emailed link instead.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip, `signin:${id}`);
    return this.finishSignIn(a, ip, "a password and a passkey");
  }

  /** No passkey at hand: the emailed code or link instead. Only from the passkey step. */
  async signInEmailInstead(ip: string, flowId: unknown): Promise<SignInStep | No> {
    const id = typeof flowId === "string" && flowId.length <= 40 ? flowId : "";
    const g = await this.gate(ip);
    if (g) return g;
    const x = id ? await this.store.kvTake<SignIn>(`signin:${id}`, this.now()) : null;
    const a = x?.accountId && x.step === "passkey" ? await this.store.byId(x.accountId) : null;
    if (!a || !x) return no("This sign-in has expired. Start again.", 401, "UNAUTHORIZED");
    return this.emailStep(ip, a, x.expires);
  }

  /** The emailed code, or an authenticator code (or a recovery code in its place). */
  async signInCode(ip: string, flowId: unknown, codeIn: unknown): Promise<{ token: string; account: Account } | No> {
    const id = typeof flowId === "string" && flowId.length <= 40 ? flowId : "";
    const account = `signin:${id}`;
    const g = await this.gate(ip, account);
    if (g) return g;
    const x = id ? await this.store.kvTake<SignIn>(`signin:${id}`, this.now()) : null;
    if (!x) return no("This sign-in has expired. Start again.", 401, "UNAUTHORIZED");
    const a = x.accountId ? await this.store.byId(x.accountId) : null;
    if (a && (await this.wrongCodes(a.id)) >= LIMITS.wrongCodesPerAccount) return this.tooManyWrong();
    const code = String(codeIn ?? "").replace(/\s/g, "");
    let right = false;
    let used: Partial<Account> = {};
    if (a && x.step === "email") right = !!x.codeHash && /^\d{6}$/.test(code) && same(x.codeHash, this.store.tag(`signin:${id}:${code}`));
    else if (a && x.step === "authenticator" && a.totp) {
      const step = matchTotp(unbase32(a.totp.secret), code, this.now());
      if (step !== null && step > a.totp.lastStep) {
        right = true;
        used = { totp: { ...a.totp, lastStep: step } };
      } else if (!/^\d{6}$/.test(code)) {
        // Lost the phone: one recovery code stands in for the authenticator, once.
        const rc = this.store.tag(`rc:${sha(cleanRecoveryCode(code))}`);
        if (a.recoveryCodes.some((h) => same(h, rc))) {
          right = true;
          used = { recoveryCodes: a.recoveryCodes.filter((h) => h !== rc) };
          this.tell(a, "A recovery code was used to sign in", `A recovery code was used in place of the authenticator app to sign in to ${a.email} from ${ip}. ${a.recoveryCodes.length - 1} recovery codes are left.`);
        }
      }
    }
    if (!a || !right) {
      await this.guard.failed(ip, account);
      if (a) await this.wrongCode(a.id);
      if (x.tries + 1 < LIMITS.codeTries) await this.store.kvPut(`signin:${id}`, { ...x, tries: x.tries + 1 }, x.expires);
      return no(x.step === "email" ? "That code isn't right, or it has expired. Check the newest email." : "That code isn't right. Check the time on your phone, or use a recovery code.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip, account);
    if (Object.keys(used).length) await this.store.put({ ...((await this.store.byId(a.id)) ?? a), ...used });
    return this.afterStep(ip, a, x);
  }

  /** The link from the email: the same as typing its code. */
  async signInLink(ip: string, linkIn: unknown): Promise<{ token: string; account: Account } | No> {
    const g = await this.gate(ip);
    if (g) return g;
    const link = typeof linkIn === "string" && linkIn.length <= 64 ? linkIn : "";
    const flow = link ? await this.store.kvTake<string>(`signin-link:${this.store.tag(link)}`, this.now()) : null;
    const x = flow ? await this.store.kvTake<SignIn>(`signin:${flow}`, this.now()) : null;
    const a = x?.accountId && x.step === "email" ? await this.store.byId(x.accountId) : null;
    if (!a || !x) {
      await this.guard.failed(ip);
      return no("This link has expired or was already used. Sign in again to get a new one.", 401, "UNAUTHORIZED");
    }
    return this.afterStep(ip, a, x);
  }

  private async afterStep(ip: string, a: Account, x: SignIn): Promise<{ token: string; account: Account } | No> {
    return this.finishSignIn(a, ip, x.step === "authenticator" ? "a password and authenticator app" : "a password and an emailed code");
  }

  /* ----- forgotten password ----- */

  async resetCode(ip: string, emailIn: unknown): Promise<{ sent: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    if (!validEmail(email)) return no("That isn't an email address.");
    const g = await this.gate(ip);
    if (g) return g;
    const a = await this.store.byEmail(email);
    if (a?.password) await this.sendCode(ip, email, "reset");
    return { sent: "If that address has a password, a code is on its way. It works for 10 minutes." };
  }

  /**
   * The emailed code (and the authenticator, if added) set a new password.
   * Every session ends, and keys, addresses and payouts lock for 24 hours.
   */
  async resetPassword(ip: string, emailIn: unknown, code: unknown, password: unknown, authCode?: unknown): Promise<{ ok: true; lockedUntil: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    const account = `reset:${this.store.tag(email)}`;
    const g = await this.gate(ip, account);
    if (g) return g;
    const p = passwordProblem(password, email);
    if (p) return no(p);
    const a = validEmail(email) ? await this.store.byEmail(email) : null;
    const codeOk = validEmail(email) ? await this.checkCode(email, "reset", String(code ?? "")) : false;
    if (a?.totp && (await this.wrongCodes(a.id)) >= LIMITS.wrongCodesPerAccount) return this.tooManyWrong();
    const step = a?.totp ? matchTotp(unbase32(a.totp.secret), String(authCode ?? ""), this.now()) : null;
    const authOk = !a?.totp || (step !== null && step > a.totp.lastStep);
    if (!a || !a.password || !codeOk || !authOk) {
      await this.guard.failed(ip, account);
      // Only a wrong authenticator code after a right emailed one counts: nobody without the inbox can lock this.
      if (a && codeOk) await this.wrongCode(a.id);
      return no(a?.totp && codeOk ? "Enter the code from your authenticator app too." : "That code isn't right, or it has expired.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip, account);
    const lockedUntil = new Date(this.now() + LIMITS.holdAfterResetMs).toISOString();
    await this.store.put({ ...a, password: await hashPassword(password as string), holdUntil: lockedUntil, ...(a.totp && step !== null ? { totp: { ...a.totp, lastStep: step } } : {}) });
    await this.store.dropSessionsOf(a.id);
    await this.store.audit({ at: this.iso(), action: "password reset", by: a.id, ip });
    this.tell(a, "Your Recievr password was reset", `The password for ${a.email} was reset from ${ip}. Everyone was signed out, and keys, addresses and payouts are paused for 24 hours as a precaution.`);
    return { ok: true, lockedUntil };
  }

  /* ----- test mode, inside the live dashboard ----- */

  /**
   * Test server only. The live server has already checked who the person is;
   * this finds (or opens) their test account and test organisation and gives a
   * session for this one request. Nothing flows the other way: the test side
   * holds no way into the live one.
   */
  async linkedSession(emailIn: unknown, liveId: unknown, orgNameIn: unknown): Promise<{ token: string } | No> {
    if (this.mode !== "test") return no("not found", 404, "NOT_FOUND");
    const email = normalizeEmail(String(emailIn ?? ""));
    if (!validEmail(email) || typeof liveId !== "string" || !/^acct_[a-f0-9]{18}$/.test(liveId)) return no("Check the request.");
    let a = await this.store.byEmail(email);
    if (!a) {
      const fresh: Account = { id: `acct_${randomBytes(9).toString("hex")}`, email, userHandle: token(), passkeys: [], recoveryCodes: [], recoveryContact: null, recovery: null, networks: [], createdAt: this.iso(), password: null, totp: null, holdUntil: null, linkedLive: liveId };
      try {
        await this.store.insert(fresh);
        a = fresh;
      } catch {
        a = await this.store.byEmail(email);
      }
      if (!a) return no("Try again.", 409, "CONFLICT");
    }
    if (a.linkedLive !== liveId) {
      a = { ...a, linkedLive: liveId };
      await this.store.put(a);
    }
    if (!(await this.store.membershipsOf(a.id)).length) {
      const name = cleanOrgName(orgNameIn) || "My business";
      const org: Org = { id: `org_${randomBytes(9).toString("hex")}`, name, mode: "test", projects: [], createdAt: this.iso() };
      await this.store.putOrg(org);
      await this.store.putMember({ orgId: org.id, accountId: a.id, role: "owner", addedAt: this.iso(), addedBy: null });
      await this.store.audit({ at: this.iso(), action: "test mode opened from the live dashboard", by: a.id, org: org.id, ip: "live" });
    }
    return { token: await this.startSession(a, "full") };
  }

  async endSession(t: string) {
    await this.store.dropSession(this.store.tag(`s:${t}`));
  }

  /* ----- sessions ----- */

  private async startSession(a: Account, kind: AppSession["kind"]): Promise<string> {
    const t = token();
    const now = this.now();
    await this.store.putSession(this.store.tag(`s:${t}`), { accountId: a.id, kind, created: now, seen: now });
    return t;
  }

  async session(t: string | undefined): Promise<AppSession | null> {
    if (!t || t.length > 100) return null;
    const k = this.store.tag(`s:${t}`);
    const s = await this.store.session(k);
    const now = this.now();
    if (!s) return null;
    if (now - s.seen > LIMITS.idleMs || now - s.created > (s.kind === "recovery" ? LIMITS.recoverySessionMs : LIMITS.maxMs)) {
      await this.store.dropSession(k);
      return null;
    }
    // Write the time seen at most once a minute, to keep every request from being a write.
    // What an open page asks for by itself isn't someone being there.
    if (now - s.seen > MIN && !nobodyThere.getStore()) await this.store.putSession(k, { ...s, seen: now });
    return s;
  }

  async signOut(t: string | undefined) {
    if (t && t.length <= 100) await this.store.dropSession(this.store.tag(`s:${t}`));
  }

  /** Ends every session of this account, this one included. */
  async signOutEverywhere(t: string | undefined): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s) return no("Sign in again.", 401, "UNAUTHORIZED");
    await this.store.dropSessionsOf(s.accountId);
    return { ok: true };
  }

  /* ----- a fresh passkey touch ----- */

  /** The ways this person can confirm it's them right now, with passkey options when they have one. */
  async stepUpOptions(t: string | undefined): Promise<{ methods: StepUpMethod[]; flow?: string; options?: PublicKeyCredentialRequestOptionsJSON } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    const methods: StepUpMethod[] = [...(a.passkeys.length ? ["passkey" as const] : []), ...(a.totp ? ["authenticator" as const] : []), "email"];
    if (!a.passkeys.length) return { methods };
    const options = await generateAuthenticationOptions({ rpID: this.rp.rpID, allowCredentials: a.passkeys.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports } : {}) })), userVerification: "required", timeout: 120_000 });
    return { methods, flow: await this.newFlow({ challenge: options.challenge, purpose: "step-up", accountId: a.id, session: this.store.tag(`s:${t}`) }), options };
  }

  async stepUpFinish(t: string | undefined, flowId: unknown, response: AuthenticationResponseJSON): Promise<{ proof: string } | No> {
    const s = await this.session(t);
    const f = await this.takeFlow(flowId, "step-up");
    if (!s || !f || f.session !== this.store.tag(`s:${t}`)) return no("Start again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a || !(await this.verifyAssertion(a, f.challenge, response))) return no("That passkey wasn't accepted.", 401, "UNAUTHORIZED");
    return { proof: await this.newProof(t!) };
  }

  /** Emails a code to confirm a change. */
  async stepUpEmail(t: string | undefined): Promise<{ sent: string } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    const now = this.now();
    if ((await this.store.count(`n:confirm:${this.store.tag(a.id)}`, HOUR, now)) > 10) return no("Too many codes this hour. Try again later.", 429, "RATE_LIMITED");
    const code = sixDigits();
    await this.store.kvPut(`confirm:${this.store.tag(`s:${t}`)}`, { hash: this.store.tag(`confirm:${t}:${code}`), tries: 0, expires: now + LIMITS.codeMs } satisfies Code, now + LIMITS.codeMs);
    this.send([a.email], `Your Recievr confirmation code is ${code}`, `Your Recievr confirmation code is ${code}. It confirms a change in your dashboard and works for 10 minutes. Nobody from Recievr will ever ask you for it.`, {
      heading: "Confirm a change",
      body: ["Enter this code in your dashboard to **confirm the change you just asked for**. It works for 10 minutes."],
      code,
      footnote: "Nobody from Recievr will ever ask you for this code. If you didn't ask for it, change your password and sign out everywhere from Security.",
    });
    return { sent: `We emailed a code to ${a.email}.` };
  }

  /** An authenticator code or the emailed code, for a proof. */
  async stepUpCode(t: string | undefined, method: unknown, codeIn: unknown): Promise<{ proof: string } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    const code = String(codeIn ?? "").replace(/\s/g, "");
    if (await this.wrongCodes(a.id) >= LIMITS.wrongCodesPerAccount) return this.tooManyWrong();
    if (method === "authenticator" && a.totp) {
      const step = matchTotp(unbase32(a.totp.secret), code, this.now());
      if (step === null || step <= a.totp.lastStep) {
        await this.wrongCode(a.id);
        return no("That code isn't right. Check the time on your phone.", 401, "UNAUTHORIZED");
      }
      await this.store.put({ ...a, totp: { ...a.totp, lastStep: step } });
      return { proof: await this.newProof(t!) };
    }
    if (method === "email") {
      const k = `confirm:${this.store.tag(`s:${t}`)}`;
      const c = await this.store.kvTake<Code>(k, this.now());
      const ok = !!c && /^\d{6}$/.test(code) && same(c.hash, this.store.tag(`confirm:${t}:${code}`));
      if (!ok) {
        await this.wrongCode(a.id);
        if (c && c.tries + 1 < LIMITS.codeTries) await this.store.kvPut(k, { ...c, tries: c.tries + 1 }, c.expires);
        return no("That code isn't right, or it has expired.", 401, "UNAUTHORIZED");
      }
      return { proof: await this.newProof(t!) };
    }
    return no("Pick a way to confirm.");
  }

  private async newProof(t: string): Promise<string> {
    const proof = randomBytes(24).toString("base64url");
    await this.store.kvPut(`proof:${this.store.tag(proof)}`, { session: this.store.tag(`s:${t}`) }, this.now() + LIMITS.proofMs);
    return proof;
  }

  /* ----- password and authenticator app ----- */

  /** Sets or changes the password (a confirmed change). null removes it: sign-in is then by emailed link or passkey. */
  async setPassword(ip: string, t: string | undefined, proof: unknown, password: unknown): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (password !== null) {
      const p = passwordProblem(password, a.email);
      if (p) return no(p);
    } else if (!a.passkeys.length) return no("Add a passkey before removing your password.");
    if (!(await this.useProof(t, proof))) return no("Confirm it's you first.", 403, "STEP_UP_REQUIRED");
    await this.store.put({ ...((await this.store.byId(a.id)) ?? a), password: password === null ? null : await hashPassword(password as string) });
    await this.store.dropSessionsOf(a.id, this.store.tag(`s:${t}`));
    await this.store.audit({ at: this.iso(), action: password === null ? "password removed" : a.password ? "password changed" : "password added", by: a.id, ip });
    this.tell(a, password === null ? "Your Recievr password was removed" : "Your Recievr password was set", `${password === null ? "The password was removed from" : "A new password was set for"} ${a.email} from ${ip}. Other sessions were signed out.`);
    return { ok: true };
  }

  /** Step 1 of adding an authenticator app: a secret to scan. Nothing changes until a code from it checks out. */
  async totpStart(t: string | undefined, proof: unknown): Promise<{ secret: string; otpauth: string } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (!(await this.useProof(t, proof))) return no("Confirm it's you first.", 403, "STEP_UP_REQUIRED");
    const secret = base32(randomBytes(20));
    await this.store.kvPut(`totp-new:${this.store.tag(`s:${t}`)}`, secret, this.now() + LIMITS.codeMs);
    const label = encodeURIComponent(`Recievr:${a.email}`);
    return { secret, otpauth: `otpauth://totp/${label}?secret=${secret}&issuer=Recievr&algorithm=SHA1&digits=6&period=30` };
  }

  async totpFinish(ip: string, t: string | undefined, codeIn: unknown): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    const k = `totp-new:${this.store.tag(`s:${t}`)}`;
    const secret = await this.store.kvGet<string>(k, this.now());
    if (!a || !secret) return no("Start again.", 401, "UNAUTHORIZED");
    const step = matchTotp(unbase32(secret), String(codeIn ?? "").replace(/\s/g, ""), this.now());
    if (step === null) return no("That code isn't right. Check the time on your phone and try the newest code.");
    await this.store.kvDel(k);
    await this.store.put({ ...a, totp: { secret, lastStep: step, addedAt: this.iso() } });
    await this.store.audit({ at: this.iso(), action: "authenticator app added", by: a.id, ip });
    this.tell(a, "An authenticator app was added to your Recievr account", `An authenticator app was added to ${a.email} from ${ip}. Signing in now needs a code from it.`);
    return { ok: true };
  }

  async totpRemove(ip: string, t: string | undefined, proof: unknown): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    if (!(await this.useProof(t, proof))) return no("Confirm it's you first.", 403, "STEP_UP_REQUIRED");
    const a = await this.store.byId(s.accountId);
    if (!a?.totp) return no("There's no authenticator app on this account.", 404, "NOT_FOUND");
    await this.store.put({ ...a, totp: null });
    await this.store.audit({ at: this.iso(), action: "authenticator app removed", by: a.id, ip });
    this.tell(a, "An authenticator app was removed from your Recievr account", `The authenticator app was removed from ${a.email} from ${ip}.`);
    return { ok: true };
  }

  /** True once per proof, only for the session that earned it, within two minutes. */
  async useProof(t: string | undefined, proof: unknown): Promise<boolean> {
    if (!t || typeof proof !== "string" || proof.length > 64) return false;
    const p = await this.store.kvTake<{ session: string }>(`proof:${this.store.tag(proof)}`, this.now());
    return !!p && p.session === this.store.tag(`s:${t}`);
  }

  /* ----- who may do what ----- */

  /**
   * The gate for every organisation request: a session, membership, the role,
   * and for sensitive actions a fresh passkey touch and no recovery under way.
   * Someone who isn't a member is told the organisation doesn't exist.
   */
  async authorize(t: string | undefined, orgId: string, action: Action, proof?: unknown): Promise<{ account: Account; member: Member; org: Org } | No> {
    const s = await this.session(t);
    if (!s) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (s.kind !== "full") return no("Add a passkey first, then sign in with it.", 403, "FORBIDDEN");
    const [a, m, o] = await Promise.all([this.store.byId(s.accountId), this.store.member(orgId, s.accountId), this.store.org(orgId)]);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (a.suspended) return SUSPENDED;
    if (!m || !o) return no("not found", 404, "NOT_FOUND");
    if (!can(m.role, action)) return no("Your role can't do that. Ask an owner or admin.", 403, "FORBIDDEN");
    // The second pair of eyes on a payout can't be an account added a moment ago,
    // or anyone who took over an admin could invite themselves a second account and approve their own payouts.
    // The person who created the organisation is exempt: nobody added them.
    if (action === "payouts.approve" && m.addedBy !== null && this.now() - Date.parse(m.roleSince ?? m.addedAt) < LIMITS.approverWaitMs) {
      return no("New team members, and people whose role just changed, can approve payouts after their first day.", 403, "FORBIDDEN");
    }
    if (this.mode === "live" && NEEDS_APPROVAL.has(action) && o.review?.status === "declined") {
      return no("We couldn't approve your business, so live payments are off. Change your details and send them again from Business.", 403, "REVIEW_DECLINED");
    }
    // Test mode opened from the live dashboard: test coins only, and the person already signed in on live.
    if (SENSITIVE.has(action) && !(this.mode === "test" && a.linkedLive)) {
      if (a.recovery) return no("A recovery is under way on your account, so keys, addresses and payouts are locked until it ends. If you didn't start it, cancel it from the email we sent or from Security.", 403, "RECOVERY_PENDING");
      if (a.holdUntil && Date.parse(a.holdUntil) > this.now()) return no(`Your password was reset, so keys, addresses and payouts are locked until ${new Date(a.holdUntil).toUTCString()}. This keeps your money safe if someone else reset it.`, 403, "SECURITY_HOLD");
      if (!(await this.useProof(t, proof))) return no("Confirm it's you first.", 403, "STEP_UP_REQUIRED");
    }
    return { account: a, member: m, org: o };
  }

  /** The signed-in person, their organisations and their role in each. */
  async me(t: string | undefined): Promise<{ account: Account; session: AppSession; orgs: { org: Org; role: Role }[] } | No> {
    const s = await this.session(t);
    const a = s ? await this.store.byId(s.accountId) : null;
    if (!s || !a) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (a.suspended) return SUSPENDED;
    const ms = await this.store.membershipsOf(a.id);
    const orgs = (await Promise.all(ms.map(async (m) => ({ org: await this.store.org(m.orgId), role: m.role })))).filter((x): x is { org: Org; role: Role } => !!x.org);
    return { account: a, session: s, orgs };
  }

  /* ----- more passkeys ----- */

  /** A full session needs a passkey touch; a recovery session doesn't, because adding a passkey is all it can do. */
  async addPasskeyOptions(t: string | undefined, proof: unknown): Promise<{ flow: string; options: PublicKeyCredentialCreationOptionsJSON } | No> {
    const s = await this.session(t);
    if (!s) return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (s.kind === "full" && !(await this.useProof(t, proof))) return no("Confirm it's you first.", 403, "STEP_UP_REQUIRED");
    if (a.passkeys.length >= LIMITS.maxPasskeys) return no("This account has the most passkeys it can hold. Remove one first.");
    const options = await generateRegistrationOptions({
      rpName: this.rp.rpName,
      rpID: this.rp.rpID,
      userName: a.email,
      userDisplayName: a.email,
      userID: Buffer.from(a.userHandle, "base64url"),
      attestationType: "none",
      excludeCredentials: a.passkeys.map((p) => ({ id: p.id, ...(p.transports ? { transports: p.transports } : {}) })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      timeout: 180_000,
    });
    return { flow: await this.newFlow({ challenge: options.challenge, purpose: "add-passkey", accountId: a.id, session: this.store.tag(`s:${t}`) }), options };
  }

  async addPasskeyFinish(ip: string, t: string | undefined, flowId: unknown, response: RegistrationResponseJSON, name: unknown): Promise<{ passkey: Passkey; endedRecovery: boolean } | No> {
    const s = await this.session(t);
    const f = await this.takeFlow(flowId, "add-passkey");
    if (!s || !f || f.session !== this.store.tag(`s:${t}`) || f.accountId !== s.accountId) return no("Start again.", 401, "UNAUTHORIZED");
    const pk = await this.verifyRegistration(f.challenge, response, name);
    const a = await this.store.byId(s.accountId);
    if (!a || !pk || a.passkeys.some((p) => p.id === pk.id)) return no("That passkey couldn't be saved. Try again.");
    if (s.kind === "recovery") {
      // Recovery ends here: the new passkey, the waiting recovery cleared, every session out.
      await this.store.put({ ...a, passkeys: [...a.passkeys, pk], recovery: null });
      await this.store.dropSessionsOf(a.id);
      this.tell(a, "Your Recievr account was recovered", `A passkey named "${pk.name}" was added to ${a.email} after the 72-hour recovery wait, from ${ip}. Every session was signed out.`);
      return { passkey: pk, endedRecovery: true };
    }
    await this.store.put({ ...a, passkeys: [...a.passkeys, pk] });
    this.tell(a, "A passkey was added to your Recievr account", `A passkey named "${pk.name}" was added to ${a.email} from ${ip}.`);
    return { passkey: pk, endedRecovery: false };
  }

  async removePasskey(t: string | undefined, proof: unknown, id: unknown): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    if (!(await this.useProof(t, proof))) return no("Confirm it's you first.", 403, "STEP_UP_REQUIRED");
    const a = await this.store.byId(s.accountId);
    if (!a || !a.passkeys.some((p) => p.id === id)) return no("That passkey isn't on this account.", 404, "NOT_FOUND");
    if (a.passkeys.length <= 1 && !a.password) return no("Add a password or another passkey before removing your last one.");
    await this.store.put({ ...a, passkeys: a.passkeys.filter((p) => p.id !== id) });
    await this.store.dropSessionsOf(a.id, this.store.tag(`s:${t}`));
    this.tell(a, "A passkey was removed from your Recievr account", `A passkey was removed from ${a.email}. Other sessions were signed out.`);
    return { ok: true };
  }

  async newRecoveryCodes(t: string | undefined, proof: unknown): Promise<{ codes: string[] } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    if (!(await this.useProof(t, proof))) return no("Confirm it's you first.", 403, "STEP_UP_REQUIRED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    const c = recoveryCodes();
    await this.store.put({ ...a, recoveryCodes: c.stored.map((h) => this.store.tag(`rc:${h}`)) });
    this.tell(a, "New Recievr recovery codes", `New recovery codes were made for ${a.email}. The old ones no longer work.`);
    return { codes: c.shown };
  }

  async setRecoveryContact(t: string | undefined, proof: unknown, emailIn: unknown): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const next = emailIn === null || String(emailIn ?? "").trim() === "" ? null : normalizeEmail(String(emailIn));
    if (next !== null && !validEmail(next)) return no("That isn't an email address.");
    if (!(await this.useProof(t, proof))) return no("Confirm it's you first.", 403, "STEP_UP_REQUIRED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    if (next === a.email) return no("Use a different address from the one you sign in with.");
    await this.store.put({ ...a, recoveryContact: next });
    // The old contact hears too, so a quiet swap can't go unnoticed.
    this.tell({ ...a, recoveryContact: next }, "Your Recievr recovery contact changed", `The recovery contact for ${a.email} changed from ${a.recoveryContact ?? "none"} to ${next ?? "none"}.`, [a.recoveryContact]);
    return { ok: true };
  }

  /* ----- recovery: lost every passkey ----- */

  /** Sends an email code for recovery. The same answer whether or not there's an account. */
  async recoverCode(ip: string, emailIn: unknown): Promise<{ sent: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    if (!validEmail(email)) return no("That isn't an email address.");
    const g = await this.gate(ip);
    if (g) return g;
    const a = await this.store.byEmail(email);
    if (a && !a.recovery) await this.sendCode(ip, email, "recover");
    return { sent: "If that address has an account, a code is on its way. It works for 10 minutes." };
  }

  /**
   * A recovery code and the email code start a 72-hour wait. Both addresses
   * hear at once, with a way to cancel. The person keeps the resume token to
   * finish after the wait.
   */
  async recoverStart(ip: string, emailIn: unknown, code: unknown, recoveryCode: unknown): Promise<{ resume: string; readyAt: string } | No> {
    const email = normalizeEmail(String(emailIn ?? ""));
    const account = `recover:${this.store.tag(email)}`;
    const g = await this.gate(ip, account);
    if (g) return g;
    const a = validEmail(email) ? await this.store.byEmail(email) : null;
    const rc = this.store.tag(`rc:${sha(cleanRecoveryCode(String(recoveryCode ?? "")))}`);
    const rcOk = !!a && a.recoveryCodes.some((h) => same(h, rc));
    // Check the email code whatever happens, so every wrong try uses one up.
    const codeOk = validEmail(email) ? await this.checkCode(email, "recover", String(code ?? "")) : false;
    if (!a || a.recovery || !rcOk || !codeOk) {
      await this.guard.failed(ip, account);
      return no("Those codes don't match.", 401, "UNAUTHORIZED");
    }
    await this.guard.succeeded(ip, account);
    const resume = token();
    const cancel = token();
    const readyAt = new Date(this.now() + LIMITS.recoveryWaitMs).toISOString();
    await this.store.put({ ...a, recoveryCodes: a.recoveryCodes.filter((h) => h !== rc), recovery: { startedAt: this.iso(), readyAt, tokenHash: this.store.tag(`resume:${resume}`), cancelHash: this.store.tag(`cancel:${cancel}`), ip } });
    // Each token points at its account only through a keyed hash.
    const keep = Date.parse(readyAt) + 7 * 24 * HOUR;
    await this.store.kvPut(`resume:${this.store.tag(`resume:${resume}`)}`, a.id, keep);
    await this.store.kvPut(`cancel:${this.store.tag(`cancel:${cancel}`)}`, a.id, keep);
    await this.store.audit({ at: this.iso(), action: "recovery started", by: a.id, ip });
    this.tell(
      a,
      "Someone started recovering your Recievr account",
      `Someone used a recovery code and an email code for ${a.email} from ${ip}. In 72 hours (${new Date(readyAt).toUTCString()}) they can add a passkey to the account. Until then keys, addresses and payouts are locked.\n\nIf this wasn't you, cancel it now: ${this.rp.origin}/recover/cancel#${cancel}`,
      [],
      {
        heading: "Account recovery started",
        body: [
          `Someone used a recovery code and an email code for **${a.email}** from ${ip}.`,
          `In 72 hours (${new Date(readyAt).toUTCString()}) they can add a passkey to the account. Until then keys, addresses and payouts are locked.`,
        ],
        action: { label: "Cancel this recovery", url: `${this.rp.origin}/recover/cancel#${cancel}` },
        footnote: "If this wasn't you, cancel it now with the button above. If it was you, there's nothing to do but wait.",
      },
    );
    return { resume, readyAt };
  }

  /** After the wait: a session that can add a passkey and nothing else. */
  async recoverFinish(ip: string, resumeIn: unknown): Promise<{ token: string } | No> {
    const g = await this.gate(ip);
    if (g) return g;
    const resume = typeof resumeIn === "string" && resumeIn.length <= 64 ? resumeIn : "";
    const want = this.store.tag(`resume:${resume}`);
    const id = resume ? await this.store.kvGet<string>(`resume:${want}`, this.now()) : null;
    const found = id ? await this.store.byId(id) : null;
    const a = found?.recovery && same(found.recovery.tokenHash, want) ? found : null;
    if (!a || !a.recovery) {
      await this.guard.failed(ip);
      return no("This recovery was cancelled or isn't known.", 401, "UNAUTHORIZED");
    }
    if (Date.parse(a.recovery.readyAt) > this.now()) return no(`This recovery opens ${new Date(a.recovery.readyAt).toUTCString()}.`, 403, "RECOVERY_WAITING");
    return { token: await this.startSession(a, "recovery") };
  }

  /** From the link in the email: no sign-in needed, the link is the proof. */
  async recoverCancel(ip: string, cancelIn: unknown): Promise<{ ok: true } | No> {
    const g = await this.gate(ip);
    if (g) return g;
    const c = typeof cancelIn === "string" && cancelIn.length <= 64 ? cancelIn : "";
    const want = this.store.tag(`cancel:${c}`);
    const id = c ? await this.store.kvGet<string>(`cancel:${want}`, this.now()) : null;
    const found = id ? await this.store.byId(id) : null;
    const a = found?.recovery && same(found.recovery.cancelHash, want) ? found : null;
    if (!a) {
      await this.guard.failed(ip);
      return no("This link has already been used or the recovery is over.", 404, "NOT_FOUND");
    }
    return this.endRecovery(a, ip);
  }

  /** Signed in with a passkey: the real owner can cancel a recovery from Security. */
  async cancelRecovery(ip: string, t: string | undefined): Promise<{ ok: true } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a?.recovery) return no("There's no recovery under way.", 404, "NOT_FOUND");
    return this.endRecovery(a, ip);
  }

  private async endRecovery(a: Account, ip: string): Promise<{ ok: true }> {
    await this.store.put({ ...a, recovery: null });
    // Any recovery session that was opened ends too.
    await this.store.dropSessionsOf(a.id);
    await this.store.audit({ at: this.iso(), action: "recovery cancelled", by: a.id, ip });
    this.tell(a, "Recovery of your Recievr account was cancelled", `The recovery started for ${a.email} was cancelled from ${ip}. Make new recovery codes in Security: the one used is gone.`);
    return { ok: true };
  }

  /* ----- members ----- */

  async invite(ip: string, t: string | undefined, orgId: string, proof: unknown, emailIn: unknown, role: unknown): Promise<{ invited: string; expiresAt: string } | No> {
    const ok = await this.authorize(t, orgId, "members.manage", proof);
    if (isNo(ok)) return ok;
    const email = normalizeEmail(String(emailIn ?? ""));
    if (!validEmail(email)) return no("That isn't an email address.");
    if (!ROLES.includes(role as Role)) return no("Pick a role.");
    if (role === "owner" && ok.member.role !== "owner") return no("Only an owner can invite another owner.", 403, "FORBIDDEN");
    const n = await this.store.count(`n:invite:${orgId}`, 24 * HOUR, this.now());
    if (n > 20) return no("That's a lot of invitations for one day. Try again tomorrow.", 429, "RATE_LIMITED");
    const t2 = token();
    const expiresAt = new Date(this.now() + LIMITS.inviteMs).toISOString();
    await this.store.putInvite({ id: `inv_${randomBytes(8).toString("hex")}`, orgId, email, role: role as Role, tokenHash: this.store.tag(`invite:${t2}`), expiresAt, by: ok.account.id });
    await this.store.audit({ at: this.iso(), action: "member invited", by: ok.account.id, org: orgId, detail: `${email} as ${role}`, ip });
    this.send([email], `You're invited to join a team on Recievr`, `${ok.account.email} invited you to the team "${ok.org.name}" on Recievr as ${role}. Sign in or sign up with this address, then open this link within 7 days:\n\n${this.rp.origin}/invite#${t2}`, {
      heading: "You're invited to a team",
      body: [`**${ok.account.email}** invited you to join **${ok.org.name}** on Recievr as ${role}.`, "Sign in or sign up with this address, then accept within 7 days."],
      action: { label: "Accept invitation", url: `${this.rp.origin}/invite#${t2}` },
      footnote: "If you weren't expecting this, you can ignore this email.",
    });
    return { invited: email, expiresAt };
  }

  /**
   * Joining needs a signed-in account with the invited address. The link alone
   * gets nobody in, and it can't be used by a different account.
   */
  async acceptInvite(ip: string, t: string | undefined, inviteToken: unknown): Promise<{ org: Org; role: Role } | No> {
    const s = await this.session(t);
    if (!s || s.kind !== "full") return no("Sign in again.", 401, "UNAUTHORIZED");
    const a = await this.store.byId(s.accountId);
    if (!a) return no("Sign in again.", 401, "UNAUTHORIZED");
    const tok = typeof inviteToken === "string" && inviteToken.length <= 64 ? inviteToken : "";
    const i = tok ? await this.store.takeInvite(this.store.tag(`invite:${tok}`)) : null;
    if (!i || Date.parse(i.expiresAt) < this.now()) return no("This invitation has expired or was already used. Ask for a new one.", 404, "NOT_FOUND");
    if (i.email !== a.email) {
      await this.store.putInvite(i); // not theirs to use up
      return no("This invitation is for a different address. Sign in with the address it was sent to.", 403, "FORBIDDEN");
    }
    const org = await this.store.org(i.orgId);
    if (!org) return no("This invitation has expired or was already used. Ask for a new one.", 404, "NOT_FOUND");
    const already = await this.store.member(org.id, a.id);
    if (already) return { org, role: already.role };
    await this.store.putMember({ orgId: org.id, accountId: a.id, role: i.role, addedAt: this.iso(), addedBy: i.by });
    await this.store.audit({ at: this.iso(), action: "member joined", by: a.id, org: org.id, detail: i.role, ip });
    // Every owner and admin hears about it, so an unexpected member is noticed the same day.
    const leads = (await this.store.members(org.id)).filter((m) => (m.role === "owner" || m.role === "admin") && m.accountId !== a.id);
    const emails = (await Promise.all(leads.map((m) => this.store.byId(m.accountId)))).map((x) => x?.email ?? null);
    this.send(emails, "Someone joined your team on Recievr", `${a.email} joined the team "${org.name}" on Recievr as ${i.role}. If you don't recognise this, remove them from Team in the dashboard.`);
    return { org, role: i.role };
  }

  async setRole(ip: string, t: string | undefined, orgId: string, proof: unknown, accountId: string, role: unknown): Promise<{ ok: true } | No> {
    const ok = await this.authorize(t, orgId, "members.manage", proof);
    if (isNo(ok)) return ok;
    if (!ROLES.includes(role as Role)) return no("Pick a role.");
    const target = await this.store.member(orgId, accountId);
    if (!target) return no("not found", 404, "NOT_FOUND");
    // Only an owner can make or unmake an owner.
    if ((role === "owner" || target.role === "owner") && ok.member.role !== "owner") return no("Only an owner can change an owner.", 403, "FORBIDDEN");
    if (target.role === "owner" && role !== "owner" && (await this.store.members(orgId)).filter((m) => m.role === "owner").length <= 1) return no("Every organisation keeps at least one owner.");
    await this.store.putMember({ ...target, role: role as Role, ...(role !== target.role ? { roleSince: this.iso() } : {}) });
    await this.store.audit({ at: this.iso(), action: "role changed", by: ok.account.id, org: orgId, detail: `${accountId}: ${target.role} to ${role}`, ip });
    return { ok: true };
  }

  async removeMember(ip: string, t: string | undefined, orgId: string, proof: unknown, accountId: string): Promise<{ ok: true } | No> {
    const ok = await this.authorize(t, orgId, "members.manage", proof);
    if (isNo(ok)) return ok;
    const target = await this.store.member(orgId, accountId);
    if (!target) return no("not found", 404, "NOT_FOUND");
    if (target.role === "owner" && ok.member.role !== "owner") return no("Only an owner can remove an owner.", 403, "FORBIDDEN");
    if (target.role === "owner" && (await this.store.members(orgId)).filter((m) => m.role === "owner").length <= 1) return no("Every organisation keeps at least one owner.");
    await this.store.removeMember(orgId, accountId);
    await this.store.audit({ at: this.iso(), action: "member removed", by: ok.account.id, org: orgId, detail: `${accountId} (${target.role})`, ip });
    return { ok: true };
  }

  /* ----- going live: business details and Recievr's review ----- */

  /** Sends (or saves) the business details. Sending puts them in front of Recievr's owners; nothing changes once approved. */
  async saveBusiness(ip: string, t: string | undefined, orgId: string, proof: unknown, input: unknown, submit: boolean): Promise<{ review: Review } | No> {
    if (this.mode !== "live") return no("Business details are sent from the live dashboard.", 400);
    const ok = await this.authorize(t, orgId, "business.manage", proof);
    if (isNo(ok)) return ok;
    const business = cleanBusiness(input);
    if (!business) return no("Check the business details: every field is needed, the country as two letters and the website as an address.", 400);
    if (BLOCKED_COUNTRIES.includes(business.country)) return no("We can't offer payments to businesses in this country.", 400);
    const review = await this.store.updateOrg(orgId, async (o) => {
      const cur = o.review ?? { status: "draft" as const, business: null, submittedAt: null, submittedBy: null, decidedAt: null, decidedBy: null, note: null };
      if (cur.status === "approved") throw new ReviewLocked();
      if (cur.status === "submitted" && !submit) throw new ReviewLocked();
      const next: Review = submit ? { ...cur, status: "submitted", business, submittedAt: this.iso(), submittedBy: ok.account.id, note: null } : { ...cur, business };
      return { org: { ...o, review: next }, result: next };
    }).catch((e: unknown) => (e instanceof ReviewLocked ? null : Promise.reject(e)));
    if (!review) return no("These details are already with us. Ask us if something needs to change.", 409, "CONFLICT");
    await this.store.audit({ at: this.iso(), action: submit ? "business details sent for review" : "business details saved", by: ok.account.id, org: orgId, ip });
    if (submit) this.send([ok.account.email], "We have your business details", "Thanks. You keep taking payments while we look. We'll write if we need anything, usually within two working days.", {
      heading: "We have your business details",
      body: ["Thanks. You keep taking payments while we look.", "We'll write if we need anything, usually within two working days."],
    });
    return { review };
  }

  /** For Recievr's owners: businesses waiting for a decision, and the ones decided. */
  async reviews(): Promise<{ org: Org; owners: string[] }[]> {
    const orgs = (await this.store.orgs()).filter((o) => o.review && o.review.status !== "draft");
    return Promise.all(
      orgs.map(async (org) => ({
        org,
        owners: (await Promise.all((await this.store.members(org.id)).filter((m) => m.role === "owner").map((m) => this.store.byId(m.accountId)))).flatMap((a) => (a ? [a.email] : [])),
      })),
    );
  }

  /** A business asks for higher limits. One request waits at a time; sending again replaces it. */
  async requestRaise(ip: string, t: string | undefined, orgId: string, proof: unknown, input: { monthlyCents: number; note: string }): Promise<{ raise: RaiseRequest } | No> {
    if (this.mode !== "live") return no("Limits are raised from the live dashboard.", 400);
    const ok = await this.authorize(t, orgId, "business.manage", proof);
    if (isNo(ok)) return ok;
    const note = input.note.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 1000);
    if (!Number.isSafeInteger(input.monthlyCents) || input.monthlyCents < 100 || input.monthlyCents > 100_000_000_000) return no("Say how much you expect to take in a month.", 400);
    if (note.length < 10) return no("Tell us a little about what you sell and why you need more.", 400);
    const raise = await this.store.updateOrg(orgId, async (o) => {
      // Only a business an owner of Recievr has put limits on has anything to raise.
      if (!o.level || o.review?.status === "declined") throw new ReviewLocked();
      const next: RaiseRequest = { at: this.iso(), by: ok.account.email, monthlyCents: input.monthlyCents, note };
      return { org: { ...o, raise: next }, result: next };
    }).catch((e: unknown) => (e instanceof ReviewLocked ? null : Promise.reject(e)));
    if (!raise) return no("Your account has no limits to raise.", 409, "CONFLICT");
    await this.store.audit({ at: this.iso(), action: "higher limits requested", by: ok.account.id, org: orgId, ip });
    this.send([ok.account.email], "We have your request for higher limits", "We'll reply by email, usually within two working days, with anything we need from you.", {
      heading: "We have your request for higher limits",
      body: ["We'll reply by email, usually within two working days, with anything we need from you."],
    });
    return { raise };
  }

  /** A Recievr owner sets a business's level. Enhanced takes limits by hand; the others use the table. */
  async setLevel(orgId: string, tier: Tier, custom: { perCheckoutCents?: number; monthlyCents?: number }, by: string, ip: string): Promise<{ org: Org } | No> {
    let limits: { perCheckoutCents: number; monthlyCents: number };
    if (tier === "enhanced") {
      const { perCheckoutCents: per, monthlyCents: month } = custom;
      if (per === undefined || month === undefined || !Number.isSafeInteger(per) || !Number.isSafeInteger(month) || per < 100 || month < per) return no("Enhanced needs both limits, in cents, the month at least the single checkout.", 400);
      limits = { perCheckoutCents: per, monthlyCents: month };
    } else limits = TIERS[tier];
    const org = await this.store.updateOrg(orgId, async (o) => {
      // Any live business an owner wants a closer look at, whether or not it has sent its details.
      if (o.mode !== "live" || o.review?.status === "declined") throw new ReviewLocked();
      const { raise: _done, ...rest } = o;
      const next: Org = { ...rest, level: { tier, ...limits, setAt: this.iso(), setBy: by } };
      return { org: next, result: next };
    }).catch((e: unknown) => (e instanceof ReviewLocked || (e instanceof Error && e.message === "no such organisation") ? null : Promise.reject(e)));
    if (!org) return no("Only a live business that isn't declined can have limits.", 409, "CONFLICT");
    await this.store.audit({ at: this.iso(), action: `verification level set to ${tier}`, org: orgId, detail: `${by}: $${limits.perCheckoutCents / 100} a checkout, $${limits.monthlyCents / 100} over 30 days`, ip });
    const owners = (await this.reviews()).find((x) => x.org.id === orgId)?.owners ?? [];
    const money = (c: number) => `$${(c / 100).toLocaleString("en-US")}`;
    this.send(owners, "Your limits have changed", `You can now take up to ${money(limits.perCheckoutCents)} in one payment and ${money(limits.monthlyCents)} over 30 days.`, {
      heading: "Your limits have changed",
      body: [`You can now take up to ${money(limits.perCheckoutCents)} in one payment and ${money(limits.monthlyCents)} over 30 days.`],
      action: { label: "Open your dashboard", url: `${this.rp.origin}/` },
    });
    return { org };
  }

  /* ----- for Recievr's owners: finding and managing businesses and people ----- */

  /** Businesses and their people, matched by business name, an email or an id. Live organisations only on the live server. */
  async directory(query: string, limit = 50): Promise<{ org: Org; people: { id: string; email: string; role: Role; suspended: boolean; passkeys: number; authenticator: boolean }[] }[]> {
    const q = query.trim().toLowerCase();
    const out: { org: Org; people: { id: string; email: string; role: Role; suspended: boolean; passkeys: number; authenticator: boolean }[] }[] = [];
    for (const org of await this.store.orgs()) {
      const ms = await this.store.members(org.id);
      const people = (await Promise.all(ms.map(async (m) => ({ m, a: await this.store.byId(m.accountId) })))).flatMap(({ m, a }) => (a ? [{ id: a.id, email: a.email, role: m.role, suspended: !!a.suspended, passkeys: a.passkeys.length, authenticator: !!a.totp }] : []));
      const hit = !q || org.name.toLowerCase().includes(q) || org.id === q || (org.review?.business?.legalName ?? "").toLowerCase().includes(q) || people.some((p) => p.email.includes(q) || p.id === q);
      if (hit) out.push({ org, people });
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Counts for the owners' overview: businesses and people, how many joined lately, and sign-ups per day for the
   * last 14 days. Numbers only: no names or addresses leave here.
   */
  async stats(now = Date.now()): Promise<PeopleStats> {
    const [orgs, people] = await Promise.all([this.store.orgs(), this.store.accountsAll()]);
    const since = (iso: string, days: number) => now - Date.parse(iso) < days * 86_400_000;
    const days = new Map<string, { people: number; businesses: number }>();
    for (let i = 13; i >= 0; i--) days.set(new Date(now - i * 86_400_000).toISOString().slice(0, 10), { people: 0, businesses: 0 });
    for (const a of people) {
      const d = days.get(a.createdAt.slice(0, 10));
      if (d) d.people++;
    }
    for (const o of orgs) {
      const d = days.get(o.createdAt.slice(0, 10));
      if (d) d.businesses++;
    }
    const live = orgs.filter((o) => o.mode === "live");
    return {
      businesses: orgs.length,
      liveBusinesses: live.length,
      withProjects: orgs.filter((o) => o.projects.length > 0).length,
      people: people.length,
      withPasskey: people.filter((a) => a.passkeys.length > 0).length,
      suspended: people.filter((a) => a.suspended).length,
      newPeople7d: people.filter((a) => since(a.createdAt, 7)).length,
      newBusinesses7d: orgs.filter((o) => since(o.createdAt, 7)).length,
      reviewsWaiting: live.filter((o) => o.review?.status === "submitted").length,
      daily: [...days].map(([day, n]) => ({ day, ...n })),
    };
  }

  /** Pauses or lifts a person's access. Pausing ends every session at once; the reason is kept for the record. */
  async setSuspended(accountId: string, suspend: boolean, reason: string | null, by: string, ip: string): Promise<{ account: Account } | No> {
    const a = await this.store.byId(accountId);
    if (!a) return no("No such person.", 404, "NOT_FOUND");
    const why = (reason ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 300);
    if (suspend && !why) return no("Say why, for the record.", 400);
    const next: Account = { ...a, suspended: suspend ? { at: this.iso(), by, reason: why } : null };
    await this.store.put(next);
    if (suspend) await this.store.dropSessionsOf(a.id);
    await this.store.audit({ at: this.iso(), action: suspend ? "account paused by Recievr" : "account unpaused by Recievr", by: a.id, detail: `${by}${why ? `: ${why}` : ""}`, ip });
    return { account: next };
  }

  /** A Recievr owner's decision. The caller has checked who they are and their passkey touch. */
  async decide(orgId: string, approve: boolean, note: string | null, by: string, ip: string): Promise<{ review: Review } | No> {
    const clean = note === null ? null : note.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 500) || null;
    if (!approve && !clean) return no("Say why, so the business knows what to change.", 400);
    const review = await this.store.updateOrg(orgId, async (o) => {
      if (o.mode !== "live" || o.review?.status !== "submitted") throw new ReviewLocked();
      const next: Review = { ...o.review, status: approve ? "approved" : "declined", decidedAt: this.iso(), decidedBy: by, note: clean };
      // Approving adds no limits: a business has none unless an owner sets them.
      return { org: { ...o, review: next }, result: next };
    }).catch((e: unknown) => (e instanceof ReviewLocked || (e instanceof Error && e.message === "no such organisation") ? null : Promise.reject(e)));
    if (!review) return no("That business isn't waiting for a decision.", 409, "CONFLICT");
    await this.store.audit({ at: this.iso(), action: approve ? "business approved for live payments" : "business declined", org: orgId, detail: by, ip });
    const owners = (await this.reviews()).find((r) => r.org.id === orgId)?.owners ?? [];
    if (approve)
      this.send(owners, "Your business is verified", "We've checked your business details. Thanks, there's nothing more you need to do.", {
        heading: "Your business is verified",
        body: ["We've checked your business details.", "Thanks, there's nothing more you need to do."],
        action: { label: "Open your live dashboard", url: `${this.rp.origin}/` },
      });
    else
      this.send(owners, "About your business details", `We couldn't approve live payments yet. ${clean} You can change your details and send them again from your live dashboard.`, {
        heading: "About your business details",
        body: ["We couldn't approve live payments yet.", clean ?? "", "You can change your details and send them again from your live dashboard."],
        action: { label: "Open your live dashboard", url: `${this.rp.origin}/` },
      });
    return { review };
  }
}

/** The limits to put on a business's projects, or null while it has no level (the launch limits apply). */
export function levelLimits(o: Org): { perCheckoutCents: number; monthlyCents: number } | null {
  return o.mode === "live" && o.level ? { perCheckoutCents: o.level.perCheckoutCents, monthlyCents: o.level.monthlyCents } : null;
}

const SUSPENDED: No = { refused: "This account is paused. Write to support@recievr.com.", status: 403, code: "SUSPENDED" };

class ReviewLocked extends Error {}

const COUNTRY = /^[A-Z]{2}$/;
/** Comprehensively sanctioned countries: no business there can take payments. */
export const BLOCKED_COUNTRIES = ["CU", "IR", "KP", "SY"];
const PLAIN = /^[\p{L}\p{M}\p{N}\p{P}\p{Zs}$+<=>^`|~]+$/u;
/** Business details as sent, or null if any field is missing or odd. */
export function cleanBusiness(input: unknown): Business | null {
  if (typeof input !== "object" || input === null) return null;
  const b = input as Record<string, unknown>;
  const text = (v: unknown, max: number) => {
    if (typeof v !== "string") return null;
    const t = v.replace(/\s+/g, " ").trim();
    return t.length >= 2 && t.length <= max && PLAIN.test(t) ? t : null;
  };
  const legalName = text(b.legalName, 120);
  const country = typeof b.country === "string" && COUNTRY.test(b.country.toUpperCase()) ? b.country.toUpperCase() : null;
  const sells = text(b.sells, 500);
  const applicantRole = text(b.applicantRole, 60);
  const monthlyVolume = VOLUMES.find((v) => v === b.monthlyVolume) ?? null;
  let website: string | null = null;
  try {
    const raw = typeof b.website === "string" ? b.website.trim() : "";
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (u.protocol === "https:" && u.hostname.includes(".") && !u.username && !u.password && u.hostname.length <= 253) website = `https://${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 300);
  } catch {
    website = null;
  }
  if (!legalName || !country || !sells || !applicantRole || !monthlyVolume || !website) return null;
  return { legalName, country, website, sells, monthlyVolume, applicantRole };
}

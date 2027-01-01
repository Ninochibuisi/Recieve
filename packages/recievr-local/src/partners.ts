/**
 * Who may take payments. Partners are invited by us after we've met them and checked who they are; nobody signs
 * themselves up. Adding one moves no money: their dollars stay in the contract, under their own wallet.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isValidAddress } from "@recievr/core";
import { LocalError } from "./desk.js";
import { ONLINE_MS, type Account, type Country, type Partner } from "./match.js";
import { sameName } from "./names.js";
import type { LocalStore } from "./store.js";

const KEY = /^(rclp_([A-Za-z0-9]{2,32})_[A-Za-z0-9_-]{43})$/;
const ID = "abcdefghjkmnpqrstuvwxyz23456789";
export type NewPartner = { name: string; country: string; wallet: string; accounts: Account[]; limitCents?: number };
export type PartnerRow = Omit<Partner, "keyHash"> & { online: boolean; signedIn: boolean; open: number; funds: { free: bigint; held: bigint } | null };

export class LocalPartners {
  constructor(
    private readonly p: { store: LocalStore; countries: Record<string, Country>; funds(wallet: string): Promise<{ free: bigint; held: bigint }>; pepper: string; now(): Date },
  ) {}

  private hash = (key: string) => createHmac("sha256", this.p.pepper).update(`localpartner:${key}`).digest("hex");

  async add(x: NewPartner): Promise<{ partner: Partner; key: string }> {
    const no = (m: string) => new LocalError("INVALID", m);
    const c = this.p.countries[x.country];
    if (!c) throw no("Pick a country from the list.");
    const name = x.name.trim();
    if (sameName(name, name, c) !== "yes") throw no("Enter their full name.");
    if (!isValidAddress("ethereum", x.wallet)) throw no("That isn't a wallet address.");
    if (!x.accounts.length) throw no("Add an account.");
    for (const a of x.accounts) {
      if (!c.methods.includes(a.method)) throw no("That way of paying can be reversed, or isn't used in this country.");
      if (![a.bank, a.number, a.holder].every((v) => v.trim())) throw no("Fill in every part of the account.");
      // Customers' money must only ever go to the person we checked.
      if (sameName(name, a.holder, c) === "no") throw no("The account must be in the partner's own name.");
    }
    const all = await this.p.store.allPartners();
    if (all.some((p) => p.status !== "removed" && p.wallet.toLowerCase() === x.wallet.toLowerCase())) throw no("That wallet already belongs to a partner.");
    const numbers = new Set(all.filter((p) => p.status !== "removed").flatMap((p) => p.accounts.map((a) => `${a.bank}|${a.number}`.toLowerCase())));
    if (x.accounts.some((a) => numbers.has(`${a.bank}|${a.number}`.toLowerCase()))) throw no("That account already belongs to a partner.");
    const id = [...randomBytes(12)].map((b) => ID[b % ID.length]).join("");
    const never = new Date(0);
    await this.p.store.putPartner({ id, wallet: x.wallet, name, country: c.code, accounts: x.accounts, rate: 0, rateAt: never, seenAt: never, status: "active", done: 0, missed: 0, lost: 0, seconds: 0, ...(x.limitCents ? { limitCents: x.limitCents } : {}) });
    return { partner: (await this.p.store.partner(id)) as Partner, key: await this.newKey(id) };
  }

  /** A new sign-in key for their app, shown once. The old one stops working. */
  async newKey(id: string): Promise<string> {
    const key = `rclp_${id}_${randomBytes(32).toString("base64url")}`;
    if (!KEY.test(key)) throw new LocalError("INVALID", "a partner's id is letters and digits only");
    if (!(await this.p.store.changePartner(id, (p) => ({ ...p, keyHash: this.hash(key) })))) throw new LocalError("NOT_FOUND", "no such partner");
    return key;
  }

  async bySecret(key: string): Promise<Partner | null> {
    const m = KEY.exec(key);
    const p = m ? await this.p.store.partner(m[2] as string) : null;
    const ok = timingSafeEqual(Buffer.from(this.hash(m?.[1] ?? "")), Buffer.from(p?.keyHash ?? "0".repeat(64)));
    return ok && p?.keyHash ? p : null;
  }

  /** Pausing stops new orders; open ones still finish. Removed never comes back. */
  async set(id: string, change: { status?: Partner["status"]; limitCents?: number | null }): Promise<void> {
    const was = await this.p.store.partner(id);
    if (!was) throw new LocalError("NOT_FOUND", "no such partner");
    if (was.status === "removed") throw new LocalError("INVALID", "A removed partner can't come back. Add them again.");
    if (change.status === "removed" && (await this.p.store.openForPartner(id)).length) throw new LocalError("BUSY", "They have open payments. Pause them and wait for those to finish.");
    await this.p.store.changePartner(id, (p) => {
      const { limitCents, keyHash, ...rest } = p;
      const limit = change.limitCents === undefined ? limitCents : (change.limitCents ?? undefined);
      const status = change.status ?? p.status;
      return { ...rest, status, ...(limit ? { limitCents: limit } : {}), ...(keyHash && status !== "removed" ? { keyHash } : {}) };
    });
  }

  async list(): Promise<PartnerRow[]> {
    const now = this.p.now().getTime();
    return Promise.all(
      (await this.p.store.allPartners()).map(async ({ keyHash, ...p }) => ({
        ...p,
        online: p.status === "active" && now - p.seenAt.getTime() <= ONLINE_MS,
        signedIn: !!keyHash,
        open: (await this.p.store.openForPartner(p.id)).length,
        funds: await this.p.funds(p.wallet).then((f) => ({ free: f.free, held: f.held }), () => null),
      })),
    );
  }

  countries(): { code: string; currency: string; methods: string[] }[] {
    return Object.values(this.p.countries).map((c) => ({ code: c.code, currency: c.currency, methods: c.methods }));
  }
}

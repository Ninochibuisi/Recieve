/**
 * Follows card payments. Two rules carry it:
 *
 * - Another provider may be tried freely until the buyer is given a page. After that, never until the first one says for
 *   certain it can't be paid, so nobody is charged twice.
 * - Paid means the provider said so when we asked, for this try, this amount and this currency. A message that arrives,
 *   or the buyer coming back, only makes us ask.
 */
import { randomBytes } from "node:crypto";
import { CardRefused, type CardFacts, type CardProvider } from "./provider.js";
import { isOpen, type Attempt, type CardStore, type Connection } from "./store.js";

export class CardError extends Error {
  constructor(
    readonly code: "NOT_OFFERED" | "STILL_OPEN" | "INVALID" | "NOT_FOUND" | "TRY_AGAIN",
    message: string,
  ) {
    super(message);
    this.name = "CardError";
  }
}

export type Sale = { sessionId: string; merchantId: string; amountCents: number; label: string };
export type CardNews = { id: string; provider: string; amountCents: number; refundedCents: number; disputed: boolean; paidAt: Date };

export type CardPorts = {
  store: CardStore;
  providers: CardProvider[];
  /** Real money on a live server, test keys anywhere else. Never mixed. */
  live: boolean;
  now(): Date;
  returnTo(sessionId: string): string;
  pingUrl?(id: string): string;
  /** Tells the sale. Safe to call again with the same news. */
  tell(sessionId: string, news: CardNews): Promise<void>;
  /** Something a person must look at. */
  alert(subject: string, text: string): void;
};

const MINUTE = 60_000, DAY = 86_400_000;
/** The shortest life a page can have at every provider, with room for clocks that differ. */
const PAGE_LIFE = 35 * MINUTE;
/** A try that never got a page: nobody can have paid on it. */
const START_LIMIT = 2 * MINUTE;
/** Days after paying on which refunds and disputes are looked for. Disputes can come up to 120 days later. */
const LOOK_DAYS = [1, 3, 7, 14, 21, 30, 45, 60, 75, 90, 105, 120, 135];
/** A buyer's page asks every few seconds; the provider isn't asked more often than this. */
const ASK_EVERY = 2_500;
/** The card networks act at 1.5%. A business hears long before that. */
export const DISPUTE_WARNING_BPS = 50;
/** Smallest card payment providers take, in cents. */
const SMALLEST = 50;

export class CardDesk {
  constructor(private readonly p: CardPorts) {}

  private provider(id: string): CardProvider {
    const x = this.p.providers.find((x) => x.id === id);
    if (!x) throw new CardError("NOT_FOUND", "we don't work with that provider");
    return x;
  }
  private usable = async (merchantId: string) => (await this.p.store.connections(merchantId)).filter((c) => !c.removed && !c.broken && c.live === this.p.live && this.p.providers.some((x) => x.id === c.provider));

  /* ---------- the business's own accounts ---------- */

  async connect(merchantId: string, providerId: string, rawKey: string): Promise<void> {
    const provider = this.provider(providerId);
    const key = rawKey.trim();
    const kind = provider.readKey(key);
    if (!kind) throw new CardError("INVALID", `That isn't a key we can use. ${provider.keyHelp}`);
    if (kind.live !== this.p.live) throw new CardError("INVALID", this.p.live ? "That's a test key. Use your live key." : "That's a live key. Use a test key here.");
    await provider.tryKey(key).catch((e: unknown) => {
      if (e instanceof CardRefused) throw new CardError("INVALID", `${e.message}. ${provider.keyHelp}`);
      throw new CardError("TRY_AGAIN", `${provider.name} isn't answering. Try again in a minute.`);
    });
    await this.p.store.putConnection({ merchantId, provider: provider.id, key, live: kind.live, addedAt: this.p.now() });
  }

  /** Stops offering it at once. The key goes as soon as no payment depends on it. */
  async disconnect(merchantId: string, providerId: string): Promise<void> {
    const c = (await this.p.store.connections(merchantId)).find((x) => x.provider === providerId);
    if (c) await this.finishRemoving({ ...c, removed: true });
  }
  private async finishRemoving(c: Connection) {
    if (await this.p.store.openWith(c.merchantId, c.provider)) await this.p.store.putConnection(c);
    else await this.p.store.dropConnection(c.merchantId, c.provider);
  }

  nameOf(provider: string): string | undefined {
    return this.p.providers.find((x) => x.id === provider)?.name;
  }

  /** For the business's settings. Never the key. */
  async overview(merchantId: string) {
    const have = (await this.p.store.connections(merchantId)).filter((c) => !c.removed);
    const { paid, disputed } = await this.p.store.tally(merchantId, new Date(this.p.now().getTime() - 90 * DAY));
    return {
      providers: this.p.providers.map((x) => {
        const c = have.find((c) => c.provider === x.id);
        return { id: x.id, name: x.name, help: x.keyHelp, state: !c ? ("off" as const) : c.broken ? ("broken" as const) : ("on" as const), since: c?.addedAt ?? null };
      }),
      disputes: { paid, disputed, warn: paid > 0 && disputed * 10_000 >= paid * DISPUTE_WARNING_BPS },
    };
  }

  /* ---------- the buyer ---------- */

  async offered(merchantId: string, amountCents: number): Promise<{ wallets: readonly string[] } | null> {
    const [c] = amountCents >= SMALLEST ? await this.usable(merchantId) : [];
    return c ? { wallets: this.provider(c.provider).wallets } : null;
  }

  /** For the engine: while a card payment could still go through, nothing else may be paid and the sale can't run out. */
  async held(sessionId: string): Promise<boolean> {
    const a = await this.p.store.forSession(sessionId);
    return !!a && isOpen(a);
  }

  /** The provider's page for this sale. Asked twice, the same page. */
  async start(sale: Sale): Promise<{ url: string }> {
    const was = await this.p.store.forSession(sale.sessionId);
    if (was && isOpen(was)) return this.samePage(was);
    for (const c of await this.usable(sale.merchantId)) {
      const now = this.p.now();
      const a: Attempt = { id: `card_${randomBytes(18).toString("base64url").replace(/[-_]/g, "x")}`, sessionId: sale.sessionId, merchantId: sale.merchantId, provider: c.provider, amountCents: sale.amountCents, state: "starting", createdAt: now, until: new Date(now.getTime() + PAGE_LIFE), nextLook: new Date(now.getTime() + START_LIMIT), refundedCents: 0, disputed: false, looks: 0 };
      if (!(await this.p.store.add(a))) {
        const other = await this.p.store.forSession(sale.sessionId);
        if (other) return this.samePage(other);
        break;
      }
      try {
        const made = await this.provider(c.provider).create(c.key, { id: a.id, amountCents: a.amountCents, label: sale.label, until: a.until, returnTo: this.p.returnTo(sale.sessionId), ...(this.p.pingUrl ? { pingUrl: this.p.pingUrl(a.id) } : {}) });
        const open = await this.p.store.change(a.id, (x) => (x.state === "starting" ? { ...x, ...made, state: "open", nextLook: new Date(now.getTime() + MINUTE) } : null));
        if (open?.state === "open" && open.url) return { url: open.url };
      } catch (e) {
        // Even if a page was made, its address never left here, so nobody can pay on it.
        await this.p.store.change(a.id, (x) => (x.state === "starting" ? { ...x, state: "dead" } : null));
        if (e instanceof CardRefused && e.badKey) await this.keyTurnedAway(c);
      }
    }
    throw new CardError("TRY_AGAIN", "Card payments aren't working right now. Pay another way, or try again in a few minutes.");
  }

  private samePage(a: Attempt): { url: string } {
    if (a.state === "open" && a.url) return { url: a.url };
    if (a.state === "paid") throw new CardError("TRY_AGAIN", "This is already paid.");
    throw new CardError("TRY_AGAIN", "Your card payment is starting. Try again in a moment.");
  }

  /** What became of it, asked now. */
  async status(sessionId: string): Promise<"none" | "open" | "paid"> {
    const a = await this.p.store.forSession(sessionId);
    if (!a) return "none";
    const fresh = a.lookedAt && this.p.now().getTime() - a.lookedAt.getTime() < ASK_EVERY;
    const now = isOpen(a) && !fresh ? await this.look(a.id, "look") : a;
    return !now || now.state === "dead" ? "none" : now.state === "paid" ? "paid" : "open";
  }

  /** The buyer wants to pay another way: allowed only once this page is certainly dead. */
  async leave(sessionId: string): Promise<"free" | "paid"> {
    const a = await this.p.store.forSession(sessionId);
    if (!a || a.state === "dead") return "free";
    const now = isOpen(a) ? await this.look(a.id, "close") : a;
    if (now?.state === "paid") return "paid";
    if (now?.state === "dead") return "free";
    throw new CardError("STILL_OPEN", "Your card payment is still open. Finish it or cancel it on the card page first, so you can't pay twice.");
  }

  /** A provider says something changed. We only ask; how it was said doesn't matter. */
  async ping(id: string): Promise<void> {
    const a = await this.p.store.get(id);
    if (a && a.state !== "dead") await this.look(id, "look");
  }

  /* ---------- asking ---------- */

  async tick(limit = 100): Promise<{ failed: number }> {
    let failed = 0;
    const due = await this.p.store.due(this.p.now(), limit);
    // A few at a time, so one provider that doesn't answer can't hold up the rest.
    while (due.length) await Promise.all(due.splice(0, 10).map((a) => this.look(a.id, a.state === "open" && a.until <= this.p.now() ? "close" : "look").catch(() => failed++)));
    return { failed };
  }

  private async look(id: string, how: "look" | "close"): Promise<Attempt | null> {
    const a = await this.p.store.get(id);
    if (!a || a.state === "dead") return a;
    const now = this.p.now();
    if (a.state === "starting") {
      if (now.getTime() - a.createdAt.getTime() < START_LIMIT) return a;
      return this.p.store.change(id, (x) => (x.state === "starting" ? { ...x, state: "dead" } : null));
    }
    const c = (await this.p.store.connections(a.merchantId)).find((x) => x.provider === a.provider);
    if (!c) {
      // Gone with the business's account. An unpaid page has no way left to be heard from.
      return this.p.store.change(id, (x) => (x.state === "paid" ? { ...x, nextLook: new Date(now.getTime() + 3_650 * DAY) } : null));
    }
    let f: CardFacts;
    try {
      f = await this.provider(a.provider)[how](c.key, a.ref as string);
    } catch (e) {
      if (e instanceof CardRefused && e.badKey) await this.keyTurnedAway(c);
      await this.p.store.change(id, (x) => ({ ...x, lookedAt: now, nextLook: new Date(now.getTime() + (x.state === "paid" ? DAY : 2 * MINUTE)) }));
      return this.p.store.get(id);
    }
    const wrong = f.state === "paid" ? mismatch(a, f, this.p.live) : null;
    const next = await this.p.store.change(id, (x) => {
      if (wrong) return { ...x, lookedAt: now, wrong, nextLook: new Date(now.getTime() + DAY) };
      if (f.state === "dead" && x.state === "open") return { ...x, state: "dead" };
      if (f.state !== "paid") return { ...x, lookedAt: now, nextLook: new Date(now.getTime() + MINUTE) };
      const changed = x.state !== "paid" || x.refundedCents !== f.refundedCents || x.disputed !== f.disputed;
      const { told, ...rest } = x;
      const paid = { ...rest, lookedAt: now, state: "paid" as const, paidAt: x.paidAt ?? now, refundedCents: f.refundedCents, disputed: f.disputed, looks: x.looks + (told && now >= x.nextLook ? 1 : 0) };
      // News the sale hasn't heard is tried again in a minute, not on the next day we look.
      return told && !changed ? { ...paid, told, nextLook: nextDay(paid) } : { ...paid, nextLook: new Date(now.getTime() + MINUTE) };
    });
    if (wrong && !a.wrong) this.p.alert("Recievr: a card payment doesn't match its sale", `${id}: ${wrong}. It isn't counted as paid. Look at it in the business's ${this.provider(a.provider).name} account.`);
    if (next?.state === "paid" && !next.told) await this.tell(next);
    if (c.removed) await this.finishRemoving(c);
    return next;
  }

  private async tell(a: Attempt) {
    await this.p.tell(a.sessionId, { id: a.id, provider: a.provider, amountCents: a.amountCents, refundedCents: a.refundedCents, disputed: a.disputed, paidAt: a.paidAt as Date });
    // Only what was told is ticked off: news that came in between goes out next time.
    await this.p.store.change(a.id, (x) => (x.refundedCents === a.refundedCents && x.disputed === a.disputed ? { ...x, told: true, nextLook: nextDay(x) } : null));
  }

  private async keyTurnedAway(c: Connection) {
    if (!c.removed && !c.broken) await this.p.store.putConnection({ ...c, broken: true });
  }
}

/** When to look again for a refund or dispute. */
const nextDay = (a: Attempt) => new Date((a.paidAt as Date).getTime() + (LOOK_DAYS[a.looks] ?? 3_650) * DAY);

/** Why a payment the provider calls paid isn't the one we asked for, or null. */
function mismatch(a: Attempt, f: CardFacts, live: boolean): string | null {
  if (f.id !== a.id) return "it belongs to another payment";
  if (f.live !== live) return f.live ? "it is real money on a test server" : "it is a test payment";
  if (f.currency !== "USD") return `it is in ${/^[A-Z]{3}$/.test(f.currency) ? f.currency : "another currency"}`;
  if (f.amountCents !== a.amountCents) return "the amount is different";
  return null;
}

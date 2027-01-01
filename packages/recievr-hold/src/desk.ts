/**
 * Follows protected payments. The money is in the contract the whole time; nothing here can take it, and nothing here
 * says it moved until two providers show that it did.
 */
import { encodeApprove, encodeHoldAccept, encodeHoldDispute, encodeHoldPay, encodeHoldRelease, encodeHoldResolve, encodeHoldSent, holdKey, type HoldReader } from "@recievr/chain";
import { isOver, type HoldRow, type HoldStage, type HoldStore } from "./store.js";

export class HoldError extends Error {
  constructor(
    readonly code: "INVALID" | "NOT_FOUND" | "LIMIT" | "TOO_LATE" | "WAIT" | "FORBIDDEN",
    message: string,
  ) {
    super(message);
    this.name = "HoldError";
  }
}

export type HoldSale = { sessionId: string; merchantId: string; shop: string; reference: string; ref: string; merchant: string; units: bigint; amountCents: number; sendDays: number; checkDays: number };
export type HoldNews = { stage: Exclude<HoldStage, "waiting" | "never">; sendBy: Date; objectBy?: Date; fee?: bigint; paidCents?: number; returnedCents?: number; txHash?: string };
export type WalletCall = { chainId: number; to: string; data: string };

export type HoldPorts = {
  store: HoldStore;
  reader: Pick<HoldReader, "money" | "end">;
  at: { chainId: number; chainName: string; contract: string; token: string };
  now(): Date;
  /** Has the signer send a call to the contract. The same name is only ever sent once. */
  send(name: string, data: string): Promise<unknown>;
  tell(sessionId: string, news: HoldNews): Promise<void>;
  /** False for a wallet on a sanctions list. */
  allowed(wallet: string): Promise<boolean>;
  mail(to: string, subject: string, text: string): Promise<void>;
  mailShop(merchantId: string, subject: string, text: string): Promise<void>;
  /** Does this member of our team also work at the shop? They may not decide its disputes. */
  worksAt(email: string, merchantId: string): Promise<boolean>;
};

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** For one payment, for everything one wallet has waiting, and for how many objections it can have open. */
export const HOLD_LIMITS = { paymentCents: 200_000, walletCents: 500_000, disputes: 2 } as const;
/** The contract's own: both sides get this long to settle it before anyone decides, and after this it goes back. */
const TALK = DAY, LAST_RESORT = 60 * DAY;
/** Past a deadline by this much before we act on it, so clocks that differ a little never matter. */
const SLACK = 2 * MINUTE;
/** While the buyer's wallet is likely still open, nothing else may be paid. */
const SIGNING = 15 * MINUTE;
const NOTES = 20;

const day = (sec: number) => `${new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export class HoldDesk {
  constructor(private readonly p: HoldPorts) {}

  /* ---------- the buyer ---------- */

  async held(sessionId: string): Promise<boolean> {
    const h = await this.p.store.forSession(sessionId);
    return !!h && (h.stage === "waiting" ? this.p.now().getTime() - h.createdAt.getTime() < SIGNING : h.told === undefined);
  }

  /** What the buyer's wallet must send. Asked again by the same wallet, exactly the same. */
  async start(sale: HoldSale, payer: string, email: string, link: string): Promise<{ chainId: number; approvals: { token: string; spender: string; amount: string; data: string }[]; to: string; data: string; value: "0" }> {
    if (sale.amountCents > HOLD_LIMITS.paymentCents) throw new HoldError("LIMIT", "This is too large to protect. Pay another way.");
    if (!(await this.p.allowed(payer))) throw new HoldError("FORBIDDEN", "This wallet can't be used here.");
    const open = await this.p.store.openFor(payer);
    if (open.disputes >= HOLD_LIMITS.disputes) throw new HoldError("LIMIT", "You have problems waiting to be settled. Settle one before protecting another payment.");
    if (open.cents + sale.amountCents > HOLD_LIMITS.walletCents) throw new HoldError("LIMIT", "You have a lot waiting already. Say what has arrived before protecting another payment.");
    const now = this.p.now();
    const id = holdKey(payer, sale.ref);
    const { sendDays, checkDays, units, ...rest } = sale;
    const fresh: HoldRow = { ...rest, id, payer, units, sendBy: Math.floor(now.getTime() / 1000) + sendDays * 86_400, checkTime: checkDays * 86_400, stage: "waiting", block: 0, createdAt: now, nextLook: new Date(now.getTime() + 5_000), link, email, said: [], notes: [] };
    await this.p.store.add(fresh);
    const h = await this.p.store.change(id, (x) => (x.stage === "waiting" ? { ...x, email, link, createdAt: now, nextLook: fresh.nextLook } : null));
    if (!h || h.stage !== "waiting") throw new HoldError("TOO_LATE", "This is already paid.");
    const { contract, token, chainId } = this.p.at;
    return { chainId, approvals: [{ token, spender: contract, amount: units.toString(), data: encodeApprove(contract, units) }], to: contract, data: encodeHoldPay({ ref: h.ref, merchant: h.merchant, amount: h.units, sendBy: h.sendBy, checkTime: h.checkTime }), value: "0" };
  }

  async view(sessionId: string, fresh = false) {
    let h = await this.p.store.forSession(sessionId);
    if (!h || h.stage === "never") return null;
    if (fresh && (h.stage === "waiting" || h.nextLook <= this.p.now())) h = (await this.look(h.id).catch(() => null)) ?? h;
    const now = this.p.now().getTime() / 1000;
    return {
      stage: h.stage,
      payer: h.payer,
      sendBy: new Date(h.sendBy * 1000),
      objectBy: h.objectBy ? new Date(h.objectBy * 1000) : null,
      checkDays: h.checkTime / 86_400,
      canObject: h.stage === "sent" && !!h.objectBy && now < h.objectBy,
      tracking: h.tracking ?? null,
      notes: h.notes,
      returnedCents: h.end ? toCents(h, h.end.returned) : 0,
      txHash: h.end?.txHash ?? null,
    };
  }

  /** The buyer's own two buttons. Only their wallet can send either. */
  async call(sessionId: string, what: "accept" | "dispute"): Promise<WalletCall & { payer: string }> {
    const h = await this.p.store.forSession(sessionId);
    if (!h || h.stage === "waiting" || isOver(h)) throw new HoldError("NOT_FOUND", "there's nothing waiting here");
    if (what === "dispute" && !(h.stage === "sent" && h.objectBy && this.p.now().getTime() / 1000 < h.objectBy)) throw new HoldError("TOO_LATE", h.stage === "held" ? "The shop hasn't sent it yet. If it never does, you get everything back." : "The time to object has ended.");
    await this.p.store.change(h.id, (x) => ({ ...x, nextLook: new Date(this.p.now().getTime() + 5_000) }));
    return { chainId: this.p.at.chainId, to: this.p.at.contract, data: (what === "accept" ? encodeHoldAccept : encodeHoldDispute)(h.id), payer: h.payer };
  }

  async say(sessionId: string, from: "buyer" | "shop", text: string): Promise<void> {
    const clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
    if (!clean || clean.length > 1_000) throw new HoldError("INVALID", "Write up to 1,000 characters.");
    const h = await this.p.store.forSession(sessionId);
    if (!h || (h.stage !== "sent" && h.stage !== "disputed")) throw new HoldError("NOT_FOUND", "there's nothing to settle here");
    let full = false;
    await this.p.store.change(h.id, (x) => ((full = x.notes.filter((n) => n.from === from).length >= NOTES) ? null : { ...x, notes: [...x.notes, { from, text: clean, at: this.p.now() }] }));
    if (full) throw new HoldError("LIMIT", "That's as many messages as one payment can have.");
  }

  /* ---------- the shop ---------- */

  /** It's on its way: the buyer's time to object starts. The contract checks the deadline itself. */
  async sent(merchantId: string, sessionId: string, tracking: string): Promise<void> {
    const h = await this.p.store.forSession(sessionId);
    if (!h || h.merchantId !== merchantId || h.stage !== "held") throw new HoldError("NOT_FOUND", "this isn't waiting to be sent");
    if (this.p.now().getTime() / 1000 > h.sendBy) throw new HoldError("TOO_LATE", "The time to send has ended, and the money is going back to the buyer.");
    const note = tracking.trim().slice(0, 200);
    await this.p.store.change(h.id, (x) => ({ ...x, ...(note ? { tracking: note } : {}), nextLook: new Date(this.p.now().getTime() + 5_000) }));
    await this.p.send(`sent:${h.id}`, encodeHoldSent(h.id));
  }

  /* ---------- our team ---------- */

  async disputes() {
    const now = this.p.now().getTime();
    return (await this.p.store.disputed()).map((h) => {
      const since = (h.disputedAt ?? 0) * 1000;
      return { hold: h, decideFrom: new Date(since + TALK), returnsAt: new Date(since + LAST_RESORT), canDecide: now > since + TALK, ...(h.decision ? { call: { chain: this.p.at.chainName, to: this.p.at.contract, data: encodeHoldResolve(h.id, share(h)) } } : {}) };
    });
  }

  /** Records the choice and its reason. The group wallet still has to send it; nothing moves here. */
  async decide(id: string, toShopBps: number, by: string, why: string): Promise<void> {
    if (!Number.isInteger(toShopBps) || toShopBps < 0 || toShopBps > 10_000) throw new HoldError("INVALID", "Choose how much goes to the shop.");
    const h = await this.p.store.get(id);
    if (!h || h.stage !== "disputed") throw new HoldError("NOT_FOUND", "This one has already moved on.");
    if (this.p.now().getTime() <= (h.disputedAt ?? 0) * 1000 + TALK) throw new HoldError("WAIT", "They still have time to settle it themselves.");
    if (await this.p.worksAt(by, h.merchantId)) throw new HoldError("FORBIDDEN", "You work at this shop, so someone else has to decide.");
    await this.p.store.change(id, (x) => (x.stage === "disputed" ? { ...x, decision: { by, why, toShopBps, at: this.p.now() } } : null));
  }

  /* ---------- following the money ---------- */

  async tick(limit = 100): Promise<{ failed: number }> {
    let failed = 0;
    const due = await this.p.store.due(this.p.now(), limit);
    while (due.length) await Promise.all(due.splice(0, 5).map((h) => this.look(h.id).catch(() => this.later(h.id, MINUTE).then(() => void failed++))));
    return { failed };
  }
  private later = (id: string, ms: number) => this.p.store.change(id, (x) => ({ ...x, nextLook: new Date(this.p.now().getTime() + ms) }));

  async look(id: string): Promise<HoldRow | null> {
    const h = await this.p.store.get(id);
    if (!h) return null;
    if (isOver(h)) return h.told === h.stage || h.stage === "never" ? h : this.tell(h);
    const now = this.p.now().getTime();
    const m = await this.p.reader.money(id);
    if (m.state === "none") {
      if (now > h.sendBy * 1000 + SLACK && h.stage === "waiting") return this.p.store.change(id, (x) => ({ ...over(x), stage: "never", told: "never" }));
      const age = now - h.createdAt.getTime();
      return this.later(id, age < SIGNING ? 8_000 : age < DAY ? 10 * MINUTE : 6 * HOUR);
    }
    // The buyer's wallet can send the contract anything. Only what we asked for is this sale's payment.
    if (h.stage === "waiting" && (m.payer.toLowerCase() !== h.payer.toLowerCase() || m.merchant.toLowerCase() !== h.merchant.toLowerCase() || m.amount !== h.units || m.ref !== h.ref.toLowerCase() || m.sendBy !== h.sendBy || m.checkTime !== h.checkTime))
      return this.p.store.change(id, (x) => ({ ...over(x), stage: "never", told: "never" }));

    if (m.state === "done") {
      const end = await this.p.reader.end(id, h.block, m.block);
      if (!end || end.merchant + end.fee + end.returned !== h.units) throw new Error("a protected payment ended in a way that doesn't add up");
      const done = await this.p.store.change(id, (x) => ({ ...over(x), stage: end.merchant > 0n ? "paid" : "returned", end }));
      return done && this.tell(done);
    }
    const next: Partial<HoldRow> & { stage: HoldStage } = { stage: m.state, block: m.block, ...(m.state === "sent" ? { objectBy: m.clock + m.checkTime } : m.state === "disputed" ? { disputedAt: m.clock } : {}) };
    const deadline = (m.state === "held" ? m.sendBy : m.state === "sent" ? m.clock + m.checkTime : m.clock + LAST_RESORT / 1000) * 1000 + SLACK;
    const wait = Math.max(MINUTE, Math.min(HOUR, deadline - now));
    const seen = await this.p.store.change(id, (x) => (isOver(x) ? null : { ...x, ...next, nextLook: new Date(now + wait) }));
    if (!seen) return null;
    // Time ran out: where the money goes is already decided, and anyone may say so.
    if (now > deadline) await this.p.send(`release:${id}:${m.state}`, encodeHoldRelease(id));
    await this.remind(seen, now);
    return seen.told === seen.stage ? seen : this.tell(seen);
  }

  private async tell(h: HoldRow): Promise<HoldRow | null> {
    if (h.stage === "waiting" || h.stage === "never") return h;
    await this.p.tell(h.sessionId, {
      stage: h.stage,
      sendBy: new Date(h.sendBy * 1000),
      ...(h.objectBy ? { objectBy: new Date(h.objectBy * 1000) } : {}),
      ...(h.end ? { fee: h.end.fee, paidCents: toCents(h, h.end.merchant + h.end.fee), returnedCents: toCents(h, h.end.returned), txHash: h.end.txHash } : {}),
    });
    return this.p.store.change(h.id, (x) => (x.stage === h.stage ? { ...x, told: h.stage } : null));
  }

  /** Each thing is said once. A mail that fails is tried again next time. */
  private async remind(h: HoldRow, now: number) {
    const say = async (what: string, due: boolean, send: () => Promise<void>) => {
      if (!due || h.said.includes(what)) return;
      if (await send().then(() => true, () => false)) await this.p.store.change(h.id, (x) => ({ ...x, said: [...x.said, what] }));
    };
    const buyer = (subject: string, text: string) => async () => void (h.email && h.link && (await this.p.mail(h.email, subject, `${text}\n\n${h.link}\n\nOnly you should open this link. We'll never ask for your wallet's recovery words.`)));
    const shop = (subject: string, text: string) => () => this.p.mailShop(h.merchantId, subject, text);
    const sum = `$${(h.amountCents / 100).toFixed(2)}`;
    if (h.stage === "held") {
      await say("paid", true, buyer(`Your payment to ${h.shop} is protected`, `${sum} for ${h.reference} is waiting. ${h.shop} has until ${day(h.sendBy)} to send it, or you get everything back.`));
      await say("send", now > h.sendBy * 1000 - DAY, shop(`Send ${h.reference} by tomorrow`, `${sum} is waiting for you. Send it and say so by ${day(h.sendBy)}, or the money goes back to the buyer.`));
    }
    if (h.stage === "sent" && h.objectBy) {
      await say("sent", true, buyer(`${h.shop} sent your order`, `${h.reference} is on its way${h.tracking ? ` (${h.tracking})` : ""}. Got it? Say so and the shop is paid. Something wrong? Say so by ${day(h.objectBy)}, or the shop is paid then.`));
      await say("object", now > h.objectBy * 1000 - DAY, buyer(`Last day to say if ${h.reference} is wrong`, `${h.shop} is paid at ${day(h.objectBy)} unless you say something's wrong before then.`));
    }
    if (h.stage === "disputed") {
      await say("disputed", true, shop(`A buyer says something is wrong with ${h.reference}`, `${sum} stays where it is until this is settled. Open the payment to answer. After a day, our team decides from what you've both written.`));
      await say("disputed-buyer", true, buyer(`We have your problem with ${h.reference}`, `Your ${sum} is safe and can't go to ${h.shop} until this is settled. Tell us what happened. After a day, our team decides.`));
    }
  }
}

/** It's over: the buyer's email and their way in aren't needed any more. */
const over = ({ email: _e, link: _l, ...h }: HoldRow): HoldRow => h;
/** The shop's part of a disputed payment, before the fee. */
const share = (h: HoldRow) => (h.units * BigInt(h.decision?.toShopBps ?? 0)) / 10_000n;
const toCents = (h: HoldRow, units: bigint) => Number((units * BigInt(h.amountCents)) / h.units);

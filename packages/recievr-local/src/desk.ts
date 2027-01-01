/**
 * The desk: takes a customer's local payment from "find me someone" to "the shop is paid".
 *
 * It holds no money and can move none. What an order's dollars are doing is read from the contract each time, never
 * from our own record. The rules it keeps:
 *
 *  1. No bank details before the partner's dollars are seen locked for this exact order.
 *  2. Nothing a customer uploads or says pays anyone. Only money seen in the partner's account does.
 *  3. The transfer must come from an account in the customer's own name. If not, it goes back.
 *  4. Once a customer says they paid, the dollars can't quietly return to the partner.
 *  5. When it isn't clear, a person decides, and the dollars wait.
 */
import { encodeLocalConfirm, encodeLocalMark, encodeLocalRelease, encodeLocalReserve, encodeLocalResolve, localOrderKey, localReceivedDigest, recoverSigner, type LocalContract, type LocalHeld, type LocalPartnerFunds } from "@recievr/chain";
import { sameAddress, unitsToCentsCeil } from "@recievr/core";
import { accountFor, candidates, localAmount, type Account, type Country, type Partner } from "./match.js";
import { termsHash, type Ask } from "./ask.js";
import { sameName } from "./names.js";
import type { BankNotice, LocalOrder, LocalStage, LocalStore } from "./store.js";

export class LocalError extends Error {
  constructor(
    readonly code: "CLOSED" | "NOBODY" | "ID_NEEDED" | "BUSY" | "WAIT" | "INVALID" | "NOT_FOUND",
    message: string,
  ) {
    super(message);
  }
}

export type DeskPorts = {
  store: LocalStore;
  contract: LocalContract;
  decimals: number;
  reader: { order(key: string): Promise<LocalHeld>; partner(wallet: string): Promise<LocalPartnerFunds> };
  /** Sends a call to the contract through the signer. The same id is never sent as two different calls. */
  send(id: string, data: string): Promise<void>;
  /** The partner's own app signs. Null when they don't answer in time. */
  partners: { reserve(partnerId: string, ask: Ask): Promise<string | null>; received(partnerId: string, ask: Ask): Promise<string | null> };
  /** Local money for a dollar, on the same scale as a partner's rate, from independent sources that agree. Or null. */
  market(currency: string): Promise<number | null>;
  /** None of these wallets is on a sanctions list. Anything but a clear yes is a no. */
  allowed(wallets: string[]): Promise<boolean>;
  /** A person is needed. */
  alert(what: "dispute" | "sendback" | "partner", o: LocalOrder): void;
  now(): Date;
  id(): string;
  /** Six letters and digits a customer types into their bank app. */
  code(): string;
};

const MINUTE = 60_000;
/** Kept in step with the contract. */
const MARK_GRACE = 10 * MINUTE;
const ANSWER = 30 * MINUTE;
/** The dollars must show as locked within this, or another partner is found. */
const RESERVE_WAIT = 90_000;
/** With no decision by then, the contract gives the dollars back to the partner. */
const LAST_RESORT = 30 * 86_400_000;
const LIMITS = { tries: 4, unpaidPerDay: 3 };
const PENALTY_BPS = 500n;

export type CustomerView = {
  id: string;
  stage: LocalStage;
  currency: string;
  localAmount: bigint;
  payBy: Date;
  /** Only once the partner's dollars are locked. */
  payTo?: Account & { code: string };
};

export type Dispute = {
  order: LocalOrder;
  partner: Partner | null;
  cents: number;
  penaltyCents: number;
  /** The contract is holding the dollars. False also when it can't be read now. */
  held: boolean;
  decideFrom: Date | null;
  /** The partner's time to answer is over. */
  canDecide: boolean;
  returnsAt: Date | null;
  /** What arrived against what was agreed. Null: nothing was seen arriving. */
  checks: { amount: boolean; name: "yes" | "no" | "unsure"; code: boolean } | null;
  canConfirm: boolean;
  /** What the resolver's group wallet has to approve for the decision recorded. */
  call: { chain: string; to: string; data: string } | null;
};
const canConfirm = (o: LocalOrder, c: Country | undefined) => o.stage === "dispute" && !!o.notice && o.notice.currency === o.currency && o.notice.amount >= o.localAmount && sameName(o.buyer.name, o.notice.sender, c) !== "no";

export class LocalDesk {
  constructor(
    private readonly ports: DeskPorts,
    private readonly countries: Record<string, Country>,
  ) {}

  private country(code: string): Country {
    const c = this.countries[code];
    if (!c?.open) throw new LocalError("CLOSED", "Paying with local money isn't available here yet.");
    return c;
  }

  private async offers(c: Country, units: bigint, notWallets: string[]): Promise<Partner[]> {
    const { store, decimals } = this.ports;
    const all = await store.partnersIn(c.code);
    const busy = new Map(await Promise.all(all.map(async (p) => [p.id, (await store.openForPartner(p.id)).map((o) => o.localAmount)] as const)));
    return candidates(all, { country: c, cents: unitsToCentsCeil(units, decimals), market: await this.ports.market(c.currency), now: this.ports.now(), notWallets, busyAmounts: (id) => busy.get(id) ?? [], units, decimals });
  }

  /** The best price now, to show before the customer chooses. Reserves nothing. */
  async quote(code: string, units: bigint, notWallets: string[] = []): Promise<{ currency: string; localAmount: bigint; seconds: number } | null> {
    const c = this.country(code);
    const best = (await this.offers(c, units, notWallets))[0];
    return best ? { currency: c.currency, localAmount: localAmount(units, this.ports.decimals, best.rate), seconds: best.seconds } : null;
  }

  /** Finds a partner and has them lock the dollars. The customer sees where to pay once that shows on the network. */
  async start(x: { checkoutId: string; ref: string; merchant: string; units: bigint; /** The price the customer said yes to. Never more than this. */ agreed: bigint; country: string; buyer: { id: string; name: string; idChecked: boolean; wallets?: string[] } }): Promise<CustomerView> {
    const { store, now } = this.ports;
    const c = this.country(x.country);
    if (sameName(x.buyer.name, x.buyer.name, c) !== "yes") throw new LocalError("INVALID", "Enter your full name as your bank has it.");
    if (c.needsId && !x.buyer.idChecked) throw new LocalError("ID_NEEDED", "Confirm who you are before paying this way.");
    const recent = await store.buyerSince(x.buyer.id, new Date(now().getTime() - 86_400_000));
    if (recent.filter((o) => o.stage === "closed" && o.shownAt && !o.notice).length >= LIMITS.unpaidPerDay) throw new LocalError("WAIT", "Several payments weren't finished today. Try again tomorrow, or pay another way.");
    // Not the same partner again if their dollars just failed to lock.
    if (!(await this.clear([x.merchant, ...(x.buyer.wallets ?? [])]))) throw new LocalError("NOBODY", "This can't be paid with local money. Pay another way.");
    const failed = new Set(recent.filter((o) => !o.shownAt).map((o) => o.partnerId));
    const all = (await this.offers(c, x.units, [x.merchant, ...(x.buyer.wallets ?? [])])).filter((p) => !failed.has(p.id));
    const offers = all.filter((p) => localAmount(x.units, this.ports.decimals, p.rate) <= x.agreed);
    if (all.length && !offers.length) throw new LocalError("BUSY", "The price just changed. Look at the new one and try again.");
    let tries = 0;
    for (const p of offers) {
      if (tries++ >= LIMITS.tries) break;
      if (!(await this.clear([p.wallet]))) continue;
      const o = await this.askPartner(p, c, x);
      if (!o) continue;
      if (!(await store.addOrder(o))) throw new LocalError("BUSY", "You already have a payment open. Finish it first.");
      await this.ports.send(`reserve:${o.key}`, encodeLocalReserve(o.terms, o.reserveSig));
      return this.view(o);
    }
    throw new LocalError("NOBODY", "Nobody can take this payment right now. Try again in a few minutes, or pay another way.");
  }

  private clear = (wallets: string[]) => this.ports.allowed(wallets).catch(() => false);

  private async askPartner(p: Partner, c: Country, x: Parameters<LocalDesk["start"]>[0]): Promise<LocalOrder | null> {
    const { contract, decimals, now, reader } = this.ports;
    const funds = await reader.partner(p.wallet).catch(() => null);
    if (!funds || funds.free < x.units + (x.units * PENALTY_BPS) / 10_000n || funds.maxOrder < x.units) return null;
    const account = accountFor(p, c) as Account;
    const at = now();
    const payBy = new Date(Math.floor(at.getTime() / 1000 + c.payMinutes * 60) * 1000);
    const [id, code, amount] = [this.ports.id(), this.ports.code(), localAmount(x.units, decimals, p.rate)];
    const terms = { ref: x.ref, partner: p.wallet, merchant: x.merchant, amount: x.units, payBy: payBy.getTime() / 1000, terms: termsHash({ orderId: id, currency: c.currency, localAmount: amount, account, code }) };
    const key = localOrderKey(contract, terms);
    const sig = await this.ports.partners.reserve(p.id, { kind: "reserve", contract, terms, orderId: id, digest: key, currency: c.currency, localAmount: amount, code, account }).catch(() => null);
    // Checked here too, so a bad signature costs a second and not a failed transaction.
    if (!sig || !sameAddress(contract.chain, recoverSigner(key, sig) ?? "", funds.signer)) return null;
    return { id, checkoutId: x.checkoutId, buyer: { id: x.buyer.id, name: x.buyer.name }, country: c.code, currency: c.currency, localAmount: amount, code, partnerId: p.id, account, key, terms, reserveSig: sig, stage: "reserving", createdAt: at, payBy, history: [{ at, what: "partner agreed" }] };
  }

  private view(o: LocalOrder): CustomerView {
    return { id: o.id, stage: o.stage, currency: o.currency, localAmount: o.localAmount, payBy: o.payBy, ...(o.stage === "waiting" || o.stage === "checking" ? { payTo: { ...o.account, code: o.code } } : {}) };
  }

  /** Where a customer's payment stands. Another customer's is "not found". */
  async status(id: string, buyerId: string): Promise<CustomerView> {
    const o = await this.ports.store.order(id);
    if (!o || o.buyer.id !== buyerId) throw new LocalError("NOT_FOUND", "payment not found");
    return this.view(await this.follow(o));
  }

  private move(id: string, from: LocalStage[], what: string, change: Partial<LocalOrder>): Promise<LocalOrder | null> {
    const at = this.ports.now();
    return this.ports.store.changeOrder(id, (o) => (from.includes(o.stage) ? { ...o, ...change, history: [...o.history, { at, what }] } : null));
  }

  /** The customer says they've sent it. It pays nobody; it keeps the dollars from going back. */
  async iPaid(id: string, buyerId: string): Promise<CustomerView> {
    const o = await this.ports.store.order(id);
    if (!o || o.buyer.id !== buyerId) throw new LocalError("NOT_FOUND", "payment not found");
    if (o.stage !== "waiting") return this.view(o);
    if (this.ports.now().getTime() > o.payBy.getTime() + MARK_GRACE - MINUTE) throw new LocalError("WAIT", "The time to pay has ended. If you sent the money, contact us and we'll trace it.");
    const next = (await this.move(id, ["waiting"], "customer says they paid", { stage: "checking", claimedAt: this.ports.now() })) as LocalOrder;
    await this.ports.send(`mark:${o.key}`, encodeLocalMark(o.key));
    return this.view(next);
  }

  /**
   * Money arrived in a partner's account: from their bank's own message, or typed in by the partner. The same checks
   * either way.
   */
  async arrived(partnerId: string, n: BankNotice): Promise<"paid" | "send back" | "person" | "unknown" | "used"> {
    const { store } = this.ports;
    const open = (await store.openForPartner(partnerId)).filter((o) => o.stage === "waiting" || o.stage === "checking" || ((o.stage === "dispute" || o.stage === "sendback") && (!o.notice || (o.notice.source === "partner" && n.source === "bank"))));
    // Money seen late still counts, and a bank's own message outranks what a partner typed.
    const seen = n.text.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const byCode = open.filter((o) => seen.includes(o.code));
    const byAmount = open.filter((o) => o.localAmount === n.amount && n.at.getTime() >= o.createdAt.getTime() - MINUTE);
    const o = byCode.length === 1 ? byCode[0] : byCode.length === 0 && byAmount.length === 1 ? byAmount[0] : undefined;
    if (!o) return "unknown";
    // Its own order may pick a message up again, in case we died halfway the first time. No other order ever can.
    if (o.notice?.id === n.id || !(await store.useNotice(partnerId, n.id, o.id))) return "used";
    const person = async (why: string) => {
      const d = await this.move(o.id, ["waiting", "checking", "dispute", "sendback"], why, { stage: "dispute", notice: n, why });
      if (o.stage === "waiting") await this.ports.send(`mark:${o.key}`, encodeLocalMark(o.key));
      this.ports.alert("dispute", d as LocalOrder);
      return "person" as const;
    };
    if (n.currency !== o.currency) return person("arrived in another currency");
    if (n.amount < o.localAmount) return person("less than agreed arrived");
    const who = sameName(o.buyer.name, n.sender, this.countries[o.country]);
    if (who === "no") {
      const b = await this.move(o.id, ["waiting", "checking", "dispute", "sendback"], "paid from someone else's account", { stage: "sendback", notice: n, why: "paid from someone else's account" });
      // Held as well: a partner who only says the name was wrong must not get the dollars back and keep the money too.
      await this.ports.send(`mark:${o.key}`, encodeLocalMark(o.key));
      this.ports.alert("sendback", b as LocalOrder);
      return "send back";
    }
    if (who === "unsure") return person("the sender's name isn't clearly the customer's");
    // Two servers may hold the same message: the first to write it goes on.
    let first = false;
    const at = this.ports.now();
    const checked = await store.changeOrder(o.id, (x) => {
      if (x.notice?.id === n.id || !["waiting", "checking", "dispute", "sendback"].includes(x.stage)) return null;
      first = true;
      return { ...x, stage: "checking", notice: n, ...(x.stage === "dispute" || x.stage === "sendback" ? { clearedAt: at } : {}), history: [...x.history, { at, what: "the money arrived" }] };
    });
    if (!first || !checked) return checked?.notice?.id === n.id ? "used" : "person";
    await this.payOut(checked);
    return "paid";
  }

  /** Asks the partner to sign that it arrived, then sends it in. Tried again on each tick until it's done. */
  private async payOut(o: LocalOrder): Promise<void> {
    const { contract, reader } = this.ports;
    // Lists change between the start and the end of a payment. The dollars wait for a person; they don't go back.
    if (!(await this.clear([o.terms.merchant, o.terms.partner]))) {
      const d = await this.move(o.id, ["checking"], "a wallet is on a sanctions list", { stage: "dispute", why: "a wallet is on a sanctions list" });
      if (d?.stage === "dispute" && o.stage === "checking") this.ports.alert("dispute", d);
      return;
    }
    let sig = o.confirmSig;
    if (!sig) {
      const digest = localReceivedDigest(contract, o.key);
      const given = await this.ports.partners.received(o.partnerId, { kind: "received", contract, terms: o.terms, orderId: o.id, digest, currency: o.currency, localAmount: o.localAmount, code: o.code, account: o.account }).catch(() => null);
      const signer = (await reader.partner(o.terms.partner)).signer;
      if (!given || !sameAddress(contract.chain, recoverSigner(digest, given) ?? "", signer)) return;
      sig = given;
      await this.move(o.id, ["checking", "dispute"], "partner confirmed", { confirmSig: sig });
    }
    await this.ports.send(`confirm:${o.key}`, encodeLocalConfirm(o.key, sig));
  }

  /** Brings our record into line with what the contract says, and takes the next step. */
  private async follow(o: LocalOrder): Promise<LocalOrder> {
    const now = this.ports.now();
    const held = await this.ports.reader.order(o.key);
    const same = held.state === "none" || (sameAddress(this.ports.contract.chain, held.merchant, o.terms.merchant) && held.amount === o.terms.amount && held.ref.toLowerCase() === o.terms.ref.toLowerCase());
    if (!same) throw new Error("the contract holds a different order under this name");
    const done = async (stage: "paid" | "closed", what: string) => {
      let first = false;
      const at = now;
      const r = await this.ports.store.changeOrder(o.id, (x) => (x.stage === "paid" || x.stage === "closed" ? null : ((first = true), { ...x, stage, endedAt: at, history: [...x.history, { at, what }] })));
      if (first && r) await this.score(o, stage);
      return r ?? o;
    };
    if (held.state === "paid") return done("paid", "the shop was paid");
    if (held.state === "returned") return done("closed", "the dollars went back to the partner");
    if (o.stage === "reserving") {
      const late = now.getTime() > o.createdAt.getTime() + RESERVE_WAIT;
      if (late) return (await this.move(o.id, ["reserving"], "the dollars weren't locked in time", { stage: "letgo" })) ?? o;
      if (held.state === "reserved") return (await this.move(o.id, ["reserving"], "dollars locked", { stage: "waiting", shownAt: now })) ?? o;
      await this.ports.send(`reserve:${o.key}`, encodeLocalReserve(o.terms, o.reserveSig));
      return o;
    }
    // A signed order can't be locked after its time to pay, so by then there is nothing left to undo.
    if (o.stage === "letgo" && held.state === "none" && now.getTime() > o.payBy.getTime() + MINUTE) return done("closed", "the dollars were never locked");
    if (held.state === "marked" && !o.markedAt) o = (await this.move(o.id, ["waiting", "checking", "sendback", "dispute"], "dollars held for this customer", { markedAt: new Date(held.markedAt * 1000) })) ?? o;
    if (o.stage === "checking") {
      if (o.notice) await this.payOut(o);
      else if (held.state === "reserved" && o.claimedAt) await this.ports.send(`mark:${o.key}`, encodeLocalMark(o.key));
      if (held.state === "marked" && now.getTime() > Math.max(held.markedAt * 1000, o.clearedAt?.getTime() ?? 0) + ANSWER) {
        const d = await this.move(o.id, ["checking"], "the partner didn't confirm in time", { stage: "dispute", why: "the customer says they paid; the partner hasn't confirmed" });
        if (d?.stage === "dispute") {
          if (!o.clearedAt) await this.ports.store.changePartner(o.partnerId, (p) => ({ ...p, missed: p.missed + 1 }));
          this.ports.alert("dispute", d);
        }
        return d ?? o;
      }
      return o;
    }
    if ((o.stage === "dispute" || o.stage === "sendback") && held.state === "reserved") await this.ports.send(`mark:${o.key}`, encodeLocalMark(o.key));
    if ((o.stage === "waiting" || o.stage === "letgo") && held.state === "reserved" && now.getTime() > o.payBy.getTime() + MARK_GRACE + MINUTE) await this.ports.send(`release:${o.key}`, encodeLocalRelease(o.key));
    return o;
  }

  /** What a person needs to settle each one, read against the contract as it stands. */
  async disputes(): Promise<Dispute[]> {
    const { store, reader, contract, decimals } = this.ports;
    return Promise.all(
      (await store.forPerson()).map(async (o) => {
        const [held, partner] = await Promise.all([reader.order(o.key).catch(() => null), store.partner(o.partnerId)]);
        const n = o.notice;
        const marked = held?.state === "marked" ? held.markedAt * 1000 : null;
        return {
          order: o,
          partner,
          cents: unitsToCentsCeil(o.terms.amount, decimals),
          penaltyCents: unitsToCentsCeil((o.terms.amount * PENALTY_BPS) / 10_000n, decimals),
          held: marked !== null,
          decideFrom: marked === null ? null : new Date(marked + ANSWER),
          canDecide: marked !== null && this.ports.now().getTime() > marked + ANSWER,
          returnsAt: marked === null ? null : new Date(marked + LAST_RESORT),
          checks: n ? { amount: n.currency === o.currency && n.amount >= o.localAmount, name: sameName(o.buyer.name, n.sender, this.countries[o.country]), code: n.text.toUpperCase().replace(/[^A-Z0-9]/g, "").includes(o.code) } : null,
          canConfirm: canConfirm(o, this.countries[o.country]),
          call: o.decision ? { chain: contract.chain, to: contract.address, data: encodeLocalResolve(o.key, o.decision.to === "shop") } : null,
        };
      }),
    );
  }

  /** The money that arrived is good after all: back to the partner to confirm, with no penalty and a fresh 30 minutes. */
  async askToConfirm(id: string, by: string, why: string): Promise<void> {
    const o = await this.ports.store.order(id);
    if (!o || o.stage !== "dispute") throw new LocalError("NOT_FOUND", "This one has already moved on.");
    if (!canConfirm(o, this.countries[o.country])) throw new LocalError("INVALID", "Only when the full amount was seen arriving, from an account that could be the customer's.");
    const { decision: _dropped, ...rest } = o;
    const next = await this.ports.store.changeOrder(id, (x) => (x.stage === "dispute" ? { ...rest, stage: "checking", clearedAt: this.ports.now(), history: [...x.history, { at: this.ports.now(), what: `${by} checked it and asked the partner to confirm: ${why}` }] } : null));
    if (next?.stage === "checking") await this.payOut(next);
  }

  /** Records what our team decided. The dollars move only when the resolver's group approves the same thing. */
  async decide(id: string, to: "shop" | "partner", by: string, why: string): Promise<void> {
    const o = await this.ports.store.order(id);
    const held = o && (await this.ports.reader.order(o.key));
    if (!o || (o.stage !== "dispute" && o.stage !== "sendback") || held?.state !== "marked") throw new LocalError("NOT_FOUND", "This one has already moved on, or its dollars aren't held yet.");
    if (this.ports.now().getTime() <= held.markedAt * 1000 + ANSWER) throw new LocalError("WAIT", "The partner still has time to answer.");
    const at = this.ports.now();
    await this.move(id, ["dispute", "sendback"], `${by} decided: ${to === "shop" ? "pay the shop" : "return the dollars to the partner"}. ${why}`, { decision: { at, by, to, why } });
  }

  /** Takes one payment's next step now instead of at the next tick. */
  async step(id: string): Promise<void> {
    const o = await this.ports.store.order(id);
    if (o && o.stage !== "paid" && o.stage !== "closed") await this.follow(o);
  }

  private async score(o: LocalOrder, stage: "paid" | "closed"): Promise<void> {
    const seconds = o.claimedAt || o.notice ? Math.max(0, (this.ports.now().getTime() - (o.claimedAt ?? (o.notice as BankNotice).at).getTime()) / 1000) : 0;
    // Paid without the partner's word: the resolver decided against them.
    const lost = stage === "paid" && !o.confirmSig && o.stage === "dispute";
    const p = await this.ports.store.changePartner(o.partnerId, (p) =>
      lost ? { ...p, lost: p.lost + 1, status: "paused" } : stage === "paid" ? { ...p, done: p.done + 1, seconds: Math.round(p.done ? p.seconds * 0.9 + seconds * 0.1 : seconds) } : p,
    );
    if (lost && p) this.ports.alert("partner", o);
  }

  /** Follows every open payment. One that can't be read now is tried again next time; it never stops the others. */
  async tick(limit = 200): Promise<{ failed: number }> {
    let failed = 0;
    for (const o of await this.ports.store.openOrders(limit)) await this.follow(o).catch(() => failed++);
    return { failed };
  }
}

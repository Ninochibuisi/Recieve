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
import { keccak_256 } from "@noble/hashes/sha3";
import { encodeLocalConfirm, encodeLocalMark, encodeLocalRelease, encodeLocalReserve, localOrderKey, localReceivedDigest, recoverSigner, type LocalContract, type LocalHeld, type LocalPartnerFunds } from "@recievr/chain";
import { sameAddress, unitsToCentsCeil } from "@recievr/core";
import { accountFor, candidates, localAmount, type Account, type Country, type Partner } from "./match.js";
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

/** What a partner is asked to put their name to, in words their own app can show and check. */
export type Ask = { orderId: string; key: string; digest: string; currency: string; localAmount: bigint; code: string; account: Account; amount: bigint; merchant: string; payBy: Date };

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
const LIMITS = { tries: 4, unpaidPerDay: 3 };
const PENALTY_BPS = 500n;

const hash = (x: unknown) => `0x${Buffer.from(keccak_256(new TextEncoder().encode(JSON.stringify(x)))).toString("hex")}`;

export type CustomerView = {
  id: string;
  stage: LocalStage;
  currency: string;
  localAmount: bigint;
  payBy: Date;
  /** Only once the partner's dollars are locked. */
  payTo?: Account & { code: string };
};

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
    const failed = new Set(recent.filter((o) => !o.shownAt).map((o) => o.partnerId));
    const all = (await this.offers(c, x.units, [x.merchant, ...(x.buyer.wallets ?? [])])).filter((p) => !failed.has(p.id));
    const offers = all.filter((p) => localAmount(x.units, this.ports.decimals, p.rate) <= x.agreed);
    if (all.length && !offers.length) throw new LocalError("BUSY", "The price just changed. Look at the new one and try again.");
    let tries = 0;
    for (const p of offers) {
      if (tries++ >= LIMITS.tries) break;
      const o = await this.askPartner(p, c, x);
      if (!o) continue;
      if (!(await store.addOrder(o))) throw new LocalError("BUSY", "You already have a payment open. Finish it first.");
      await this.ports.send(`reserve:${o.key}`, encodeLocalReserve(o.terms, o.reserveSig));
      return this.view(o);
    }
    throw new LocalError("NOBODY", "Nobody can take this payment right now. Try again in a few minutes, or pay another way.");
  }

  private async askPartner(p: Partner, c: Country, x: Parameters<LocalDesk["start"]>[0]): Promise<LocalOrder | null> {
    const { contract, decimals, now, reader } = this.ports;
    const funds = await reader.partner(p.wallet).catch(() => null);
    if (!funds || funds.free < x.units + (x.units * PENALTY_BPS) / 10_000n || funds.maxOrder < x.units) return null;
    const account = accountFor(p, c) as Account;
    const at = now();
    const payBy = new Date(Math.floor(at.getTime() / 1000 + c.payMinutes * 60) * 1000);
    const [id, code, amount] = [this.ports.id(), this.ports.code(), localAmount(x.units, decimals, p.rate)];
    const terms = { ref: x.ref, partner: p.wallet, merchant: x.merchant, amount: x.units, payBy: payBy.getTime() / 1000, terms: hash([id, c.currency, String(amount), account, code]) };
    const key = localOrderKey(contract, terms);
    const sig = await this.ports.partners.reserve(p.id, { orderId: id, key, digest: key, currency: c.currency, localAmount: amount, code, account, amount: x.units, merchant: x.merchant, payBy }).catch(() => null);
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
    const open = (await store.openForPartner(partnerId)).filter((o) => o.stage === "waiting" || o.stage === "checking");
    const seen = n.text.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const byCode = open.filter((o) => seen.includes(o.code));
    const byAmount = open.filter((o) => o.localAmount === n.amount && n.at.getTime() >= o.createdAt.getTime() - MINUTE);
    const o = byCode.length === 1 ? byCode[0] : byCode.length === 0 && byAmount.length === 1 ? byAmount[0] : undefined;
    if (!o) return "unknown";
    if (!(await store.useNotice(partnerId, n.id, o.id))) return "used";
    const person = async (why: string) => {
      const d = await this.move(o.id, ["waiting", "checking"], why, { stage: "dispute", notice: n, why });
      if (o.stage === "waiting") await this.ports.send(`mark:${o.key}`, encodeLocalMark(o.key));
      this.ports.alert("dispute", d as LocalOrder);
      return "person" as const;
    };
    if (n.currency !== o.currency) return person("arrived in another currency");
    if (n.amount < o.localAmount) return person("less than agreed arrived");
    const who = sameName(o.buyer.name, n.sender, this.countries[o.country]);
    if (who === "no") {
      const b = await this.move(o.id, ["waiting", "checking"], "paid from someone else's account", { stage: "sendback", notice: n, why: "paid from someone else's account" });
      // Held as well: a partner who only says the name was wrong must not get the dollars back and keep the money too.
      await this.ports.send(`mark:${o.key}`, encodeLocalMark(o.key));
      this.ports.alert("sendback", b as LocalOrder);
      return "send back";
    }
    if (who === "unsure") return person("the sender's name isn't clearly the customer's");
    const checked = await this.move(o.id, ["waiting", "checking"], "the money arrived", { stage: "checking", notice: n });
    if (!checked || checked.stage !== "checking") return "person";
    await this.payOut(checked);
    return "paid";
  }

  /** Asks the partner to sign that it arrived, then sends it in. Tried again on each tick until it's done. */
  private async payOut(o: LocalOrder): Promise<void> {
    const { contract, reader } = this.ports;
    let sig = o.confirmSig;
    if (!sig) {
      const digest = localReceivedDigest(contract, o.key);
      const given = await this.ports.partners.received(o.partnerId, { orderId: o.id, key: o.key, digest, currency: o.currency, localAmount: o.localAmount, code: o.code, account: o.account, amount: o.terms.amount, merchant: o.terms.merchant, payBy: o.payBy }).catch(() => null);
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
      if (held.state === "marked" && now.getTime() > held.markedAt * 1000 + ANSWER) {
        const d = await this.move(o.id, ["checking"], "the partner didn't confirm in time", { stage: "dispute", why: "the customer says they paid; the partner hasn't confirmed" });
        if (d?.stage === "dispute") {
          await this.ports.store.changePartner(o.partnerId, (p) => ({ ...p, missed: p.missed + 1 }));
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

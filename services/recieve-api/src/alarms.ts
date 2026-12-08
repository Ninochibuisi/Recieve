/**
 * The owner alerts from platform plan section 5.5, in one place: what is
 * worth waking someone for, worded so they know what to check, and each kind
 * at most once an hour so an attack can't bury them in email.
 *
 * Already alerted elsewhere: a decoy key or a ledger problem pauses money
 * going out (outflows.ts tells the owners); node providers disagreeing about
 * a payment (main.ts); owner dashboard sign-ins, passkeys and recovery
 * (owner.ts).
 */
import { isSignerPending, type ChainId, type WebhookEventType } from "@recieve/core";

export type Send = (subject: string, text: string) => void;

const HOUR = 60 * 60_000;
const dollars = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export class Alarms {
  private readonly last = new Map<string, number>();
  /** Per chain: when it was last read without an error. */
  private readonly watchedAt = new Map<ChainId, number>();

  constructor(
    private readonly send: Send,
    private readonly now: () => number = Date.now,
    private readonly cooldownMs = HOUR,
  ) {}

  /** Sends unless the same kind went out within the cooldown. True if sent. */
  raise(kind: string, subject: string, text: string): boolean {
    const t = this.now();
    if (t - (this.last.get(kind) ?? -Infinity) < this.cooldownMs) return false;
    this.last.set(kind, t);
    if (this.last.size > 1_000) this.last.delete(this.last.keys().next().value as string);
    this.send(subject, text);
    return true;
  }

  /** The signer said no, or couldn't be reached. "Not yet" (paused, waiting for approval) is normal and not alerted. */
  signerFailed(call: string, err: unknown): void {
    if (isSignerPending(err)) return;
    const why = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    this.raise(`signer:${call}`, "Recieve: the signer refused or failed a request", `The signer did not carry out a "${call}" request: ${why}\n\nIf the signer refused it, its own checks found something wrong with what it was asked to sign. Look at its log before anything else. Money already sent is unaffected.`);
  }

  /** Events sent to merchants that owners should hear about too. */
  event(merchantId: string, type: WebhookEventType, data: Record<string, unknown>): void {
    if (type === "project.payout_destination_added" || type === "project.payout_address_changed") {
      const address = String(data.address ?? data.new_address ?? "");
      // One email per new address, not per hour: each one is a possible way out for money.
      this.raise(`address:${merchantId}:${address}`, "Recieve: a new payout address was added", `Project ${merchantId} added a payout address on ${String(data.chain ?? "")}: ${address}\nIt can receive payouts from ${String(data.usable_from ?? "after the waiting period")}.\n\nIf nobody at that business expected this, pause the project's payouts from the owner dashboard now.`);
    }
    if (type === "payout.failed") this.raise(`payout-failed:${merchantId}`, "Recieve: a payout could not be sent", `A payout for project ${merchantId} failed and the amount went back to its balance (${String(data.payout_id ?? "")}). Check the signer and the hot wallet's balance.`);
  }

  unusualPayout(u: { merchantId: string; payoutId: string; cents: number; usualCents: number | null; chain: ChainId; to: string }): void {
    this.raise(
      `unusual:${u.payoutId}`,
      "Recieve: a payout far above normal was requested",
      `Project ${u.merchantId} asked to pay out ${dollars(u.cents)} on ${u.chain} to ${u.to} (${u.payoutId}). ${u.usualCents === null ? "It is the project's first payout." : `Its largest recent payout was ${dollars(u.usualCents)}.`}\n\nIf this doesn't look right, pause money going out from the owner dashboard while you check with the business.`,
    );
  }

  signInSurge(where: string, failuresPerMinute: number): void {
    this.raise(`surge:${where}`, `Recieve: a surge of failed sign-ins on the ${where}`, `At least ${failuresPerMinute} failed sign-in steps in a minute, from many places at once. New browsers now have to do a small proof of work; people who signed in before are not slowed. Nothing to do unless it goes on; check the logs for where it comes from.`);
  }

  /** After each read of a chain: ok, or the error. Alerts once a chain has gone `afterMs` without a good read. */
  watched(chain: ChainId, ok: boolean, afterMs = 10 * 60_000): void {
    const t = this.now();
    if (ok || !this.watchedAt.has(chain)) this.watchedAt.set(chain, ok ? t : (this.watchedAt.get(chain) ?? t));
    const since = this.watchedAt.get(chain) as number;
    if (!ok && t - since >= afterMs) this.raise(`watch:${chain}`, `Recieve: payments on ${chain} are not being watched`, `The server has not read ${chain} successfully for ${Math.round((t - since) / 60_000)} minutes. Payments made now are not lost (they are read when watching resumes), but customers are waiting. Check the node providers (RECIEVE_RPC_${chain.toUpperCase()}).`);
  }

  /** Blocks the watcher is behind the chain's head; alerts past `maxBlocks`. */
  behind(chain: ChainId, blocks: number, maxBlocks: number): void {
    if (blocks > maxBlocks) this.raise(`behind:${chain}`, `Recieve: watching ${chain} has fallen behind`, `The watcher is ${blocks} blocks behind ${chain}'s head. Payments are being recorded late. Check the node's speed and limits.`);
  }
}

/** The signer, watched: every refusal or failure goes to the alarms, then on to the caller unchanged. */
export function observeSigner<T extends object>(signer: T, alarms: Pick<Alarms, "signerFailed">): T {
  return new Proxy(signer, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        const r = (v as (...a: unknown[]) => unknown).apply(target, args);
        if (r instanceof Promise) return r.catch((err: unknown) => (alarms.signerFailed(String(prop), err), Promise.reject(err)));
        return r;
      };
    },
  });
}

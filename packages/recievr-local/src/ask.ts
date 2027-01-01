/**
 * What a partner's app is asked to sign, and the check it makes first. The app works out the signature's contents itself
 * from the words it shows. So a broken or hijacked server can't have it sign one thing while showing another.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { localOrderKey, localReceivedDigest, type LocalContract, type LocalTerms } from "@recievr/chain/local-sign";
import { localAmount, type Account } from "./match.js";

export type Ask = {
  /** reserve: set dollars aside. received: the customer's transfer arrived, so pay the business. */
  kind: "reserve" | "received";
  contract: LocalContract;
  terms: LocalTerms;
  digest: string;
  orderId: string;
  currency: string;
  localAmount: bigint;
  code: string;
  account: Account;
};

export const termsHash = (x: Pick<Ask, "orderId" | "currency" | "localAmount" | "code" | "account">): string =>
  `0x${bytesToHex(keccak_256(utf8ToBytes(JSON.stringify([x.orderId, x.currency, String(x.localAmount), x.account.method, x.account.bank, x.account.number, x.account.holder, x.code]))))}`;

/** True only when signing `digest` means exactly what the ask says, at the contract the app was built for. */
export function checkAsk(a: Ask, home: LocalContract, kind: Ask["kind"]): boolean {
  try {
    if (a.kind !== kind || a.contract.chain !== home.chain || a.contract.address.toLowerCase() !== home.address.toLowerCase()) return false;
    if (a.terms.terms.toLowerCase() !== termsHash(a)) return false;
    const key = localOrderKey(home, a.terms);
    return a.digest.toLowerCase() === (kind === "reserve" ? key : localReceivedDigest(home, key));
  } catch {
    return false;
  }
}

/**
 * True when reserving is a deal the partner already said yes to: at least their own price, into an account they know is
 * theirs, for no longer than an hour. Everything compared against comes from the partner's device, not from the server.
 */
export function fairAsk(a: Ask, mine: { rate: number; decimals: number; accounts: Account[]; now: Date }): boolean {
  const left = a.terms.payBy - mine.now.getTime() / 1000;
  return (
    a.localAmount >= localAmount(a.terms.amount, mine.decimals, mine.rate) &&
    left > 0 && left <= 3_600 &&
    mine.accounts.some((x) => x.method === a.account.method && x.bank === a.account.bank && x.number === a.account.number && x.holder === a.account.holder)
  );
}

/**
 * What this partner's app has agreed to and been told, so one "it arrived" can release one order only: the one it
 * reserved, for no more than what arrived. Kept on the device, out of a hijacked server's reach.
 */
export class Arrived {
  private readonly agreed = new Map<string, string>();
  private readonly said = new Map<string, { currency: string; amount: bigint; digest?: string }>();

  private key = (a: Ask) => localOrderKey(a.contract, a.terms);

  /** False for a second, different order under a number already used. Call once an ask is about to be signed. */
  reserve(a: Ask): boolean {
    const k = this.key(a);
    if ((this.agreed.get(a.orderId) ?? k) !== k) return false;
    this.agreed.set(a.orderId, k);
    return true;
  }

  /** The partner saw this much land in their bank for this order. */
  say(orderId: string, currency: string, amount: bigint): void {
    if (!this.said.has(orderId)) this.said.set(orderId, { currency, amount });
  }
  unsay(orderId: string): void {
    if (!this.said.get(orderId)?.digest) this.said.delete(orderId);
  }

  /** May this be signed? Use after `checkAsk`. */
  confirms(a: Ask): boolean {
    const s = this.said.get(a.orderId);
    if (!s || a.currency !== s.currency || a.localAmount > s.amount) return false;
    const k = this.key(a);
    if ((this.agreed.get(a.orderId) ?? k) !== k || (s.digest ?? a.digest) !== a.digest) return false;
    s.digest = a.digest;
    return true;
  }
}

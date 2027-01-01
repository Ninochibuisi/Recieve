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

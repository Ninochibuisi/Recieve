/**
 * What a partner's app is asked to sign, and the check it makes first. The app works out the signature's contents itself
 * from the words it shows. So a broken or hijacked server can't have it sign one thing while showing another.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { localOrderKey, localReceivedDigest, type LocalContract, type LocalTerms } from "@recievr/chain";
import { sameAddress } from "@recievr/core";
import type { Account } from "./match.js";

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
  `0x${Buffer.from(keccak_256(new TextEncoder().encode(JSON.stringify([x.orderId, x.currency, String(x.localAmount), x.account.method, x.account.bank, x.account.number, x.account.holder, x.code])))).toString("hex")}`;

/** True only when signing `digest` means exactly what the ask says, at the contract the app was built for. */
export function checkAsk(a: Ask, home: LocalContract, kind: Ask["kind"]): boolean {
  try {
    if (a.kind !== kind || a.contract.chain !== home.chain || !sameAddress(home.chain, a.contract.address, home.address)) return false;
    if (a.terms.terms.toLowerCase() !== termsHash(a)) return false;
    const key = localOrderKey(home, a.terms);
    return a.digest.toLowerCase() === (kind === "reserve" ? key : localReceivedDigest(home, key));
  } catch {
    return false;
  }
}

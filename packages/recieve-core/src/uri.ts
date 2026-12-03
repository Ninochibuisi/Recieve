/**
 * Payment links for QR codes. Scanning one fills in the address, the token
 * and the exact amount in the customer's wallet, so nothing is copied and
 * pasted: clipboard malware that swaps addresses has nothing to swap.
 *
 *   EVM:      EIP-681   ethereum:<token>@<chainId>/transfer?address=<to>&uint256=<units>
 *   Solana:   Solana Pay solana:<to>?amount=<decimal>&spl-token=<mint>&reference=<ref>
 *   Bitcoin:  BIP-21    bitcoin:<to>?amount=<decimal>   (also litecoin:, dogecoin:)
 *   Tron:     no widely supported standard; the QR holds the address only.
 */
import { formatUnits } from "./amounts.js";
import { chain, NATIVE, type Token } from "./catalog.js";

export type PaymentUriInput = {
  token: Token;
  to: string;
  /** Exact base units owed. */
  amount: bigint;
  /** Solana Pay reference key, so the payment can be found by it. */
  reference?: string;
  label?: string;
};

/** Exact decimal, never rounded: wallets send what the link says. */
const exact = (units: bigint, decimals: number): string => formatUnits(units, decimals, decimals);

export function paymentUri(p: PaymentUriInput): string | null {
  if (p.amount <= 0n) throw new RangeError("amount must be more than zero");
  const c = chain(p.token.chain);
  const native = p.token.address === NATIVE;
  switch (c.uriScheme) {
    case "ethereum":
      return native
        ? `ethereum:${p.to}@${c.evmChainId}?value=${p.amount}`
        : `ethereum:${p.token.address}@${c.evmChainId}/transfer?address=${p.to}&uint256=${p.amount}`;
    case "solana": {
      const q = new URLSearchParams({ amount: exact(p.amount, p.token.decimals) });
      if (!native) q.set("spl-token", p.token.address);
      if (p.reference) q.set("reference", p.reference);
      if (p.label) q.set("label", p.label);
      return `solana:${p.to}?${q.toString()}`;
    }
    case "bitcoin":
    case "litecoin":
    case "dogecoin": {
      const q = new URLSearchParams({ amount: exact(p.amount, p.token.decimals) });
      if (p.label) q.set("label", p.label);
      return `${c.uriScheme}:${p.to}?${q.toString()}`;
    }
    default:
      return null;
  }
}

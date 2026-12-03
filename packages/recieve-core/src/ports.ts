/**
 * What the Recieve API needs from the outside world. Each port has one job
 * so it can be replaced or run twice for a cross-check.
 */
import type { ChainId, Token } from "./catalog.js";
import type { TokenFacts } from "./policy.js";
import type { Route } from "./quote.js";
import type { ForwardPlan } from "./settlement.js";

export interface TokenScreeningPort {
  facts(chain: ChainId, address: string): Promise<TokenFacts | null>;
}

export interface RoutePort {
  /** Best route converting `amountIn` of `from` into `to`. Null when none exists. */
  route(from: Token, to: Token, amountIn: bigint): Promise<Route | null>;
}

export interface AddressScreeningPort {
  /** True when an address is on a sanctions list or tied to known theft. */
  isFlagged(chain: ChainId, address: string): Promise<boolean>;
}

/**
 * One wallet per company, derived from the signer's wallet branch by public
 * key only. Each company's money is kept apart on chain, so finding one
 * company's wallet tells nobody anything about another's.
 */
export interface VaultPort {
  /** The company wallet at `index` on `chain`, or null when this chain has no wallet branch. */
  address(chain: ChainId, index: number): string | null;
  /** Next unused company index. Never reused. */
  next(): Promise<number>;
}

export interface DepositAddressPort {
  /** Next unused deposit address, derived from an xpub. Never reused. */
  allocate(chain: ChainId, sessionId: string): Promise<{ address: string; derivationIndex: number }>;
}

/**
 * The signer service. It holds the keys, enforces its own policy and is the
 * only thing that moves funds. Recieve can ask; it cannot force.
 */
export interface SignerPort {
  /**
   * Swaps a payment on its deposit address and pays the result to
   * `recipient`: the company's own wallet at index `vault` on the signer's
   * wallet branch. The signer derives that index itself and refuses the swap
   * if the recipient isn't it. Without `vault`, the shared wallet.
   */
  convert(request: { idempotencyKey: string; chain: ChainId; from: Token; to: Token; amountIn: bigint; minOut: bigint; recipient: string; vault?: number }): Promise<{ txHash: string }>;
  forward(plan: ForwardPlan): Promise<{ txHash: string }>;
}

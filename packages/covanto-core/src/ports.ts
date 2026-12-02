/**
 * What the Covanto API needs from the outside world. Each port has one job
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

export interface DepositAddressPort {
  /** Next unused deposit address, derived from an xpub. Never reused. */
  allocate(chain: ChainId, sessionId: string): Promise<{ address: string; derivationIndex: number }>;
}

/**
 * The signer service. It holds the keys, enforces its own policy and is the
 * only thing that moves funds. Covanto can ask; it cannot force.
 */
export interface SignerPort {
  convert(request: { idempotencyKey: string; chain: ChainId; from: Token; to: Token; amountIn: bigint; minOut: bigint }): Promise<{ txHash: string }>;
  forward(plan: ForwardPlan): Promise<{ txHash: string }>;
}

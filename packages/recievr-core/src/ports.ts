/**
 * What the Recievr API needs from the outside world. Each port has one job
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
  /** The address at this index on `chain`, or null when the server has no key for it. */
  addressAt?(chain: ChainId, index: number): string | null;
}

/**
 * The signer service. It holds the keys, enforces its own policy and is the
 * only thing that moves funds. Recievr can ask; it cannot force.
 */
/**
 * The signer's "not yet": held for a person's passkey approval, a network fee
 * top-up in flight, fees above its cap or a daily budget reached. Not a
 * failure: ask again later with the same request.
 */
export class SignerPending extends Error {
  readonly name = "SignerPending";
  constructor(
    readonly reason: string,
    readonly kind: string,
    readonly approvalId?: string,
  ) {
    super(`waiting on the signer: ${reason}`);
  }
}

/** True for SignerPending, across package copies. */
export const isSignerPending = (e: unknown): e is SignerPending => e instanceof Error && e.name === "SignerPending";

export interface SignerPort {
  /**
   * Swaps a payment on its deposit address and pays the result to
   * `recipient`: the company's own wallet at index `vault` on the signer's
   * wallet branch. The signer derives that index itself and refuses the swap
   * if the recipient isn't it. Without `vault`, the shared wallet.
   */
  /**
   * Converts a payment where it landed. `source` is the deposit address holding it and its index under the
   * deposit key, so the signer can derive that one address's key and nothing else.
   */
  convert(request: { idempotencyKey: string; chain: ChainId; from: Token; to: Token; amountIn: bigint; minOut: bigint; recipient: string; vault?: number; source?: { address: string; index: number } }): Promise<{ txHash: string }>;
  /**
   * A payment already in the settlement coin, sitting on its deposit address: moves exactly `amount` of
   * `token` from `source` (derived by the signer from `index`, and checked) to `recipient`, the company
   * wallet at `vault` or the shared one. The signer funds the exact gas from the hot wallet first. Nothing
   * is ever forwarded from the company wallet before this has landed on chain.
   */
  collect?(request: { idempotencyKey: string; chain: ChainId; token: Token; amount: bigint; source: { address: string; index: number }; recipient: string; vault?: number }): Promise<{ txHash: string }>;
  forward(plan: ForwardPlan): Promise<{ txHash: string }>;
  /**
   * Bitcoin-style networks: spends exactly these outputs, all on the checkout's deposit address (the signer
   * derives its key from `index` and checks each output against two data services), in one transaction paying
   * `feeAmount` to `feeTo` and the rest, less the network fee, to `to`. The network fee may not pass
   * `maxNetworkFee`; the signer refuses rather than pay more. Returns what the business receives.
   */
  sweep?(request: { idempotencyKey: string; chain: ChainId; inputs: { txid: string; vout: number; amount: bigint; address: string; index: number }[]; to: string; feeTo: string; feeAmount: bigint; maxNetworkFee: bigint }): Promise<{ txHash: string; merchantAmount: bigint; networkFee: bigint }>;
  /**
   * Tunnel payments: asks the relayer key (network fees only, it holds no
   * customer money) to push what arrived at a one-time forwarder address on
   * to the merchant, converting `tokenIn` for at least `minOut` first when it
   * isn't the merchant's own token. The contract only ever pays the merchant
   * and Recievr's fixed fee.
   */
  flush?(request: { idempotencyKey: string; chain: ChainId; intent: TunnelIntent; tokenIn: Token; amountIn: bigint; minOut: bigint }): Promise<{ txHash: string }>;
  /**
   * Solana: pays a checkout straight from its own deposit address, in one transaction that sends `toAmount` to the
   * business and `feeAmount` to Recievr's fee address, or does nothing. The signer derives the source from `index`
   * and refuses if it isn't `address`, pays only its own configured fee address, and never signs a second
   * transaction for the same key while the first could still land. Asked again with the same key, it answers with
   * the transaction that stands, so asking twice can never pay twice.
   */
  payDirect?(request: { idempotencyKey: string; chain: ChainId; token: Token; source: { address: string; index: number }; to: string; toAmount: bigint; feeTo: string; feeAmount: bigint }): Promise<{ txHash: string }>;
}

/** What a one-time forwarder address is for: this checkout, this merchant, this token. */
export type TunnelIntent = { ref: string; merchant: string; token: string };

/** Payments that go straight to the merchant through the tunnel contracts. */
export interface TunnelPort {
  /** The one-time forwarder address for this intent on `chain`, or null when the chain has no tunnel. */
  address(chain: ChainId, intent: TunnelIntent): string | null;
  /** The factory that makes forwarders on `chain`. The merchant needs it, with the intent, to take back a wrong coin. */
  factory?(chain: ChainId): string | null;
}

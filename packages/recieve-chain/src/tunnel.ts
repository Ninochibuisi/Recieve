/**
 * Talking to the tunnel contracts (packages/recieve-contracts): payments go
 * straight from the customer to the merchant, with Recieve's fixed 0.5% fee
 * split off on chain. Recieve never holds the money.
 *
 *  - Wallet payments: the customer's own transaction calls the router.
 *  - Address payments: each checkout gets a one-time forwarder address,
 *    worked out in advance from the factory and the checkout. Whatever
 *    arrives can only be pushed on to the merchant.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { toChecksumAddress } from "@recieve/core";
import { encAddress, encUint, selector } from "./abi.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));

/** What one forwarder address is for. */
export type Intent = { ref: string; merchant: string; token: string };

/** What one router payment pays. `amount` is what the merchant is owed before the fee. */
export type RouterPayment = { ref: string; merchant: string; token: string; amount: bigint; deadline: number };

function encRef(ref: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(ref)) throw new RangeError("reference must be 32 bytes");
  return ref.slice(2).toLowerCase();
}

const encIntent = (i: Intent) => `${encRef(i.ref)}${encAddress(i.merchant)}${encAddress(i.token)}`;
const encPayment = (p: RouterPayment) => `${encRef(p.ref)}${encAddress(p.merchant)}${encAddress(p.token)}${encUint(p.amount)}${encUint(BigInt(p.deadline))}`;

function encBytes(h: string): string {
  const raw = h.replace(/^0x/, "").toLowerCase();
  if (raw.length % 2 !== 0 || !/^[0-9a-f]*$/.test(raw)) throw new RangeError("not hex bytes");
  const len = raw.length / 2;
  return `${encUint(BigInt(len))}${raw.padEnd(Math.ceil(len / 32) * 64, "0")}`;
}

/** keccak256(abi.encode(intent)): the forwarder's salt and its stored check. */
export function intentHash(i: Intent): string {
  return `0x${hex(keccak_256(bytes(encIntent(i))))}`;
}

/** The forwarder implementation the factory created in its constructor (its first contract, nonce 1). */
export function forwarderImplementation(factory: string): string {
  const rlp = `d694${factory.slice(2).toLowerCase()}01`;
  return toChecksumAddress(`0x${hex(keccak_256(bytes(rlp))).slice(24)}`);
}

/** The one-time payment address for a checkout. Same result as the factory's addressOf. */
export function forwarderAddress(factory: string, i: Intent): string {
  const impl = forwarderImplementation(factory).slice(2).toLowerCase();
  const init = `3d602d80600a3d3981f3363d3d373d3d3d363d73${impl}5af43d82803e903d91602b57fd5bf3`;
  const codeHash = hex(keccak_256(bytes(init)));
  const h = hex(keccak_256(bytes(`ff${factory.slice(2).toLowerCase()}${intentHash(i).slice(2)}${codeHash}`)));
  return toChecksumAddress(`0x${h.slice(24)}`);
}

const INTENT = "(bytes32,address,address)";
const PAYMENT = "(bytes32,address,address,uint256,uint256)";

/** factory.flush(intent): anyone may call it; the money can only reach the merchant. */
export const encodeFlush = (i: Intent) => `0x${selector(`flush(${INTENT})`)}${encIntent(i)}`;

/** factory.flushSwap(intent, tokenIn, path, minOut): the relayer or the merchant. */
export function encodeFlushSwap(i: Intent, tokenIn: string, path: string, minOut: bigint): string {
  return `0x${selector(`flushSwap(${INTENT},address,bytes,uint256)`)}${encIntent(i)}${encAddress(tokenIn)}${encUint(192n)}${encUint(minOut)}${encBytes(path)}`;
}

/** router.pay(payment): the customer pays in the merchant's own token. Needs an allowance for `amount`. */
export const encodeRouterPay = (p: RouterPayment) => `0x${selector(`pay(${PAYMENT})`)}${encPayment(p)}`;

/** router.payWithSwap(payment, tokenIn, amountIn, path): any other coin; zero address for the network's own coin. */
export function encodeRouterPayWithSwap(p: RouterPayment, tokenIn: string, amountIn: bigint, path: string): string {
  return `0x${selector(`payWithSwap(${PAYMENT},address,uint256,bytes)`)}${encPayment(p)}${encAddress(tokenIn)}${encUint(amountIn)}${encUint(256n)}${encBytes(path)}`;
}

/** Topic of the router's Paid event. */
export const PAID_TOPIC = `0x${hex(keccak_256(new TextEncoder().encode("Paid(bytes32,address,address,address,uint256,uint256)")))}`;
/** Topic of the factory's Forwarded event. */
export const FORWARDED_TOPIC = `0x${hex(keccak_256(new TextEncoder().encode("Forwarded(bytes32,address,address,address,uint256,uint256,address,uint256)")))}`;

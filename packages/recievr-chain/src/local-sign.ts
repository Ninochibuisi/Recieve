/**
 * What a payment partner signs, and the calls their own wallet makes. Nothing here needs a server, so the partner's app
 * works it out itself, in the browser.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";
import { CHAINS, type ChainId } from "@recievr/core/catalog";
import { encAddress, encUint, selector } from "./abi.js";

const hex = bytesToHex;
const bytes = (h: string) => hexToBytes(h.replace(/^0x/, ""));
const text = (s: string) => hex(keccak_256(utf8ToBytes(s)));
export const word = (x: string, what: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(x)) throw new RangeError(`${what} must be 32 bytes`);
  return x.slice(2).toLowerCase();
};

export type LocalTerms = { ref: string; partner: string; merchant: string; amount: bigint; payBy: number; terms: string };
export type LocalContract = { chain: ChainId; address: string };

const ORDER = text("Order(bytes32 ref,address partner,address merchant,uint256 amount,uint256 payBy,bytes32 terms)");
const RECEIVED = text("Received(bytes32 order)");
const DOMAIN = text("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
export const TUPLE = "(bytes32,address,address,uint256,uint256,bytes32)";

export const encTerms = (o: LocalTerms) => `${word(o.ref, "reference")}${encAddress(o.partner)}${encAddress(o.merchant)}${encUint(o.amount)}${encUint(BigInt(o.payBy))}${word(o.terms, "terms")}`;

function typed(c: LocalContract, struct: string): string {
  const id = CHAINS[c.chain].evmChainId;
  if (!id) throw new RangeError(`${c.chain} has no contracts`);
  const domain = hex(keccak_256(bytes(`${DOMAIN}${text("Recievr Local")}${text("1")}${encUint(BigInt(id))}${encAddress(c.address)}`)));
  return `0x${hex(keccak_256(bytes(`1901${domain}${hex(keccak_256(bytes(struct)))}`)))}`;
}
/** What the partner signs to set dollars aside, and the order's name from then on. */
export const localOrderKey = (c: LocalContract, o: LocalTerms) => typed(c, `${ORDER}${encTerms(o)}`);
/** What the partner signs to say the customer's transfer arrived. */
export const localReceivedDigest = (c: LocalContract, key: string) => typed(c, `${RECEIVED}${word(key, "order")}`);

/* The partner's own wallet. These never go through Recievr. */
export const encodeApprove = (spender: string, amount: bigint) => `0x${selector("approve(address,uint256)")}${encAddress(spender)}${encUint(amount)}`;
export const encodeLocalDeposit = (amount: bigint) => `0x${selector("deposit(uint256)")}${encUint(amount)}`;
export const encodeLocalWithdraw = (amount: bigint) => `0x${selector("withdraw(uint256)")}${encUint(amount)}`;
/** The working key their app holds, and the most it can ever commit, in an order and in a day. */
export const encodeLocalSetSigner = (signer: string, maxOrder: bigint, maxDay: bigint) => `0x${selector("setSigner(address,uint128,uint128)")}${encAddress(signer)}${encUint(maxOrder)}${encUint(maxDay)}`;

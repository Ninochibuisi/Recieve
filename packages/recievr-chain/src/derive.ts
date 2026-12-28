/**
 * Deposit addresses derived from an extended public key (xpub).
 *
 * The server holds only the xpub, which can derive addresses but cannot
 * spend from them: a full breach of the API moves no funds. Each payment
 * gets the next unused index, so an address is never reused.
 *
 * Supported: EVM chains and Tron (secp256k1 keys), Bitcoin and Litecoin
 * native segwit, Dogecoin legacy. Solana uses ed25519, which can't derive
 * public children, so Solana deposits need a different scheme (not offered).
 */
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base58check, bech32 } from "@scure/base";
import { HDKey } from "@scure/bip32";
import { CHAINS, toChecksumAddress, type ChainId, type DepositAddressPort } from "@recievr/core";

const b58c = base58check(sha256);
const hash160 = (b: Uint8Array) => ripemd160(sha256(b));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

function evmBytes(compressed: Uint8Array): Uint8Array {
  const full = secp256k1.Point.fromBytes(compressed).toBytes(false); // 65 bytes, 0x04 prefix
  return keccak_256(full.subarray(1)).subarray(12);
}

/** Address on `chain` for a child public key. */
export function addressFor(chain: ChainId, compressedPubKey: Uint8Array): string {
  const fam = CHAINS[chain].family;
  if (fam === "evm") return toChecksumAddress(`0x${hex(evmBytes(compressedPubKey))}`);
  if (fam === "tron") return b58c.encode(Uint8Array.from([0x41, ...evmBytes(compressedPubKey)]));
  if (chain === "bitcoin" || chain === "litecoin") {
    const words = bech32.toWords(hash160(compressedPubKey));
    return bech32.encode(chain === "bitcoin" ? "bc" : "ltc", [0, ...words]);
  }
  if (chain === "dogecoin") return b58c.encode(Uint8Array.from([0x1e, ...hash160(compressedPubKey)]));
  throw new RangeError(`no xpub derivation for ${chain}`);
}

export type XpubConfig = Partial<Record<ChainId, string>>;

/**
 * Allocates the next address for each chain from its xpub. Indexes come from
 * a counter the caller persists, keyed by the xpub itself, not the chain:
 * EVM chains usually share one xpub, and a per-chain counter would give the
 * same address on Arbitrum and Base to two different customers.
 */
export class XpubAddresses implements DepositAddressPort {
  private readonly keys = new Map<ChainId, HDKey>();
  private readonly counterKey = new Map<ChainId, string>();

  constructor(
    xpubs: XpubConfig,
    private readonly nextIndex: (counter: string) => Promise<number>,
  ) {
    for (const [chain, xpub] of Object.entries(xpubs) as [ChainId, string][]) {
      const key = HDKey.fromExtendedKey(xpub);
      if (key.privateKey) throw new Error(`refusing a private extended key for ${chain}: give the server an xpub only`);
      this.keys.set(chain, key);
      this.counterKey.set(chain, `xpub:${hex(sha256(new TextEncoder().encode(xpub))).slice(0, 24)}`);
    }
  }

  supports(chain: ChainId): boolean {
    return this.keys.has(chain);
  }

  derive(chain: ChainId, index: number): string {
    const key = this.keys.get(chain);
    if (!key) throw new RangeError(`no xpub configured for ${chain}`);
    if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) throw new RangeError("index out of range");
    const child = key.deriveChild(index);
    if (!child.publicKey) throw new Error("derivation failed");
    return addressFor(chain, child.publicKey);
  }

  addressAt(chain: ChainId, index: number): string | null {
    return this.keys.has(chain) ? this.derive(chain, index) : null;
  }

  async allocate(chain: ChainId): Promise<{ address: string; derivationIndex: number }> {
    const index = await this.nextIndex(this.counterKey.get(chain) as string);
    return { address: this.derive(chain, index), derivationIndex: index };
  }
}

/**
 * The signer's check before moving any company's money: is `address` really
 * company wallet `index` on the signer's own company-wallet branch? The
 * signer derives it from its own key; it never takes Recievr's word for it.
 * A swap paying anywhere else, or a payout leaving from anywhere else, is refused.
 */
export function isVaultAddress(chain: ChainId, branchXpub: string, index: number, address: string): boolean {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) return false;
  const d = new XpubAddresses({ [chain]: branchXpub }, async () => 0);
  const own = d.derive(chain, index);
  return CHAINS[chain].family === "evm" ? own.toLowerCase() === address.toLowerCase() : own === address;
}

/** How many addresses of a wallet are searched for the merchant's own. Wallets show their first ones. */
export const SETTLEMENT_XPUB_SCAN = 20;

/**
 * Proves a merchant's extended public key is the wallet they gave as their
 * payout address, before any payment is sent to addresses made from it.
 * Payouts go to children 0, 1, 2… of the key that is stored, so that key must
 * be the wallet's receiving branch: the address the merchant gave has to be
 * one of its first children. Wallets often export the account key, one level
 * up; then the receiving branch is its child 0, and that is what is returned
 * to store. A key from another wallet, another coin or the wrong level
 * returns null: paying out from it would send money to addresses the
 * merchant's wallet never shows. A private key throws.
 */
export function settlementXpubFor(chain: ChainId, xpub: string, address: string, scan = SETTLEMENT_XPUB_SCAN): string | null {
  const key = HDKey.fromExtendedKey(xpub);
  if (key.privateKey) throw new Error("that is a private key: give the extended public key only");
  const evm = CHAINS[chain].family === "evm";
  const same = (a: string) => (evm ? a.toLowerCase() === address.toLowerCase() : a === address);
  const holds = (branch: HDKey) => {
    for (let i = 0; i < scan; i++) {
      const child = branch.deriveChild(i);
      if (child.publicKey && same(addressFor(chain, child.publicKey))) return true;
    }
    return false;
  };
  if (holds(key)) return key.publicExtendedKey;
  const receiving = key.deriveChild(0);
  if (holds(receiving)) return receiving.publicExtendedKey;
  return null;
}

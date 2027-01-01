/** A pretend Solana, and nodes that can lie about it. Shared by the watcher's tests and the server's. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { JsonRpc, SOLANA_COINS, SOLANA_MAINNET_GENESIS, SolanaNode, depositAddressMessage, tokenAccountOf } from "../src/index.js";

export const [USDC, USDT] = SOLANA_COINS as [string, string];
export const key = (n: number) => {
  const secret = new Uint8Array(32).fill(n);
  return { secret, address: base58.encode(ed25519.getPublicKey(secret)) };
};
export const SIGNER = key(1), DEP = key(2), PAYER = key(3), SHOP = key(4), FEE = key(5), OTHER = key(6);
export const ATA = tokenAccountOf(DEP.address, USDC);
export const txid = (n: number) => base58.encode(new Uint8Array(64).fill(n).fill(n >> 8, 0, 2).fill(7, 60));

const sign = (secret: Uint8Array, m: string) => base58.encode(ed25519.sign(new TextEncoder().encode(m), secret));
export const attest = (i: number, dep = DEP, signer = SIGNER) => ({ address: dep.address, attestation: sign(signer.secret, depositAddressMessage(i, dep.address)), possession: sign(dep.secret, depositAddressMessage(i, dep.address)) });

type Bal = { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } };
export type Tx = { id: string; slot: number; err: unknown; keys: { pubkey: string; signer: boolean }[]; pre: Bal[] | null; post: Bal[] | null; final: boolean };
export type Net = { txs: Tx[]; slot: number; wallets: Set<string>; genesis: string; down?: boolean; edit?: (t: Tx) => Tx | null };
export const net = (): Net => ({ txs: [], slot: 1_000, wallets: new Set([SHOP.address, FEE.address]), genesis: SOLANA_MAINNET_GENESIS });
export function node(n: Net): SolanaNode {
  const see = (t: Tx) => (n.edit ? n.edit(t) : t);
  const answer = (method: string, p: unknown[]): unknown => {
    if (n.down) throw new Error("down");
    const cfg = (p[1] ?? p[0] ?? {}) as { commitment?: string; until?: string; before?: string; limit?: number };
    if (method === "getSlot") return n.slot;
    if (method === "getGenesisHash") return n.genesis;
    if (method === "getAccountInfo") return { value: n.wallets.has(p[0] as string) ? { owner: "11111111111111111111111111111111", executable: false, data: ["", "base64"], lamports: 5 } : p[0] === ATA ? { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", executable: false, data: ["AAAA", "base64"], lamports: 5 } : null };
    if (method === "getMultipleAccounts")
      return { value: (p[0] as string[]).map((a) => {
        let sum: bigint | null = null;
        for (const t0 of n.txs) { const t = see(t0); if (!t || t.err) continue; for (const b of t.post ?? []) if (t.keys[b.accountIndex]?.pubkey === a) sum = BigInt(b.uiTokenAmount.amount); }
        return sum === null ? null : { data: { parsed: { info: { tokenAmount: { amount: sum.toString() } } } } };
      }) };
    if (method === "getTransaction") {
      const t0 = n.txs.find((x) => x.id === p[0]);
      const t = t0 && see(t0);
      if (!t || (cfg.commitment === "finalized" && !t.final)) return null;
      return { slot: t.slot, transaction: { signatures: [t.id], message: { accountKeys: t.keys } }, meta: { err: t.err, preTokenBalances: t.pre, postTokenBalances: t.post } };
    }
    if (method === "getSignaturesForAddress") {
      let l = n.txs.filter((t) => t.keys.some((k) => k.pubkey === p[0])).reverse();
      if (cfg.before) l = l.slice(l.findIndex((t) => t.id === cfg.before) + 1);
      if (cfg.until && l.some((t) => t.id === cfg.until)) l = l.slice(0, l.findIndex((t) => t.id === cfg.until));
      return l.slice(0, cfg.limit).map((t) => ({ signature: t.id, slot: t.slot, err: t.err, confirmationStatus: t.final ? "finalized" : "confirmed" }));
    }
    throw new Error(method);
  };
  const fetchImpl = (async (_u: unknown, init: RequestInit) => {
    const b = JSON.parse(init.body as string);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: answer(b.method, b.params) }));
  }) as unknown as typeof fetch;
  return new SolanaNode(new JsonRpc(["https://node.test"], { fetchImpl, maxBytes: 8_000_000 }));
}
let seq = 1;
export const nextId = () => txid(++seq);
/** A payment of `amount` to DEP's token account. */
export function pay(n: Net, amount: bigint, over: Partial<Tx> & { mint?: string; to?: string; owner?: string | null; from?: string } = {}): Tx {
  const mint = over.mint ?? USDC, owner = over.owner === undefined ? DEP.address : over.owner;
  const to = over.to ?? tokenAccountOf(DEP.address, mint), from = over.from ?? PAYER.address;
  const before = n.txs.filter((t) => !t.err).flatMap((t) => (t.post ?? []).filter((b) => t.keys[b.accountIndex]?.pubkey === to)).at(-1)?.uiTokenAmount.amount;
  const t: Tx = {
    id: txid(++seq), slot: n.slot, err: null, final: false,
    keys: [{ pubkey: from, signer: true }, { pubkey: tokenAccountOf(from, mint), signer: false }, { pubkey: to, signer: false }],
    pre: [{ accountIndex: 1, mint, owner: from, uiTokenAmount: { amount: "900000000000" } }, ...(before ? [{ accountIndex: 2, mint, owner: DEP.address, uiTokenAmount: { amount: before } }] : [])],
    post: [{ accountIndex: 1, mint, owner: from, uiTokenAmount: { amount: (900_000_000_000n - amount).toString() } }, { accountIndex: 2, mint, ...(owner ? { owner } : {}), uiTokenAmount: { amount: (BigInt(before ?? 0) + amount).toString() } }],
    ...over,
  };
  n.txs.push(t);
  return t;
}

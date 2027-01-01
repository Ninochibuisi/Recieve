/** Solana, attacked: fake addresses, lying nodes, failed payments, dust floods. Vectors come from Solana's own library. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SignerAddresses, SolanaWatcher, checkAttestedAddress, checkSolanaNodes, isOnCurve, isSolanaTxId, tokenAccountOf, type SolanaDeposit } from "../src/index.js";
import { ATA, DEP, FEE, OTHER, PAYER, SHOP, SIGNER, USDC, USDT, attest, net, nextId, node, pay, txid, type Net, type Tx } from "./solana-net.js";

test("a wallet's token account matches Solana's own library", () => {
  assert.equal(tokenAccountOf("9RgLusFPe3jZRBBK8LG49HngbRyT5XESKmydbP1G9YQR", USDC), "6CE5Rkrdktc4qDCBZfxKi7NLyQ9w5qdrSin3dbPHhXHA");
  assert.equal(tokenAccountOf("9RgLusFPe3jZRBBK8LG49HngbRyT5XESKmydbP1G9YQR", USDT), "3MdKEJxpbHqF36Q1EJTTvLWqwko7rg6gKp2HRYUs17cf");
  assert.ok(isOnCurve(DEP.address) && !isOnCurve(ATA));
  assert.deepEqual([USDC, USDT], ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
});

/* ---------- addresses ---------- */

test("ATTACK: an address is refused unless our signer made it, for this index, and can spend from it", async () => {
  assert.equal(checkAttestedAddress(SIGNER.address, 7, attest(7)), DEP.address);
  const good = attest(7);
  const bad: [string, object][] = [
    ["a thief's address with a thief's signatures", attest(7, OTHER, OTHER)],
    ["the address swapped, signatures kept", { ...good, address: OTHER.address }],
    ["swapped, and proven by the thief", { ...attest(7, OTHER, OTHER), attestation: good.attestation }],
    ["another index replayed", attest(8)],
    ["no proof it can be spent from", { ...good, possession: good.attestation }],
    ["missing signatures", { address: DEP.address }],
    ["a token account, which nobody holds a key for", { ...good, address: ATA }],
    ["the signer's identity key itself", attest(7, SIGNER)],
    ["not an address", { ...good, address: "0x1234" }],
  ];
  for (const [why, r] of bad) assert.throws(() => checkAttestedAddress(SIGNER.address, 7, r as never), /refusing a Solana address/, why);
  let n = 6;
  const a = new SignerAddresses(SIGNER.address, async (i) => attest(i), async () => ++n);
  assert.deepEqual(await a.allocate(), { address: DEP.address, derivationIndex: 7 });
  await assert.rejects(new SignerAddresses(SIGNER.address, async () => attest(1), async () => 2).allocate(), /refusing/);
  assert.throws(() => new SignerAddresses(ATA, async () => attest(1), async () => 1), /isn't a Solana public key/);
});

function setup() {
  const a = net();
  const b: Net = { ...a, txs: a.txs, wallets: a.wallets };
  const why: string[] = [];
  return { a, b, why, w: new SolanaWatcher(node(a), node(b), { held: (x) => why.push(x.reason) }) };
}
const credited = (l: SolanaDeposit[]) => l.filter((x) => x.canonical && x.depth >= 32).reduce((s, x) => s + x.amount, 0n);

test("a payment shows at once, and counts only when final on both providers", async () => {
  const s = setup();
  const t = pay(s.a, 25_000_000n);
  s.a.slot += 5;
  const [seen] = await s.w.poll([DEP.address]);
  assert.deepEqual([seen!.to, seen!.txHash, seen!.token, seen!.amount, seen!.depth, seen!.senders], [DEP.address, t.id, USDC, 25_000_000n, 5, [PAYER.address]]);
  s.a.slot += 500;
  const late = await s.w.poll([DEP.address]);
  assert.ok(late.every((x) => x.depth < 32), "however old, not final is not final");
  t.final = true;
  const [done] = await s.w.poll([DEP.address]);
  assert.deepEqual([done!.depth, done!.amount, done!.logIndex], [32, 25_000_000n, seen!.logIndex]);
  assert.deepEqual(await s.w.poll([DEP.address]), [], "reported once");
});

test("ATTACK: one provider alone can never make a payment count", async () => {
  const lies: [string, (t: Tx) => Tx | null][] = [
    ["the second doesn't know it", () => null],
    ["a smaller amount", (t) => ({ ...t, post: t.post!.map((b) => (b.accountIndex === 2 ? { ...b, uiTokenAmount: { amount: "1" } } : b)) })],
    ["another slot", (t) => ({ ...t, slot: t.slot + 1 })],
    ["it failed", (t) => ({ ...t, err: { InstructionError: [0, "x"] } })],
    ["another sender", (t) => ({ ...t, keys: [{ pubkey: OTHER.address, signer: true }, ...t.keys.slice(1)] })],
    ["not final", (t) => ({ ...t, final: false })],
  ];
  for (const [why, edit] of lies) {
    const s = setup();
    pay(s.a, 25_000_000n, { final: true });
    s.b.edit = edit;
    for (let i = 0; i < 3; i++) assert.equal(credited(await s.w.poll([DEP.address])), 0n, why);
    assert.ok(s.why.length > 0, why);
    delete s.b.edit;
    assert.equal(credited(await s.w.poll([DEP.address])), 25_000_000n, `${why}: counts once they agree`);
  }
  const s = setup();
  pay(s.a, 25_000_000n, { final: true });
  s.b.down = true;
  assert.equal(credited(await s.w.poll([DEP.address])), 0n);
});

test("ATTACK: failed payments, fake coins, someone else's account and unnamed owners never count", async () => {
  const s = setup();
  pay(s.a, 25_000_000n, { final: true, err: { InstructionError: [1, "InsufficientFunds"] } });
  // A made-up coin called USDC, sent to an account at the same wallet.
  pay(s.a, 25_000_000n, { final: true, mint: OTHER.address, to: tokenAccountOf(DEP.address, OTHER.address) });
  pay(s.a, 25_000_000n, { final: true, to: tokenAccountOf(OTHER.address, USDC), owner: OTHER.address });
  assert.deepEqual(await s.w.poll([DEP.address]), []);
  // Our account, but the node leaves out or changes who owns it.
  pay(s.a, 25_000_000n, { final: true, owner: null });
  assert.deepEqual(await s.w.poll([DEP.address]), []);
  assert.ok(s.why.some((x) => /who owns/.test(x)));
  const z = setup();
  pay(z.a, 25_000_000n, { final: true, owner: OTHER.address });
  assert.deepEqual(await z.w.poll([DEP.address]), []);
  const y = setup();
  pay(y.a, 25_000_000n, { final: true });
  y.a.edit = (t) => ({ ...t, pre: null });
  assert.deepEqual(await y.w.poll([DEP.address]), [], "a node that doesn't record balances is not believed");
});

test("ATTACK: a flood of dust can't hide the real payment, or hold up another customer's", async () => {
  const s = setup();
  for (let i = 0; i < 1_500; i++) pay(s.a, 1n, { final: true });
  pay(s.a, 25_000_000n, { final: true });
  const other = tokenAccountOf(OTHER.address, USDC);
  pay(s.a, 9_000_000n, { final: true, to: other, owner: OTHER.address });
  const first = await s.w.poll([DEP.address, OTHER.address]);
  assert.deepEqual(first.map((x) => [x.to, x.amount]), [[OTHER.address, 9_000_000n]]);
  let got = 0n;
  for (let i = 0; i < 80 && got === 0n; i++) got = credited((await s.w.poll([DEP.address, OTHER.address])).filter((x) => x.to === DEP.address));
  assert.equal(got, 25_000_000n);
});

test("two payments, and a top-up later, are each counted once", async () => {
  const s = setup();
  pay(s.a, 10_000_000n, { final: true });
  pay(s.a, 5_000_000n, { final: true });
  assert.equal(credited(await s.w.poll([DEP.address])), 15_000_000n);
  pay(s.a, 7_000_000n, { final: true, mint: USDT });
  pay(s.a, 3_000_000n, { final: true });
  const more = await s.w.poll([DEP.address]);
  assert.deepEqual(more.map((x) => [x.token, x.amount]).sort(), [[USDC, 3_000_000n], [USDT, 7_000_000n]].sort());
  assert.deepEqual(await s.w.poll([DEP.address]), []);
  // A restarted server reads them all again, with the same ids, so the engine counts none twice.
  const again = await new SolanaWatcher(node(s.a), node(s.b)).poll([DEP.address]);
  assert.equal(credited(again), 25_000_000n);
  assert.equal(new Set(again.map((x) => `${x.txHash}:${x.logIndex}`)).size, 4);
});

test("a payment that was seen but never landed is taken back, only once both providers have lost it", async () => {
  const s = setup();
  const t = pay(s.a, 25_000_000n);
  s.a.slot += 3;
  assert.equal((await s.w.poll([DEP.address])).length, 1);
  s.a.edit = (x) => (x.id === t.id ? null : x);
  s.a.slot += 1_000;
  assert.deepEqual(await s.w.poll([DEP.address]), [], "the second provider still knows it");
  s.b.edit = s.a.edit;
  const [gone] = await s.w.poll([DEP.address]);
  assert.deepEqual([gone!.canonical, gone!.txHash], [false, t.id]);
});

test("the sender is everyone who paid or signed; unknown senders are left empty for a person", async () => {
  const s = setup();
  const t = pay(s.a, 25_000_000n, { final: true });
  t.keys.push({ pubkey: OTHER.address, signer: true });
  const m = pay(s.a, 25_000_000n, { final: true });
  m.pre = m.pre!.filter((b) => b.accountIndex !== 1);
  m.post = m.post!.filter((b) => b.accountIndex !== 1);
  const [a, b] = await s.w.poll([DEP.address]);
  assert.deepEqual(a!.senders.sort(), [PAYER.address, OTHER.address].sort());
  assert.deepEqual(b!.senders, []);
});

test("our payout is read back as business and fee, and is only final on both providers", async () => {
  const s = setup();
  const t: Tx = {
    id: nextId(), slot: 1, err: null, final: true,
    keys: [{ pubkey: FEE.address, signer: true }, { pubkey: ATA, signer: false }, { pubkey: tokenAccountOf(SHOP.address, USDC), signer: false }, { pubkey: tokenAccountOf(FEE.address, USDC), signer: false }],
    pre: [{ accountIndex: 1, mint: USDC, owner: DEP.address, uiTokenAmount: { amount: "25000000" } }],
    post: [{ accountIndex: 2, mint: USDC, owner: SHOP.address, uiTokenAmount: { amount: "24750000" } }, { accountIndex: 3, mint: USDC, owner: FEE.address, uiTokenAmount: { amount: "250000" } }],
  };
  s.a.txs.push(t);
  const out = await s.w.transfersInTx(t.id);
  assert.deepEqual(out.map((x) => [x.from, x.to, x.amount, x.depth]), [[DEP.address, SHOP.address, 24_750_000n, 32], [DEP.address, FEE.address, 250_000n, 32]]);
  s.b.edit = () => null;
  assert.ok((await s.w.transfersInTx(t.id)).every((x) => x.depth < 32));
  assert.deepEqual(await s.w.transfersInTx("not-an-id"), []);
});

test("only a wallet both providers can see may be paid; the nodes must be on the main network", async () => {
  const s = setup();
  assert.equal(await s.w.isWallet(SHOP.address), true);
  assert.equal(await s.w.isWallet(OTHER.address), false, "never used: likely a typo");
  assert.equal(await s.w.isWallet(ATA), false, "a token account isn't a wallet");
  const split = net();
  split.wallets = new Set();
  assert.equal(await new SolanaWatcher(node(s.a), node(split)).isWallet(SHOP.address), false);
  await checkSolanaNodes(node(s.a), node(s.b));
  const dev = { ...net(), genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" };
  await assert.rejects(checkSolanaNodes(node(s.a), node(dev)), /main network/);
  await assert.rejects(checkSolanaNodes(node(s.a), node({ ...net(), slot: 9_000 })), /slots apart/);
  assert.ok(!isSolanaTxId("z".repeat(88)) && !isSolanaTxId(DEP.address) && isSolanaTxId(txid(9)));
});

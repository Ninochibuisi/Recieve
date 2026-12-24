import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE } from "@recievr/core";
import { Esplora, UtxoWatcher, type EsploraTx } from "../src/index.js";

const OURS = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const PAYER = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const OTHER = "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3";
const id = (n: number) => n.toString(16).padStart(64, "0");
const blk = (n: number) => `b${n.toString(16).padStart(63, "0")}`;

/** A Bitcoin data service in memory: transactions by address, a tip height, and switches for its failures. */
class Service {
  tip = 800_000;
  txs = new Map<string, EsploraTx>();
  down = false;
  esplora() {
    const f = (async (url: string) => {
      if (this.down) throw new Error("connection refused");
      const path = new URL(url).pathname.replace(/^\/api/, "");
      const reply = (x: unknown, status = 200) => new Response(typeof x === "string" ? x : JSON.stringify(x), { status });
      if (path === "/blocks/tip/height") return reply(String(this.tip));
      let m = path.match(/^\/address\/(\w+)\/txs$/);
      if (m) return reply([...this.txs.values()].filter((t) => t.vout.some((o) => o.scriptpubkey_address === m![1]) || t.vin.some((i) => i.prevout?.scriptpubkey_address === m![1])).reverse());
      m = path.match(/^\/tx\/(\w+)$/);
      if (m) return this.txs.has(m[1]!) ? reply(this.txs.get(m[1]!)) : reply("Transaction not found", 404);
      return reply("not found", 404);
    }) as unknown as typeof fetch;
    return new Esplora("https://esplora.example/api", { fetchImpl: f });
  }
}

const pay = (n: number, to: string, sats: number, height?: number, from = PAYER): EsploraTx => ({
  txid: id(n),
  vin: [{ prevout: { scriptpubkey_address: from, value: sats + 500 } }],
  vout: [
    { scriptpubkey_address: to, value: sats },
    { scriptpubkey_address: from, value: 100 },
  ],
  status: height ? { confirmed: true, block_height: height, block_hash: blk(height) } : { confirmed: false },
});

test("an unconfirmed payment is seen at depth 0; once in a block both services show, it deepens with each block", async () => {
  const a = new Service();
  const b = new Service();
  const w = new UtxoWatcher(a.esplora(), "bitcoin", { witness: b.esplora(), finalDepth: 12 });
  a.txs.set(id(1), pay(1, OURS, 150_000));
  const [seen] = await w.poll([OURS]);
  assert.equal(seen?.depth, 0);
  assert.equal(seen?.token, NATIVE);
  assert.equal(seen?.amount, 150_000n);
  assert.equal(seen?.logIndex, 0);
  assert.deepEqual(seen?.senders, [PAYER]);

  a.txs.set(id(1), pay(1, OURS, 150_000, 800_001));
  a.tip = 800_002;
  const [one] = await w.poll([OURS]);
  assert.equal(one?.depth, 0, "the second service doesn't have it yet: it can't count");
  b.txs.set(id(1), pay(1, OURS, 150_000, 800_001));
  const [two] = await w.poll([OURS]);
  assert.equal(two?.depth, 2);
  assert.deepEqual(await w.poll([OURS]), [], "nothing changed, nothing reported");
});

test("the second service must show the same block and the same output, or the payment doesn't count", async () => {
  const a = new Service();
  const b = new Service();
  const held: string[] = [];
  const w = new UtxoWatcher(a.esplora(), "bitcoin", { witness: b.esplora(), finalDepth: 12, held: (x) => held.push(x.reason) });
  a.txs.set(id(2), pay(2, OURS, 900_000, 800_000));
  b.txs.set(id(2), { ...pay(2, OURS, 900_000, 800_000), status: { confirmed: true, block_height: 800_000, block_hash: blk(999) } });
  assert.equal((await w.poll([OURS]))[0]?.depth, 0);
  b.txs.set(id(2), pay(2, OURS, 1, 800_000));
  assert.deepEqual(await w.poll([OURS]), []);
  b.down = true;
  await w.poll([OURS]);
  assert.match(held.join(" | "), /different block.*different output.*didn't answer/);
});

test("a payment that vanishes, replaced before it confirmed, is taken back", async () => {
  const a = new Service();
  const w = new UtxoWatcher(a.esplora(), "bitcoin", { finalDepth: 12 });
  a.txs.set(id(3), pay(3, OURS, 400_000));
  assert.equal((await w.poll([OURS])).length, 1);
  a.txs.delete(id(3));
  a.txs.set(id(4), pay(4, OTHER, 400_000));
  const [gone] = await w.poll([OURS]);
  assert.equal(gone?.canonical, false);
  assert.equal(gone?.txHash, id(3));
});

test("each output to the address is its own payment; outputs to other addresses aren't ours", async () => {
  const a = new Service();
  const w = new UtxoWatcher(a.esplora(), "bitcoin", { finalDepth: 12 });
  a.txs.set(id(5), { txid: id(5), vin: [{ prevout: { scriptpubkey_address: PAYER, value: 1_000_000 } }], vout: [{ scriptpubkey_address: OURS, value: 10_000 }, { scriptpubkey_address: OTHER, value: 5_000 }, { scriptpubkey_address: OURS, value: 20_000 }], status: { confirmed: true, block_height: 800_000, block_hash: blk(800_000) } });
  const got = await w.poll([OURS]);
  assert.deepEqual(got.map((t) => [t.logIndex, t.amount]), [[0, 10_000n], [2, 20_000n]]);
});

test("an input with no readable address leaves no sender, so the engine holds the payment for a person", async () => {
  const a = new Service();
  const w = new UtxoWatcher(a.esplora(), "bitcoin", { finalDepth: 12 });
  a.txs.set(id(6), { ...pay(6, OURS, 70_000, 800_000), vin: [{ prevout: { scriptpubkey_address: PAYER, value: 50_000 } }, { prevout: { value: 30_000 } }] });
  assert.deepEqual((await w.poll([OURS]))[0]?.senders, []);
});

test("our own transaction's depth needs both services to agree", async () => {
  const a = new Service();
  const b = new Service();
  const w = new UtxoWatcher(a.esplora(), "bitcoin", { witness: b.esplora(), finalDepth: 12 });
  assert.equal(await w.txDepth(id(7)), null);
  a.txs.set(id(7), pay(7, OTHER, 1_000, 800_000));
  assert.deepEqual(await w.txDepth(id(7)), { depth: 0 });
  b.txs.set(id(7), pay(7, OTHER, 1_000, 800_000));
  assert.deepEqual(await w.txDepth(id(7)), { depth: 1, blockHash: blk(800_000) });
});

test("only plain https services are accepted, and a malformed answer is refused", async () => {
  assert.throws(() => new Esplora("http://esplora.example"), /https/);
  assert.throws(() => new Esplora("https://esplora.example/?x=1"), /https/);
  const bad = new Esplora("https://esplora.example", { fetchImpl: (async () => new Response(JSON.stringify([{ txid: "zz" }]))) as unknown as typeof fetch });
  await assert.rejects(bad.addressTxs(OURS), /malformed/);
});

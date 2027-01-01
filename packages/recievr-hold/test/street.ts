/** The real contract on a local chain, read through the real reader by two providers that can be made to lie. */
import { readFileSync } from "node:fs";
import { HoldReader, type JsonRpc } from "@recievr/chain";
import { Chain, addr, type Art, type CallResult } from "../../recievr-contracts/test/evm.js";
import { HoldDesk, MemoryHoldStore, type HoldNews, type HoldSale, type HoldStore } from "../src/index.js";

const art = (p: string) => JSON.parse(readFileSync(new URL(`../../recievr-contracts/${p}`, import.meta.url), "utf8")) as Record<string, Art>;
const Hold = art("src/artifacts.json").RecievrHold as Art;
const Token = art("test/mocks.json").MockToken as Art;
export const [TREASURY, DESK, RESOLVER, BUYER, SHOP, STRANGER] = [0x7e, 0xde, 0x5e, 0xb0, 0x3e, 0x66].map(addr) as [string, string, string, string, string, string];
export const $ = (n: number) => BigInt(Math.round(n * 1e6));
export const DAY = 86_400;

export async function street(o: { store?: HoldStore; dollarAt?: string; /** Who hears about it, instead of a list. */ tell?: (sessionId: string, n: HoldNews) => Promise<void>; /** Start the chain's clock here. */ at?: number } = {}) {
  const c = await Chain.start();
  if (o.at) c.setTime(o.at);
  let usd = await c.deploy(Token, [false]);
  if (o.dollarAt) usd = await c.copyCode(usd, o.dollarAt);
  const contract = await c.deploy(Hold, [usd, TREASURY, DESK, RESOLVER]);
  const logs: { block: number; address: string; topics: string[]; data: string; transactionHash: string }[] = [];
  const net = { block: 100, down: false, lie: null as null | ((method: string, answer: unknown) => unknown), deaf: false, blocked: new Set<string>(), mailDown: false };
  const sent: { name: string; ok: boolean; error?: string }[] = [];
  const news: (HoldNews & { sessionId: string })[] = [];
  const mails: { to: string; subject: string; text: string }[] = [];
  const store = o.store ?? new MemoryHoldStore();
  const now = () => new Date(c.time() * 1000);

  const run = async (from: string, to: string, data: string): Promise<CallResult> => {
    const r = await c.raw(from, to, data as `0x${string}`);
    net.block++;
    for (const l of r.logs) logs.push({ ...l, block: net.block, transactionHash: `0x${net.block.toString(16).padStart(64, "0")}` });
    return r;
  };
  const provider = (liar: boolean) =>
    ({
      call: async (method: string, params: unknown[]) => {
        if (net.down && liar) throw new Error("no answer");
        const truth = async () => {
          if (method === "eth_blockNumber") return `0x${net.block.toString(16)}`;
          if (method === "eth_call") return (await c.raw(STRANGER, (params[0] as { to: string }).to, (params[0] as { data: `0x${string}` }).data)).returned;
          const f = params[0] as { address: string; topics: string[]; fromBlock: string; toBlock: string };
          return logs.filter((l) => l.address.toLowerCase() === f.address.toLowerCase() && f.topics.every((t, i) => l.topics[i] === t) && l.block >= Number(f.fromBlock) && l.block <= Number(f.toBlock)).map(({ block: _b, ...l }) => l);
        };
        const a = await truth();
        return liar && net.lie ? net.lie(method, a) : a;
      },
    }) as unknown as JsonRpc;
  const make = () =>
    new HoldDesk({
      store,
      reader: new HoldReader([provider(false), provider(true)], contract, 0),
      at: { chainId: 8453, chainName: "Base", contract, token: usd },
      now,
      send: async (name, data) => {
        if (sent.some((s) => s.name === name && s.ok)) return;
        const r = await run(DESK, contract, data);
        sent.push({ name, ok: r.ok, ...(r.error ? { error: r.error } : {}) });
      },
      tell: async (sessionId, n) => {
        if (net.deaf) throw new Error("database away");
        news.push({ sessionId, ...n });
        await o.tell?.(sessionId, n);
      },
      allowed: async (w) => !net.blocked.has(w),
      mail: async (to, subject, text) => {
        if (net.mailDown) throw new Error("mail away");
        mails.push({ to, subject, text });
      },
      mailShop: async (id, subject, text) => void mails.push({ to: id, subject, text }),
      worksAt: async (email, id) => email === "both@recievr.test" && id === "mer_1",
    });
  const desk = make();
  let n = 0;
  const sale = (over: Partial<HoldSale> = {}): HoldSale => ({ sessionId: `sess_${++n}`, merchantId: "mer_1", shop: "Northwind", reference: `Order ${n}`, ref: `0x${String(n).padStart(64, "a")}`, merchant: SHOP, units: $(100), amountCents: 10_000, sendDays: 5, checkDays: 3, ...over });
  for (const who of [BUYER, STRANGER]) await c.must(Token, usd, "mint", [who, $(10_000)], who);
  const wait = (s: number) => c.setTime(c.time() + s);
  /** What a buyer's wallet does with what it's given. */
  const sign = async (who: string, tx: Awaited<ReturnType<HoldDesk["start"]>>) => {
    for (const a of tx.approvals) await run(who, a.token, a.data);
    return run(who, tx.to, tx.data);
  };
  const look = async () => {
    wait(70);
    return desk.tick();
  };
  const paid = async (s = sale()) => {
    await sign(BUYER, await desk.start(s, BUYER, "buyer@x.test", "https://pay.test/?session=1#cs_secret"));
    await look();
    return s;
  };
  const press = async (s: HoldSale, what: "accept" | "dispute", who = BUYER) => run(who, contract, (await desk.call(s.sessionId, what)).data);
  const bal = (who: string) => c.read<bigint>(Token, usd, "balanceOf", [who]);
  return { c, usd, contract, desk, make, store, net, sent, news, mails, sale, sign, paid, press, look, wait, bal, run, now };
}

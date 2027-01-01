/** A small town to test in: the real contract on a local chain, honest and dishonest partners, and one clock. */
import { readFileSync } from "node:fs";
import { keccak_256 } from "@noble/hashes/sha3";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { decodeLocalOrder, decodeLocalPartner, encodeLocalOrderRead, encodeLocalPartnerRead } from "@recievr/chain";
import { Chain, addr, type Art, type Log } from "../../recievr-contracts/test/evm.js";
import { checkAsk, COUNTRIES, LocalDesk, type DeskPorts, MemoryLocalStore, type Ask, type BankNotice, type Country, type LocalOrder, type LocalStore, type Partner } from "../src/index.js";

const art = (p: string) => JSON.parse(readFileSync(new URL(`../../recievr-contracts/${p}`, import.meta.url), "utf8")) as Record<string, Art>;
const Local = art("src/artifacts.json").RecievrLocal as Art;
const Token = art("test/mocks.json").MockToken as Art;
export const [DESK, RESOLVER, SHOP, STRANGER] = [0xde, 0x5e, 0x3e, 0x66].map(addr) as [string, string, string, string];
export const $ = (n: number) => BigInt(Math.round(n * 1e6));

const keyFor = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? n : 7));
/** What a partner's own app does: sign the hash it was shown. */
export const signWith = (key: Uint8Array, digest: string) => {
  const s = secp256k1.Signature.fromBytes(secp256k1.sign(Buffer.from(digest.slice(2), "hex"), key, { prehash: false, format: "recovered" }), "recovered");
  return `0x${Buffer.from(s.toBytes("compact")).toString("hex")}${(27 + (s.recovery as number)).toString(16)}`;
};
const addressOf = (key: Uint8Array) => `0x${Buffer.from(keccak_256(secp256k1.getPublicKey(key, false).slice(1))).toString("hex").slice(24)}`;

export type Mood = "honest" | "asleep" | "denies" | "forges";
export async function town(opts: { store?: LocalStore; in?: string; country?: Partial<Country>; market?: number | null; /** Puts the test dollar at a real coin's address. */ dollarAt?: string; partners?: DeskPorts["partners"] } = {}) {
  const here: Country = { ...(COUNTRIES[opts.in ?? "BR"] as Country), open: true, ...opts.country };
  const c = await Chain.start();
  let usd = (await c.deploy(Token, [false])) as `0x${string}`;
  if (opts.dollarAt) usd = (await c.copyCode(usd, opts.dollarAt)) as `0x${string}`;
  const local = (await c.deploy(Local, [usd, addr(0x7e), DESK, RESOLVER])) as string;
  const store = opts.store ?? new MemoryLocalStore();
  const now = () => new Date(c.time() * 1000);
  const moods = new Map<string, Mood>();
  const alerts: { what: string; order: LocalOrder }[] = [];
  const logs: Log[] = [];
  const sent: { id: string; data: string; ok: boolean; error?: string }[] = [];
  const asked: string[] = [];
  const net = { down: false, blocked: new Set<string>(), market: opts.market === undefined ? 5_450_000 : opts.market };
  let n = 0;
  const chainCall = async (data: string) => (await c.raw(STRANGER, local, data as `0x${string}`)).returned;
  const answer = (id: string, ask: Ask, when: "reserve" | "received") => {
    asked.push(`${when}:${id}`);
    const mood = moods.get(id) ?? "honest";
    if (mood === "asleep" || (mood === "denies" && when === "received")) return null;
    // What their app does before it signs anything.
    if (!checkAsk(ask, { chain: "ethereum", address: local }, when)) return null;
    return signWith(mood === "forges" ? keyFor(200) : keyFor(Number(id.slice(1))), ask.digest);
  };
  const desk = new LocalDesk(
    {
      store,
      contract: { chain: "ethereum", address: local },
      decimals: 6,
      reader: { order: async (k) => decodeLocalOrder(await chainCall(encodeLocalOrderRead(k))), partner: async (w) => decodeLocalPartner(await chainCall(encodeLocalPartnerRead(w))) },
      send: async (id, data) => {
        if (net.down || sent.some((s) => s.id === id && s.ok)) return;
        const r = await c.raw(DESK, local, data as `0x${string}`);
        logs.push(...r.logs);
        sent.push({ id, data, ok: r.ok, ...(r.error ? { error: r.error } : {}) });
      },
      partners: opts.partners ?? { reserve: async (id, a) => answer(id, a, "reserve"), received: async (id, a) => answer(id, a, "received") },
      market: async () => net.market,
      allowed: async (w) => !w.some((x) => net.blocked.has(x.toLowerCase())),
      alert: (what, order) => void alerts.push({ what, order }),
      now,
      id: () => `lo_${String(++n).padStart(8, "0")}`,
      code: () => `K${String(n + 10_000)}`,
    },
    { [here.code]: here },
  );
  const mint = (to: string, n: number) => c.must(Token, usd, "mint", [to, $(n)], to);
  const addPartner = async (i: number, over: Partial<Partner> = {}, dollars = 2000): Promise<Partner> => {
    const wallet = addr(0xa00 + i);
    if (dollars) {
      await c.must(Token, usd, "mint", [wallet, $(dollars)], wallet);
      await c.must(Token, usd, "approve", [local, $(dollars)], wallet);
      await c.must(Local, local, "deposit", [$(dollars)], wallet);
    }
    await c.must(Local, local, "setSigner", [addressOf(keyFor(i)), $(5000), $(50_000)], wallet);
    const p: Partner = { id: `p${i}`, wallet, name: `Partner ${i}`, country: here.code, accounts: [{ method: here.methods[0] as string, bank: "Test Bank", number: `000000000${i}`, holder: `Partner ${i}` }], rate: 5_490_000, rateAt: now(), seenAt: now(), status: "active", done: 150, missed: 0, lost: 0, seconds: 60, agreedAt: now(), ...over };
    await store.putPartner(p);
    return p;
  };
  const wait = async (seconds: number) => {
    c.setTime(c.time() + seconds);
    // Partners' apps keep saying they're there.
    for (const p of await store.partnersIn(here.code)) await store.putPartner({ ...p, seenAt: now(), rateAt: now() });
  };
  let b = 0;
  const buyer = (name = "Chibuisi Michael Okoro") => ({ id: `buyer${++b}`, name, idChecked: true });
  const start = async (over: Partial<Parameters<LocalDesk["start"]>[0]> = {}) => {
    const who = over.buyer ?? buyer();
    const v = await desk.start({ checkoutId: `co_${++n}`, ref: `0x${String(n).padStart(64, "0")}`, merchant: SHOP, units: $(20), agreed: 10n ** 12n, country: here.code, ...over, buyer: who });
    return { who, ...(await desk.status(v.id, who.id)) };
  };
  const notice = (o: { localAmount: bigint; payTo?: { code: string } }, over: Partial<BankNotice> = {}): BankNotice => ({ id: `bank${++n}`, amount: o.localAmount, currency: here.currency, sender: "OKORO CHIBUISI MICHAEL", text: `TRF/${o.payTo?.code ?? ""}/FRM`, at: now(), source: "bank", ...over });
  const bal = (who: string) => c.read<bigint>(Token, usd, "balanceOf", [who]);
  const fundsOf = async (wallet: string) => decodeLocalPartner(await chainCall(encodeLocalPartnerRead(wallet)));
  const funds = async (i: number) => decodeLocalPartner(await chainCall(encodeLocalPartnerRead(addr(0xa00 + i))));
  const resolve = async (id: string, toMerchant: boolean) => c.send(Local, local, "resolve", [(await store.order(id))!.key, toMerchant], RESOLVER);
  return { c, here, usd, mint, logs, keyFor, contract: local, desk, store, moods, alerts, sent, asked, net, addPartner, wait, buyer, start, notice, bal, funds, fundsOf, resolve, now };
}

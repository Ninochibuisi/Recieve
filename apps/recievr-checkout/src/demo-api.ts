/**
 * In-browser stand-in for the Recievr API so the checkout can be designed and
 * tested before the API service runs. The catalog, quote math, payment links
 * and confirmation depths are the real core functions; prices and the chain
 * itself are simulated, and the chain runs faster than real life.
 */
import { CHAINS, CHAIN_IDS, FEE_LEVEL, NATIVE, RECEIVING_CHAINS, SAME_COIN_CHAINS, isCheckoutChain, VERIFIED_TOKENS, confirmationsFor, etaSeconds, settlementAsset, type Token } from "@recievr/core/catalog";
import { rejectionMessage } from "@recievr/core/policy";
import { buildQuote, requiredSettlement } from "@recievr/core/quote";
import { paymentUri } from "@recievr/core/uri";
import type { CardApi, CheckoutApi, HoldApi, HoldView, LocalApi, LocalView, Mode, PayOption, Progress, QuoteView, SessionView } from "./api";

/** Demo prices in dollars. Real prices come from several sources, combined on the server. */
const DEMO_USD: Record<string, number> = {
  ETH: 3000, WETH: 3000, BTC: 90000, WBTC: 90000, cbBTC: 90000, SOL: 140, BNB: 620, WBNB: 620, AVAX: 24, WAVAX: 24, POL: 0.4,
  TRX: 0.25, LTC: 85, DOGE: 0.18, LINK: 14, UNI: 7.5, AAVE: 180, ARB: 0.8, OP: 1.2, LDO: 1.1, CRV: 0.6, MKR: 1500, ENA: 0.4,
  GRT: 0.12, APE: 0.6, CAKE: 2.1, PEPE: 0.00001, SHIB: 0.000013, ZK: 0.09, WLD: 1.1, BONK: 0.00002, WIF: 0.9, JUP: 0.6, RAY: 2.4, EURC: 1.08,
};
const SLIPPAGE_BPS = 50;
const settlement = settlementAsset("arbitrum", "USDC");
const POPULAR = new Set(["USDC", "USDT", "ETH", "BTC", "SOL", "BNB", "TRX", "LTC", "DOGE", "POL", "AVAX"]);

const optionId = (t: Token) => `${t.chain}:${t.address}`;
const toOption = (t: Token): PayOption => ({
  id: optionId(t),
  chain: t.chain,
  chainName: CHAINS[t.chain].name,
  address: t.address,
  symbol: t.symbol,
  name: t.name,
  decimals: t.decimals,
  stable: t.class === "usd-stable",
  popular: POPULAR.has(t.symbol),
  modes: CHAINS[t.chain].walletMode ? ["wallet", "deposit"] : ["deposit"],
});

const SYMBOL_ORDER = ["USDC", "USDT", "ETH", "BTC", "SOL", "BNB", "TRX", "POL", "AVAX", "LTC", "DOGE"];
const symRank = (s: string) => (SYMBOL_ORDER.includes(s) ? SYMBOL_ORDER.indexOf(s) : 99);
const CHAIN_ORDER = ["arbitrum", "base", "ethereum", "solana", "bitcoin", "tron", "bsc", "polygon", "optimism", "avalanche", "litecoin", "dogecoin", "unichain"];
/** Only what a real checkout can offer: networks with a deposit watcher, and on Bitcoin only the coin itself. */
const receivable = (t: Token) => (RECEIVING_CHAINS.includes(t.chain) ? true : SAME_COIN_CHAINS.includes(t.chain) && t.address === NATIVE);
const OPTIONS = VERIFIED_TOKENS.filter((t) => isCheckoutChain(t.chain) && receivable(t) && (t.class !== "major" || DEMO_USD[t.symbol] !== undefined))
  .slice()
  .sort(
    (a, b) =>
      Number(b.class === "usd-stable") - Number(a.class === "usd-stable") ||
      Number(b.class === "native") - Number(a.class === "native") ||
      symRank(a.symbol) - symRank(b.symbol) ||
      CHAIN_ORDER.indexOf(a.chain) - CHAIN_ORDER.indexOf(b.chain) ||
      a.symbol.localeCompare(b.symbol),
  )
  .map(toOption);

const DEMO_ROUTER = "0x5FbDB2315678afecb367f032d93F642f64180aa3";

// Demo only: derived from public test keys. Never send real funds here.
const DEMO_DEPOSIT: Record<string, string> = {
  evm: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
  tron: "TPxHkrhCkT8gqx6k6MsVK6UvpFJuhKkkv9",
  solana: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  bitcoin: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
  litecoin: "LZD321dJgPFnwajGgED54xrZ7fvscZ5V7U",
  dogecoin: "DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L",
};
const depositAddressFor = (t: Token) => {
  const fam = CHAINS[t.chain].family;
  return fam === "utxo" ? (DEMO_DEPOSIT[t.chain] as string) : (DEMO_DEPOSIT[fam] as string);
};

/** How the made-up bank payment goes: well, to someone we couldn't check, to a person on our team, or with no one free. */
export type DemoLocal = "well" | "no" | "help" | "nobody";
const DEMO_COUNTRIES = [
  { code: "BR", currency: "BRL", methods: ["pix"], per: 5.49 },
  { code: "DE", currency: "EUR", methods: ["sepa_instant"], per: 0.93 },
  { code: "IN", currency: "INR", methods: ["upi", "imps"], per: 84.1 },
  { code: "MX", currency: "MXN", methods: ["spei"], per: 18.4 },
  { code: "NG", currency: "NGN", methods: ["nip"], per: 1_480 },
];
function demoLocal(cents: number, how: DemoLocal, onPaid: () => void): LocalApi {
  let person: "needed" | "waiting" | "no" | "yes" = "needed";
  let order: LocalView | null = null;
  let since = 0;
  const priced = (code: string) => {
    const c = DEMO_COUNTRIES.find((x) => x.code === code);
    return how === "nobody" || !c ? null : { currency: c.currency, amount: String(Math.ceil(cents * c.per)) };
  };
  const now = (): LocalView => {
    if (!order) throw new Error("payment not found");
    const passed = Date.now() - since;
    if (order.step === "finding" && passed > 2_500) order = { ...order, step: "pay", pay_to: { method: "pix", bank: "Demo Bank", number: "00012345678", holder: "Lucia Prado Lima", code: "K7Q2RM" } };
    if (order.step === "checking" && passed > 3_500) order = { ...order, step: how === "help" ? "help" : "paid" };
    return order;
  };
  return {
    price: async (c) => (await sleep(300), priced(c)),
    person: async () => person,
    // The demo has no identity service to send anyone to, so the answer simply comes.
    prove: async () => {
      person = "waiting";
      setTimeout(() => (person = how === "no" ? "no" : "yes"), 1_500);
      return { url: "#" };
    },
    start: async (country) => {
      const p = priced(country);
      if (!p) throw new Error("Nobody can take this payment right now. Try again in a few minutes, or pay another way.");
      since = Date.now();
      return (order = { step: "finding", ...p, pay_by: new Date(since + 15 * 60_000).toISOString() });
    },
    status: async () => now(),
    sent: async () => {
      since = Date.now();
      return (order = { ...now(), step: "checking" });
    },
    finished: async () => (order?.step === "paid" ? (onPaid(), { txHash: "0x7d3f9a1c4be2058e6a1f0c9d2b7e4a8f3c5d1e9b0a2f4c6e8d0b1a3c5e7f9a1b", paidAt: Date.now() }) : null),
  };
}

/** How the made-up card payment goes: paid after a moment, or never finished. */
export type DemoCard = "well" | "stay";
function demoCard(how: DemoCard, onPaid: () => void): CardApi {
  let since = 0;
  const state = () => (!since ? "none" : how === "well" && Date.now() - since > 4_000 ? "paid" : "open");
  return {
    // The demo has no provider's page to go to, so it stays here and the answer simply comes.
    start: async () => (await sleep(500), (since ||= Date.now()), { url: "#" }),
    status: async () => state(),
    leave: async () => {
      await sleep(400);
      if (state() === "paid") return "paid";
      since = 0;
      return "free";
    },
    finished: async () => (state() === "paid" ? (onPaid(), { paidAt: Date.now() }) : null),
  };
}

/** A made-up protected payment: just paid, on its way, or one the buyer says is wrong. */
export type DemoHold = "offer" | "sent";
function demoHold(how: DemoHold, payer: string) {
  const soon = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  let v: HoldView | null = how === "offer" ? null : { stage: "sent", payer, sendBy: soon(5), objectBy: soon(3), checkDays: 3, canObject: true, tracking: "DHL 4471 9920", notes: [], returnedCents: 0, txHash: null };
  const api: HoldApi = {
    pay: async (w, _email, onStage) => {
      onStage("approving");
      await w.provider.request({ method: "eth_sendTransaction", params: [{ from: w.account, to: DEMO_ROUTER, data: "0x" }] });
      onStage("sent");
      await sleep(900);
      v = { stage: "held", payer: w.account, sendBy: soon(5), objectBy: null, checkDays: 3, canObject: false, tracking: null, notes: [], returnedCents: 0, txHash: null };
    },
    status: async () => v,
    press: async (w, what) => {
      await w.provider.request({ method: "eth_sendTransaction", params: [{ from: w.account, to: DEMO_ROUTER, data: "0x" }] });
      if (v) v = what === "accept" ? { ...v, stage: "paid", canObject: false, txHash: "0x7d3f9a1c4be2058e6a1f0c9d2b7e4a8f3c5d1e9b0a2f4c6e8d0b1a3c5e7f9a1b" } : { ...v, stage: "disputed", canObject: false };
    },
    say: async (text) => (v && (v = { ...v, notes: [...v.notes, { from: "buyer", text, at: new Date().toISOString() }] })),
  };
  return { api, view: () => v };
}
const DEMO_BUYER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function demoApi(sessionId: string, opts: { testMode?: boolean; /** Paying from a bank account, and how it goes. */ local?: DemoLocal; card?: DemoCard; hold?: DemoHold } = {}): CheckoutApi {
  const hold = opts.hold ? demoHold(opts.hold, DEMO_BUYER) : null;
  const session: SessionView = {
    id: sessionId,
    merchantName: "Northwind Audio",
    merchantDomain: "northwind.example",
    reference: "Order 1042",
    amountCents: 12_900,
    settlement: { symbol: settlement.symbol, chainName: CHAINS[settlement.chain].name },
    networks: CHAIN_IDS.slice()
      .sort((a, b) => CHAIN_ORDER.indexOf(a) - CHAIN_ORDER.indexOf(b))
      .filter((id) => isCheckoutChain(id) && OPTIONS.some((o) => o.chain === id))
      .map((id) => ({ id, name: CHAINS[id].name, walletMode: CHAINS[id].walletMode, fee: FEE_LEVEL[id], etaSeconds: etaSeconds(id, confirmationsFor(id, 12_900)) })),
    options: OPTIONS,
    returnUrl: "/demo-store.html",
    poweredBy: "https://recievr.example/?ref=DEMO2345",
    receiptInvite: true,
    receipts: { consent: "Recievr uses this email only to send you the receipt for this payment. No marketing and no newsletters. It is deleted once the receipt is sent." },
    localRates: { asOf: new Date().toISOString().slice(0, 10), perUsd: { EUR: 0.93659268, BRL: 5.6777185, MXN: 19.957760 } },
    ...(opts.testMode ? { testMode: true } : {}),
    ...(hold ? { protect: hold.view() ? { view: hold.view() as HoldView } : { offer: { option: `arbitrum:${settlement.address}`, sendDays: 5, checkDays: 3 } } } : {}),
    ...(opts.card ? { card: { wallets: ["Apple Pay", "Google Pay"], amountCents: 12_900, state: "none" as const } } : {}),
    ...(opts.local ? { localMoney: { countries: DEMO_COUNTRIES.map(({ per: _per, ...c }) => c), open: false } } : {}),
  };
  const quotes = new Map<string, QuoteView>();
  let paid = false;
  // The address belongs to this checkout, which closes an hour after it opens.
  const addressExpiresAt = Date.now() + 3_600_000;

  return {
    async session() {
      await sleep(350);
      return session;
    },

    async quote(id: string, mode: Mode) {
      await sleep(450);
      const opt = OPTIONS.find((o) => o.id === id);
      const token = VERIFIED_TOKENS.find((t) => optionId(t) === id);
      if (!opt || !token) throw new Error("That token isn't available for this payment.");
      const now = new Date();
      const requiredOut = requiredSettlement(session.amountCents, settlement);
      // Prices drift a little between quotes, as real ones do.
      const base = DEMO_USD[token.symbol] ?? 1;
      const usd = token.class === "usd-stable" ? 1 : base * (1 + (Math.random() - 0.5) * 0.004);
      const unitMicro = BigInt(Math.round(usd * 1e6));
      const atPar = mode === "deposit" && token.class === "usd-stable";
      const same = token.chain === settlement.chain && token.address === settlement.address;
      const route = same
        ? undefined
        : {
            amountIn: 10n ** BigInt(token.decimals),
            expectedOut: unitMicro,
            priceImpactBps: 4,
            crossChain: token.chain !== settlement.chain,
            validUntil: new Date(now.getTime() + 10 * 60_000),
          };
      const slippageBps = atPar ? 0 : SLIPPAGE_BPS;
      const r = buildQuote({ payToken: token, settlementToken: settlement, requiredOut, route, slippageBps, maxPriceImpactBps: 100, ttlSeconds: mode === "wallet" ? 60 : 900, now });
      if (!r.ok) throw new Error("We couldn't get a price for that token right now. Try another one.");
      const q: QuoteView = {
        id: `q_${quotes.size + 1}`,
        option: opt,
        mode,
        payAmount: r.quote.payAmount.toString(),
        unitPriceMicroUsd: unitMicro.toString(),
        direct: r.quote.direct,
        bufferBps: r.quote.direct ? 0 : slippageBps,
        expiresAt: r.quote.expiresAt.getTime(),
      };
      if (mode === "deposit") {
        q.depositAddress = depositAddressFor(token);
        q.uri = paymentUri({ token, to: q.depositAddress, amount: r.quote.payAmount, label: session.merchantName });
        q.addressExpiresAt = addressExpiresAt;
      }
      quotes.set(q.id, q);
      return q;
    },

    async payFromWallet(quoteId, wallet, onStage) {
      const q = quotes.get(quoteId);
      if (!q) throw new Error("unknown quote");
      onStage("approving");
      // The real API returns the router call for this quote; the wallet shows it to the customer.
      const tx = await wallet.provider.request({
        method: "eth_sendTransaction",
        params: [{ from: wallet.account, to: DEMO_ROUTER, data: "0x", ...(q.option.address === NATIVE ? { value: "0x" + BigInt(q.payAmount).toString(16) } : {}) }],
      });
      onStage("sent");
      return String(tx);
    },

    watch(quoteId: string, onProgress: (p: Progress) => void) {
      const q = quotes.get(quoteId);
      if (!q) throw new Error("unknown quote");
      const need = confirmationsFor(q.option.chain, session.amountCents);
      const timers: ReturnType<typeof setTimeout>[] = [];
      const at = (ms: number, p: () => Progress) => timers.push(setTimeout(() => onProgress(p()), ms));
      const start = q.mode === "deposit" ? 5_000 : 300;
      let detected = 0;
      if (q.mode === "deposit") at(0, () => ({ step: "awaiting" }));
      at(start, () => {
        detected = Date.now();
        return { step: "detected", at: detected };
      });
      const steps = 8;
      for (let i = 1; i <= steps; i++) {
        const have = Math.round((need * i) / steps);
        at(start + 600 + i * 550, () => ({ step: "confirming", have, need, etaSeconds: etaSeconds(q.option.chain, need - have), detectedAt: detected }));
      }
      at(start + 600 + steps * 550 + 500, () => (paid = true, {
        step: "completed",
        txHash: CHAINS[q.option.chain].family === "utxo" ? "4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b" : "0x7d3f9a1c4be2058e6a1f0c9d2b7e4a8f3c5d1e9b0a2f4c6e8d0b1a3c5e7f9a1b",
        paidAt: Date.now(),
        detectedAt: detected,
      }));
      return () => timers.forEach(clearTimeout);
    },

    async report(r) {
      await sleep(900);
      const id = `rpt_demo${Math.random().toString(36).slice(2, 8)}`;
      if (paid) return { id, outcome: "complete", escalated: false, title: "This payment is complete", body: `${session.merchantName} has it. Your receipt is on this page.` };
      if (r.askPerson || r.category === "other" || r.category === "wrong_amount")
        return { id, outcome: "needs_person", escalated: true, title: "A person will look at this", body: `We've passed it to our team. They check it against the network and work it out with ${session.merchantName}.` };
      if (r.txHash) return { id, outcome: "not_yet_visible", escalated: false, title: "We can't see that transaction yet", body: "If you just sent it, give it a minute and check again. Make sure it was sent." };
      return { id, outcome: "status", escalated: false, title: "We're still waiting for your payment", body: "Nothing has arrived at this checkout's address yet. If you've sent it, add the transaction ID so we can check it now." };
    },

    ...(opts.local ? { local: demoLocal(session.amountCents, opts.local, () => void (paid = true)) } : {}),

    ...(hold ? { hold: hold.api } : {}),
    ...(opts.card ? { card: demoCard(opts.card, () => void (paid = true)) } : {}),

    async emailReceipt(email) {
      await sleep(500);
      const at = email.lastIndexOf("@");
      return { to: `${email[0]}•••${email.slice(at)}`, status: paid ? "sent" : "waiting" };
    },

    async setPayer() {},
    async proof() {
      return { url: `${location.origin}/p/demo` };
    },
    async feedback() {
      await sleep(500);
    },

    async checkToken(chain, address) {
      await sleep(700);
      const known = VERIFIED_TOKENS.find((t) => t.chain === chain && t.address !== NATIVE && t.address.toLowerCase() === address.toLowerCase());
      if (known) return { ok: true, option: toOption(known) };
      return { ok: false, message: rejectionMessage("not_enough_liquidity") };
    },
  };
}

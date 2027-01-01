import { encodeApprove, encodeLocalDeposit, encodeLocalSetSigner, encodeLocalWithdraw } from "@recievr/chain/local-sign";
import { Arrived, type Ask } from "@recievr/local/ask";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { sheet } from "../../../brand/move";
import { ApiError, client, type Arrival, type Client, type Config, type Me, type Order } from "./api";
import { addressOf, clearVault, hasVault, newKey, save, unlock, type Secrets } from "./vault";
import { answerAll, type Mind } from "./work";

const SCALE = 10_000;
const digitsOf = (currency: string) => new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
const local = (amount: string | bigint, currency: string) => {
  const d = digitsOf(currency);
  const s = String(amount).padStart(d + 1, "0");
  return new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "code" }).format((d ? `${s.slice(0, -d)}.${s.slice(-d)}` : s) as unknown as number);
};
const dollars = (units: string | bigint, decimals: number) => `$${(Number(BigInt(units) / 10n ** BigInt(Math.max(0, decimals - 2))) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
/** "100.50" to whole smallest units, or null. */
const toUnits = (v: string, d: number): bigint | null => {
  const m = new RegExp(`^(\\d{1,12})(?:\\.(\\d{0,${d}}))?$`).exec(v.trim().replace(/,/g, ""));
  return m ? BigInt(m[1] as string) * 10n ** BigInt(d) + BigInt((m[2] ?? "").padEnd(d, "0") || "0") : null;
};
const say = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

/** Inside another page, a button here could be pressed by someone who thinks they're pressing something else. */
const framed = (() => {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
})();

export function App() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [secrets, setSecrets] = useState<Secrets | null>(null);
  const [saved, setSaved] = useState(hasVault);
  useEffect(() => void fetch("/config.json", { cache: "no-store" }).then((r) => r.json()).then(setCfg, () => setCfg({ api: "", chain: "", contract: "", dollar: "" })), []);
  if (framed) return <Door title="Open this on its own page" />;
  if (!cfg) return null;
  if (!cfg.contract) return <Door title="Not open yet" />;
  if (secrets) return <Desk cfg={cfg} secrets={secrets} />;
  return saved ? <Unlock onIn={setSecrets} onForget={() => (clearVault(), setSaved(false))} /> : <Start cfg={cfg} onIn={setSecrets} />;
}

function Door({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <main className="door">
      <p className="brand">Recievr Partner</p>
      <h1>{title}</h1>
      {children}
    </main>
  );
}

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label className="field">
    <span>{label}</span>
    {children}
  </label>
);
const Oops = ({ text }: { text: string | null }) => (text ? <p className="oops" role="alert">{text}</p> : null);

function Unlock({ onIn, onForget }: { onIn: (s: Secrets) => void; onForget: () => void }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState(false);
  const go = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const s = await unlock(pw);
    setBusy(false);
    if (s) onIn(s);
    else setWrong(true);
  };
  return (
    <Door title="Welcome back">
      <form onSubmit={(e) => void go(e)}>
        <Field label="Password">
          <input type="password" autoComplete="current-password" value={pw} onChange={(e) => (setPw(e.target.value), setWrong(false))} required autoFocus />
        </Field>
        <Oops text={wrong ? "Wrong password." : null} />
        <button className="main" disabled={busy}>{busy ? "Opening…" : "Open"}</button>
      </form>
      <button className="quiet" onClick={() => confirm("Start again? You'll need a new key from us.") && onForget()}>Forgot it?</button>
    </Door>
  );
}

function Start({ cfg, onIn }: { cfg: Config; onIn: (s: Secrets) => void }) {
  const [key, setKey] = useState("");
  const [me, setMe] = useState<Me | null>(null);
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [oops, setOops] = useState<string | null>(null);
  const check = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setOops(null);
    try {
      setMe(await client(cfg.api, key.trim()).me());
    } catch (x) {
      setOops(x instanceof ApiError && x.status === 401 ? "That key doesn't work." : say(x));
    }
    setBusy(false);
  };
  const finish = async (e: FormEvent) => {
    e.preventDefault();
    if (!me) return;
    setBusy(true);
    try {
      await client(cfg.api, key.trim()).agree();
    } catch (x) {
      setOops(say(x));
      return setBusy(false);
    }
    const s: Secrets = { apiKey: key.trim(), key: newKey(), accounts: me.accounts };
    await save(s, pw);
    onIn(s);
  };
  if (!me)
    return (
      <Door title="Enter your key">
        <form onSubmit={(e) => void check(e)}>
          <Field label="Key from Recievr">
            <input value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} required autoFocus />
          </Field>
          <Oops text={oops} />
          <button className="main" disabled={busy}>Continue</button>
        </form>
      </Door>
    );
  return (
    <Door title={`Hello, ${me.name.split(" ")[0]}`}>
      <form onSubmit={(e) => void finish(e)}>
        <div className="card">
          <p className="hint">Customers will pay into</p>
          {me.accounts.map((a) => (
            <p key={a.number}>
              <b>{a.bank}</b> {a.number}
              <br />
              {a.holder}
            </p>
          ))}
        </div>
        <label className="tick">
          <input type="checkbox" required />
          <span>This is my account</span>
        </label>
        <label className="tick">
          <input type="checkbox" required />
          <span>Banks can take a transfer back after a fraud report, even months later. If that happens, the loss is mine.</span>
        </label>
        <p className="hint">You stay safe by only confirming money from the exact name shown.</p>
        <Field label="Choose a password">
          <input type="password" autoComplete="new-password" minLength={10} value={pw} onChange={(e) => setPw(e.target.value)} required />
        </Field>
        <p className="hint">10 characters or more. We can't reset it.</p>
        <Oops text={oops} />
        <button className="main" disabled={busy}>{busy ? "Setting up…" : "Start"}</button>
      </form>
    </Door>
  );
}

const SAID: Record<Arrival, string> = {
  matched: "Confirmed. Thank you.",
  send_back: "That name isn't the customer's. Send the money back to the account it came from.",
  being_checked: "We're checking this one. Keep the money until you hear from us.",
  no_match: "No order matches that. Check the amount.",
  already_used: "Already confirmed.",
};

function Desk({ cfg, secrets }: { cfg: Config; secrets: Secrets }) {
  const api = useRef<Client>(client(cfg.api, secrets.apiKey)).current;
  const mine = addressOf(secrets.key);
  const [me, setMe] = useState<Me | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [waiting, setWaiting] = useState<Ask[]>([]);
  const [online, setOnline] = useState(false);
  const [rate, setRate] = useState(0);
  const [oops, setOops] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; good: boolean } | null>(null);
  const [open, setOpen] = useState<Order | null>(null);
  // Good news clears itself. Bad news stays until it's read.
  useEffect(() => {
    if (!note?.good) return;
    const t = setTimeout(() => setNote(null), 4_000);
    return () => clearTimeout(t);
  }, [note]);
  const arrived = useRef(new Arrived());
  const [settled, setSettled] = useState<string[]>([]);
  const mind = useRef<Mind | null>(null);
  const ready = !!me?.funds && me.funds.signer.toLowerCase() === mine && BigInt(me.funds.free) + BigInt(me.funds.held) > 0n;
  mind.current = { secrets, home: { chain: cfg.chain, address: cfg.contract } as Mind["home"], online: online && ready, rate, decimals: me?.decimals ?? 6, arrived: arrived.current };

  const refresh = useCallback(async () => {
    try {
      const m = await api.me();
      setMe(m);
      setRate((r) => r || m.rate);
      setOops(null);
    } catch (e) {
      setOops(say(e));
    }
  }, [api]);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  // A new or finished order changes what's ready and what's in use.
  const count = orders.length;
  useEffect(() => void refresh(), [count, refresh]);

  // The work itself. One pass at a time, however slow the connection is.
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    let n = 0;
    const pass = async () => {
      try {
        const seen = await answerAll(api, await api.asks(), mind.current as Mind);
        if (stop) return;
        setWaiting(seen.waiting);
        if (seen.refused) setNote({ text: "We turned down an order that didn't match your price or account.", good: false });
        if (n++ % 3 === 0) setOrders(await api.orders());
        setOops(null);
      } catch (e) {
        setOops(say(e));
      }
      if (!stop) timer = setTimeout(() => void pass(), 1_000);
    };
    void pass();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [api]);

  // A price goes stale after ten minutes, and a sleeping phone is offline.
  useEffect(() => {
    if (!online || !rate) return;
    void api.rate(rate).catch((e) => setOops(say(e)));
    const t = setInterval(() => void api.rate(rate).catch(() => undefined), 4 * 60_000);
    let lock: WakeLockSentinel | null = null;
    void navigator.wakeLock?.request("screen").then((l) => (lock = l), () => undefined);
    return () => {
      clearInterval(t);
      void lock?.release();
    };
  }, [online, rate, api]);

  const confirmOrder = async (o: Order, amount: string, sender: string) => {
    arrived.current.say(o.id, o.currency, BigInt(amount));
    const r = await api.arrived({ amount, currency: o.currency, sender, code: o.code });
    if (r === "matched") setSettled((x) => [...x, o.id]);
    else arrived.current.unsay(o.id);
    setNote({ text: SAID[r], good: r === "matched" });
    setOpen(null);
    void refresh();
  };

  if (!me) return <Door title={oops ?? "Opening…"} />;
  const active = orders.filter((o) => (o.step === "pay" || o.step === "checking") && !settled.includes(o.id));
  const asked = waiting.filter((a) => !settled.includes(a.orderId) && !active.some((o) => o.id === a.orderId));
  return (
    <main className="desk">
      <header>
        <div>
          <p className="brand">Recievr Partner</p>
          <h1>{me.name}</h1>
        </div>
        <button className={`switch ${online && ready ? "on" : ""}`} role="switch" aria-checked={online && ready} disabled={!ready || !rate || me.status !== "active"} onClick={() => setOnline(!online)}>
          <i aria-hidden />
          {me.status !== "active" ? "Paused" : online && ready ? "Online" : "Offline"}
        </button>
      </header>
      <Oops text={oops} />
      {note ? (
        <div className={`note ${note.good ? "good" : ""}`}>
          <span role="status">{note.text}</span>
          <button className="note-x" aria-label="Close" onClick={() => setNote(null)}>
            ×
          </button>
        </div>
      ) : null}
      {online && ready ? <p className="hint">Keep this page open to get orders.</p> : null}

      {active.length || asked.length ? (
        <section aria-label="Orders">
          {active.map((o) => (
            <article key={o.id} className="order">
              <div>
                <p className="big">{local(o.amount, o.currency)}</p>
                <p>{o.from}</p>
                <p className="hint">
                  {o.step === "checking" ? "They say they've sent it" : "Waiting for the transfer"}
                  <br />
                  Code {o.code}
                </p>
              </div>
              <button className="main small" onClick={() => setOpen(o)}>
                It arrived
              </button>
            </article>
          ))}
          {asked.map((a) => (
              <article key={a.orderId} className="order">
                <div>
                  <p className="big">{local(a.localAmount, a.currency)}</p>
                  <p className="hint">We checked this one. Did it arrive? · {a.code}</p>
                </div>
                <button className="main small" onClick={() => (arrived.current.say(a.orderId, a.currency, a.localAmount), setSettled((x) => [...x, a.orderId]), setNote({ text: SAID.matched, good: true }))}>
                  Yes
                </button>
              </article>
            ))}
        </section>
      ) : null}

      <Money cfg={cfg} me={me} mine={mine} linked={me.funds?.signer.toLowerCase() === mine} onDone={refresh} />
      <Price me={me} rate={rate} onSave={(r) => (setRate(r), void api.rate(r).then(() => setNote({ text: "Price saved.", good: true }), (e) => setOops(say(e))))} />
      <p className="hint center">{me.done.toLocaleString("en-US")} completed</p>
      {open ? <ItArrived order={open} onClose={() => setOpen(null)} onSend={confirmOrder} /> : null}
    </main>
  );
}

function ItArrived({ order, onClose, onSend }: { order: Order; onClose: () => void; onSend: (o: Order, amount: string, sender: string) => Promise<void> }) {
  const d = digitsOf(order.currency);
  const [amount, setAmount] = useState("");
  const [sender, setSender] = useState("");
  const [busy, setBusy] = useState(false);
  const [oops, setOops] = useState<string | null>(null);
  const go = async (e: FormEvent) => {
    e.preventDefault();
    const units = toUnits(amount, d);
    if (!units) return setOops("Enter the amount that arrived.");
    setBusy(true);
    try {
      await onSend(order, units.toString(), sender.trim());
    } catch (x) {
      setOops(say(x));
      setBusy(false);
    }
  };
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => (box.current ? sheet(box.current, () => close.current()) : undefined), []);
  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sheet" ref={box} role="dialog" aria-modal="true" aria-label="What arrived">
      <form onSubmit={(e) => void go(e)}>
        <h2>What arrived</h2>
        <p className="hint">Copy both from your bank, not from a receipt the customer sent.</p>
        <Field label={`Amount, ${order.currency}`}>
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required autoFocus />
        </Field>
        <Field label="Name it came from">
          <input value={sender} onChange={(e) => setSender(e.target.value)} required maxLength={200} autoComplete="off" />
        </Field>
        <Oops text={oops} />
        <button className="main" disabled={busy}>{busy ? "Sending…" : "Confirm"}</button>
        <button type="button" className="quiet" onClick={onClose}>Not yet</button>
      </form>
      </div>
    </div>
  );
}

function Price({ me, rate, onSave }: { me: Me; rate: number; onSave: (r: number) => void }) {
  const one = 10 ** digitsOf(me.currency) * SCALE;
  const [v, setV] = useState("");
  const next = Math.round(Number(v) * one);
  const shown = v ? next : rate;
  const gap = me.market && shown > 0 ? (shown / me.market - 1) * 100 : null;
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault();
        if (next > 0) {
          onSave(next);
          setV("");
        }
      }}
    >
      <div className="row">
        <Field label={`Your price for $1, ${me.currency}`}>
          <input inputMode="decimal" value={v} placeholder={rate ? String(rate / one) : ""} onChange={(e) => setV(e.target.value)} />
        </Field>
        <button className="main small" disabled={!(next > 0)}>
          Save
        </button>
      </div>
      {gap !== null ? (
        <p className={Math.abs(gap) > 3 ? "oops" : "hint"}>
          {gap >= 0 ? "+" : ""}
          {gap.toFixed(1)}% from the market{Math.abs(gap) > 3 ? ". Too far: you won't get orders." : ""}
        </p>
      ) : null}
    </form>
  );
}

type Wallet = { request(x: { method: string; params?: unknown[] }): Promise<unknown> };

function Money({ cfg, me, mine, linked, onDone }: { cfg: Config; me: Me; mine: string; linked: boolean; onDone: () => Promise<void> }) {
  const [v, setV] = useState("");
  const [perOrder, setPerOrder] = useState("500");
  const [perDay, setPerDay] = useState("2000");
  const [busy, setBusy] = useState("");
  const [oops, setOops] = useState<string | null>(null);
  const wallet = (window as unknown as { ethereum?: Wallet }).ethereum;
  const units = toUnits(v, me.decimals);

  /** From the partner's own wallet, which shows and approves each one. Waits until the network has it. */
  const send = async (what: string, calls: { to: string; data: string }[]) => {
    setBusy(what);
    setOops(null);
    try {
      if (!wallet) throw new Error("Open this page in your wallet app.");
      const [from] = (await wallet.request({ method: "eth_requestAccounts" })) as string[];
      if (from?.toLowerCase() !== me.wallet.toLowerCase()) throw new Error("Switch to the wallet you gave us.");
      for (const c of calls) {
        const hash = await wallet.request({ method: "eth_sendTransaction", params: [{ from, to: c.to, data: c.data }] });
        for (let i = 0; i < 60; i++) {
          const r = (await wallet.request({ method: "eth_getTransactionReceipt", params: [hash] })) as { status?: string } | null;
          if (r?.status === "0x0") throw new Error("The network refused it.");
          if (r) break;
          await new Promise((ok) => setTimeout(ok, 2_000));
        }
      }
      setV("");
      await onDone();
    } catch (e) {
      setOops((e as { code?: number }).code === 4001 ? null : say(e));
    }
    setBusy("");
  };

  if (!linked) {
    const [o, d] = [toUnits(perOrder, me.decimals), toUnits(perDay, me.decimals)];
    return (
      <form className="card" onSubmit={(e) => (e.preventDefault(), o && d && void send("link", [{ to: cfg.contract, data: encodeLocalSetSigner(mine, o, d) }]))}>
        <h2>Link your wallet</h2>
        <p className="hint">This app can only use what you allow, and can never withdraw.</p>
        <div className="row">
          <Field label="Most per order, $">
            <input inputMode="decimal" value={perOrder} onChange={(e) => setPerOrder(e.target.value)} required />
          </Field>
          <Field label="Most per day, $">
            <input inputMode="decimal" value={perDay} onChange={(e) => setPerDay(e.target.value)} required />
          </Field>
        </div>
        <Oops text={oops} />
        <button className="main" disabled={!!busy || !o || !d}>{busy ? "Check your wallet…" : "Link"}</button>
      </form>
    );
  }
  const free = BigInt(me.funds?.free ?? "0");
  return (
    <form className="card money pass" onSubmit={(e) => e.preventDefault()}>
      <div className="row two">
        <div>
          <p className="hint">Ready</p>
          <p className="big">{dollars(free, me.decimals)}</p>
        </div>
        <div>
          <p className="hint">In use</p>
          <p className="big">{dollars(me.funds?.held ?? "0", me.decimals)}</p>
        </div>
      </div>
      <Field label="Dollars">
        <input inputMode="decimal" value={v} onChange={(e) => setV(e.target.value)} />
      </Field>
      <Oops text={units && units > free && busy === "" && oops === null && v ? null : oops} />
      <div className="row two">
        <button className="main" type="button" disabled={!!busy || !units} onClick={() => units && void send("add", [{ to: cfg.dollar, data: encodeApprove(cfg.contract, units) }, { to: cfg.contract, data: encodeLocalDeposit(units) }])}>
          {busy === "add" ? "Check your wallet…" : "Add"}
        </button>
        <button className="soft" type="button" disabled={!!busy || !units || units > free} onClick={() => units && void send("take", [{ to: cfg.contract, data: encodeLocalWithdraw(units) }])}>
          {busy === "take" ? "Check your wallet…" : "Withdraw"}
        </button>
      </div>
    </form>
  );
}

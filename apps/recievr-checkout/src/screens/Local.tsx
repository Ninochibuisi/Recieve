import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUsd } from "@recievr/core/amounts";
import type { CheckoutApi, LocalApi, LocalView, SessionView } from "../api";
import { currentLang, t } from "../i18n";
import { likelyCountry, localMoney, methodName, plainMoney } from "../local-money";
import { Orb, Timeline } from "../ui/orb";
import { CopyChip, PayButton, ReportLink, mmss, useCopy, useNow } from "../ui/primitives";
import { PayCard, ToPill } from "../ui/sheet";

export type PaidLocally = { txHash: string; paidAt: number; amount: string; method: string };
type Props = { session: SessionView; api: CheckoutApi & { local: LocalApi }; embedded: boolean; onBack: () => void; onPaid: (p: PaidLocally) => void; onReport: () => void; /** True while money may be on its way: there is no going back to pay another way. */ onBusy: (busy: boolean) => void };

/** Calls `f` now and then again and again, never two at once, until the screen changes. A miss waits for the next. */
function useEvery(ms: number, on: boolean, f: () => Promise<unknown>) {
  const latest = useRef(f);
  latest.current = f;
  useEffect(() => {
    if (!on) return;
    let timer: ReturnType<typeof setTimeout>;
    let over = false;
    const run = async () => {
      await latest.current().catch(() => undefined);
      if (!over) timer = setTimeout(run, ms);
    };
    void run();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [ms, on]);
}

/** Paying from a bank account, from the price to "paid". What to show is always the server's word, so a reload loses nothing. */
export function Local({ session, api, embedded, onBack, onPaid, onReport, onBusy }: Props) {
  const local = api.local;
  const [order, setOrder] = useState<LocalView | null>(null);
  const [loaded, setLoaded] = useState(!session.localMoney?.open);
  const [again, setAgain] = useState(false);
  const live = order !== null && !again;
  const open = live && order.step !== "ended" && order.step !== "try_again";

  useEffect(() => onBusy(open), [open, onBusy]);
  useEffect(() => {
    if (loaded) return;
    void local.status().then(setOrder, () => undefined).finally(() => setLoaded(true));
  }, [loaded, local]);
  useEvery(3_000, open && order.step !== "paid", async () => setOrder(await local.status()));
  // The shop is paid on the network; the receipt waits for the checkout itself to say so.
  useEvery(2_000, live && order.step === "paid", async () => {
    const done = await local.finished();
    if (done && order) onPaid({ ...done, amount: localMoney(order.amount, order.currency), method: methodName(order.pay_to?.method ?? "") });
  });

  if (!loaded) return <Moment title={t("Getting your payment")} />;
  if (!order || again)
    return (
      <Start
        session={session}
        local={local}
        embedded={embedded}
        onBack={onBack}
        onStarted={(v) => {
          setAgain(false);
          setOrder(v);
        }}
      />
    );
  if (order.step === "finding") return <Moment title={t("Getting your account to pay")} sub={t("Usually under a minute.")} />;
  if (order.step === "pay" && order.pay_to) return <SendIt session={session} order={order} to={order.pay_to} onSent={async () => setOrder(await local.sent())} onReport={onReport} />;
  if (order.step === "checking" || order.step === "paid") return <Checking session={session} order={order} onReport={onReport} />;
  if (order.step === "help")
    return (
      <Ending title={t("We're checking your payment")} sub={t("Someone on our team is looking at it. The shop's money stays locked until it's settled. Don't pay again.")}>
        <ReportLink onReport={onReport} label={t("Tell us more")} />
      </Ending>
    );
  return (
    <Ending title={order.step === "try_again" ? t("We couldn't set that up") : t("This payment ended")} sub={order.step === "try_again" ? t("You haven't been charged.") : t("If you sent the money, tell us and we'll trace it.")}>
      {order.step === "ended" ? (
        <PayButton onClick={onReport}>{t("I sent the money")}</PayButton>
      ) : null}
      <PayButton variant={order.step === "ended" ? "soft" : "black"} onClick={() => setAgain(true)}>{t("Start again")}</PayButton>
      <PayButton variant="soft" onClick={onBack}>{t("Pay another way")}</PayButton>
    </Ending>
  );
}

/** The price, the country, and who they are. Nothing is held until they press pay. */
function Start({ session, local, embedded, onBack, onStarted }: { session: SessionView; local: LocalApi; embedded: boolean; onBack: () => void; onStarted: (v: LocalView) => void }) {
  const countries = session.localMoney?.countries ?? [];
  const [country, setCountry] = useState(() => likelyCountry(countries.map((c) => c.code), navigator.languages ?? [navigator.language]));
  const [price, setPrice] = useState<{ country: string; amount: string; currency: string } | "none" | null>(null);
  const [person, setPerson] = useState<"needed" | "waiting" | "no" | "yes" | null>(null);
  const [busy, setBusy] = useState(false);
  const [oops, setOops] = useState<string | null>(null);
  const names = useMemo(() => new Intl.DisplayNames([currentLang()], { type: "region" }), []);
  const ask = useCallback(async () => {
    const p = await local.price(country);
    setPrice(p ? { ...p, country } : "none");
  }, [local, country]);

  useEffect(() => {
    setPrice(null);
    void ask().catch(() => setPrice("none"));
  }, [ask]);
  useEvery(20_000, !busy, ask);
  useEvery(3_000, person === null || person === "waiting", async () => setPerson(await local.person()));

  const good = price && price !== "none" && price.country === country ? price : null;
  const methods = countries.find((c) => c.code === country)?.methods ?? [];

  const prove = async () => {
    setBusy(true);
    setOops(null);
    // Opened before waiting for the address, or the browser would block it. Inside a shop's page, this one can't leave.
    const tab = embedded ? window.open("", "_blank") : null;
    try {
      const { url } = await local.prove();
      if (tab) tab.location.href = url;
      else location.assign(url);
      setPerson("waiting");
    } catch (e) {
      tab?.close();
      setOops(e instanceof Error ? e.message : t("Something went wrong. Try again."));
    }
    setBusy(false);
  };
  const pay = async () => {
    if (!good) return;
    setBusy(true);
    setOops(null);
    try {
      onStarted(await local.start(country, good.amount));
    } catch (e) {
      setOops(e instanceof Error ? e.message : t("Something went wrong. Try again."));
      void ask().catch(() => undefined);
      setBusy(false);
    }
  };

  return (
    <section className="flow">
      <PayCard session={session}>
        <ToPill session={session} />
        <div className="hero-label">{t("You send")}</div>
        <div className={`hero-amount num due-amount ${good ? "" : "is-refreshing"}`} aria-live="polite">{good ? localMoney(good.amount, good.currency) : price === "none" ? formatUsd(session.amountCents) : "…"}</div>
        <div className="hero-sub">{t("{amount} for {reference}", { amount: formatUsd(session.amountCents), reference: session.reference })}</div>
      </PayCard>

      <div className="sheet-card local-form">
        {countries.length > 1 ? (
          <label className="field">
            <span className="field-label">{t("Your bank is in")}</span>
            <select className="field-input" value={country} onChange={(e) => setCountry(e.target.value)} disabled={busy}>
              {countries.map((c) => (
                <option key={c.code} value={c.code}>
                  {names.of(c.code)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <p className="local-way">{t("{method}, from your own bank app", { method: methods.map(methodName).join(", ") })}</p>
      </div>

      {price === "none" ? (
        <p className="local-note" role="status">{t("Nobody can take this right now. Try again in a few minutes, or pay another way.")}</p>
      ) : person === "no" ? (
        <p className="local-note" role="status">{t("We couldn't confirm who you are. Pay another way.")}</p>
      ) : person === "waiting" ? (
        <p className="local-note" role="status">{t("Checking who you are. This page updates on its own.")}</p>
      ) : person === "needed" ? (
        <p className="local-note">{t("First, confirm who you are. It takes about a minute, and keeps stolen money out. We keep your name, not your document.")}</p>
      ) : null}
      {oops ? <p className="consent-error" role="alert">{oops}</p> : null}

      <div className="actions">
        {price === "none" || person === "no" ? (
          <PayButton onClick={onBack}>{t("Pay another way")}</PayButton>
        ) : person === "needed" || person === "waiting" ? (
          <PayButton variant={person === "waiting" ? "soft" : "black"} onClick={() => void prove()} state={busy ? "busy" : "idle"} busyLabel={t("Opening")}>{person === "waiting" ? t("Open it again") : t("Confirm who you are")}</PayButton>
        ) : (
          <PayButton onClick={() => void pay()} disabled={!good || person !== "yes"} state={busy ? "busy" : "idle"} busyLabel={t("Getting your account to pay")}>{good ? t("Pay {amount}", { amount: localMoney(good.amount, good.currency) }) : t("Getting price")}</PayButton>
        )}
      </div>
    </section>
  );
}

/** Where to send it. Every part can be copied, and the one button that protects them stays in reach. */
function SendIt({ session, order, to, onSent, onReport }: { session: SessionView; order: LocalView; to: NonNullable<LocalView["pay_to"]>; onSent: () => Promise<void>; onReport: () => void }) {
  const left = Math.floor((new Date(order.pay_by).getTime() - useNow()) / 1000);
  const [busy, setBusy] = useState(false);
  const [oops, setOops] = useState<string | null>(null);
  const { copied, copy } = useCopy();
  const parts: [string, string][] = [
    [t("Amount"), plainMoney(order.amount, order.currency)],
    [t("Account"), to.number],
    [t("Reference"), to.code],
  ];
  const sent = async () => {
    setBusy(true);
    setOops(null);
    try {
      await onSent();
    } catch (e) {
      setOops(e instanceof Error ? e.message : t("Something went wrong. Try again."));
      setBusy(false);
    }
  };
  return (
    <section className="flow">
      <PayCard session={session}>
        <div className="hero-label">{t("Send exactly")}</div>
        <div className="hero-amount num due-amount">{localMoney(order.amount, order.currency)}</div>
        <div className="hero-sub" role={left > 0 ? undefined : "status"}>{left > 0 ? t("{method} within {time}", { method: methodName(to.method), time: mmss(left) }) : t("Time's up. Already sent it? Say so now.")}</div>
      </PayCard>

      <div className="sheet-card local-to">
        <ul className="local-copy">
          {parts.map(([label, value]) => (
            <li key={label}>
              <span className="grow">
                <span className="t-label">{label}</span>
                <span className="local-value num">{value}</span>
              </span>
              <CopyChip copied={copied === label} onClick={() => copy(label, value)} label={label} />
            </li>
          ))}
        </ul>
        <dl className="local-who">
          <div>
            <dt>{t("Name on the account")}</dt>
            <dd>{to.holder}</dd>
          </div>
          <div>
            <dt>{t("Bank")}</dt>
            <dd>{to.bank}</dd>
          </div>
        </dl>
      </div>
      <p className="local-note strong-note">{t("Send it from an account in your own name. Money from anyone else's is sent back.")}</p>

      <div className="actions local-sent">
        {oops ? <p className="consent-error" role="alert">{oops}</p> : null}
        <PayButton onClick={() => void sent()} state={busy ? "busy" : "idle"} busyLabel={t("Saving")}>{t("I've sent it")}</PayButton>
        <p className="local-why">{t("Press this right after you send it. It locks the shop's money for you.")}</p>
      </div>
      <ReportLink onReport={onReport} />
    </section>
  );
}

function Checking({ session, order, onReport }: { session: SessionView; order: LocalView; onReport: () => void }) {
  const paid = order.step === "paid";
  return (
    <section className="flow">
      <div className="hero center-stack" data-thing="amount">
        <Orb phase={paid ? "confirmed" : "confirming"} frac={paid ? 1 : 0.5} />
        <h1 className="title" aria-live="polite">{paid ? t("Payment confirmed") : t("Waiting for your transfer")}</h1>
        <p className="hero-sub wide">{paid ? t("{merchantName} has been told. Getting your receipt ready.", { merchantName: session.merchantName }) : t("Usually a minute or two. You can close this page and come back.")}</p>
      </div>
      <div className="sheet-card">
        <Timeline
          stages={[
            { label: t("Sent"), state: "done" },
            { label: t("Your transfer arrives"), state: paid ? "done" : "now" },
            { label: t("{merchantName} paid", { merchantName: session.merchantName }), state: paid ? "done" : "next" },
          ]}
        />
      </div>
      {paid ? null : <ReportLink onReport={onReport} />}
    </section>
  );
}

const Moment = ({ title, sub }: { title: string; sub?: string }) => (
  <section className="flow">
    <div className="hero center-stack" data-thing="amount">
      <Orb phase="listening" />
      <h1 className="title" aria-live="polite">{title}</h1>
      {sub ? <p className="hero-sub wide">{sub}</p> : null}
    </div>
  </section>
);

const Ending = ({ title, sub, children }: { title: string; sub: string; children: React.ReactNode }) => (
  <section className="flow">
    <div className="hero center-stack">
      <h1 className="title" aria-live="polite">{title}</h1>
      <p className="hero-sub wide">{sub}</p>
    </div>
    <div className="actions">{children}</div>
  </section>
);

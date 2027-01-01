import { LANGUAGES, T, currentLang, loadLang, setLang, t, type Lang } from "./i18n";
import { EMBED_SOURCE, type EmbedMessage } from "@recievr/core/embed-protocol";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { move } from "../../../brand/move";
import { NoConnection } from "./http-api";
import type { CheckoutApi, HoldView, Mode, PayOption, Progress, QuoteView, SessionView } from "./api";
import { Choose } from "./screens/Choose";
import { Problem, ProgressView } from "./screens/Progress";
import { Review, displayPay } from "./screens/Review";
import { FeedbackProvider, OfflineBanner, useToast } from "./ui/feedback";
import { BackIcon, CloseIcon, LockIcon } from "./ui/primitives";
import { RecievrLogo } from "./ui/logo";
import type { PaidLocally } from "./screens/Local";
import { BRAND } from "./brand";
import { walletErrorMessage, type Connection } from "./wallet/wallet";

// Not needed to start paying, so fetched while the customer reads the first screen.
const later = { receipt: () => import("./screens/Receipt"), report: () => import("./screens/Report"), local: () => import("./screens/Local"), card: () => import("./screens/Card"), hold: () => import("./screens/Hold") };
const Receipt = lazy(() => later.receipt().then((m) => ({ default: m.Receipt })));
const Local = lazy(() => later.local().then((m) => ({ default: m.Local })));
const Card = lazy(() => later.card().then((m) => ({ default: m.Card })));
const Hold = lazy(() => later.hold().then((m) => ({ default: m.Hold })));
const ReportSheet = lazy(() => later.report().then((m) => ({ default: m.ReportSheet })));

type Screen =
  | { name: "loading" }
  | { name: "error"; message: string; retry?: boolean }
  | { name: "choose" }
  | { name: "expired" }
  | { name: "local"; paid?: PaidLocally }
  | { name: "hold"; view: HoldView | null; paid?: { txHash: string; paidAt: number } }
  | { name: "card"; left?: boolean; paidAt?: number }
  | { name: "review"; quote: QuoteView }
  | { name: "progress"; quote: QuoteView; progress: Progress };

/** A tab that only carried the card page. The checkout is in the shop's own page. */
export const GoBack = () => (
  <div className="shell">
    <main className="card">
      <section className="flow">
        <div className="hero center-stack">
          <h1 className="title">{t("You can close this tab")}</h1>
          <p className="hero-sub wide">{t("Your payment carries on in the shop's page.")}</p>
        </div>
      </section>
    </main>
  </div>
);

type AppProps = { api: CheckoutApi; embedded: boolean; /** They pressed back on the card page. */ cardLeft?: boolean };
export function App(props: AppProps) {
  return (
    <FeedbackProvider>
      <Checkout {...props} />
    </FeedbackProvider>
  );
}

/** Messages to the embedding page go only to the origin that opened us. */
function useParent(sessionId: string | null, embedded: boolean) {
  const origin = useMemo(() => {
    if (!embedded) return null;
    try {
      return document.referrer ? new URL(document.referrer).origin : null;
    } catch {
      return null;
    }
  }, [embedded]);
  const post = useCallback(
    (type: Exclude<EmbedMessage["type"], "resize">) => {
      if (origin && sessionId) window.parent.postMessage({ source: EMBED_SOURCE, type, sessionId }, origin);
    },
    [origin, sessionId],
  );
  // Keep the embedding frame exactly as tall as the card.
  useLayoutEffect(() => {
    if (!origin || !sessionId) return;
    const card = document.querySelector(".card");
    if (!card) return;
    const ro = new ResizeObserver(() =>
      window.parent.postMessage({ source: EMBED_SOURCE, type: "resize", sessionId, height: Math.ceil(card.getBoundingClientRect().height) }, origin),
    );
    ro.observe(card);
    return () => ro.disconnect();
  }, [origin, sessionId]);
  return post;
}

function Checkout({ api, embedded, cardLeft = false }: AppProps) {
  const notify = useToast();
  // Kept in state so choosing a language redraws every screen in it.
  const [lang, showLang] = useState(currentLang);
  const pickWords = async (l: Lang) => {
    if (!(await loadLang(l))) return notify("warn", t("Couldn't change the language"), t("Check your connection and try again."));
    setLang(l, true);
    showLang(l);
  };
  const [session, setSession] = useState<SessionView | null>(null);
  const [screen, show] = useState<Screen>({ name: "loading" });
  // The newest screen always wins, even when an older one is still on its way in.
  const newest = useRef<Screen>(screen);
  const setScreen = useCallback((v: Screen | ((s: Screen) => Screen)) => {
    const from = newest.current;
    newest.current = typeof v === "function" ? v(from) : v;
    const same = from.name === newest.current.name || from.name === "loading";
    if (same) show(newest.current);
    else move(() => flushSync(() => show(newest.current)), (from.name === "review" || from.name === "local") && newest.current.name === "choose" ? "back" : "in", "amount");
  }, []);
  const [mode, setMode] = useState<Mode>("wallet");
  const [busy, setBusy] = useState<string | null>(null);
  const [walletStage, setWalletStage] = useState<"idle" | "approving" | "sent">("idle");
  const post = useParent(session?.id ?? null, embedded);
  const stopRef = useRef<(() => void) | null>(null);
  const [reporting, setReporting] = useState(false);
  // The confirmed moment plays before the receipt, unless the customer arrives after it's already done.
  const [receiptReady, setReceiptReady] = useState(false);
  const sawProgress = useRef(false);
  const milestone = useRef<string>("");

  const startRef = useRef<(q: QuoteView) => void>(() => {});
  useEffect(() => {
    api
      .session()
      .then((s) => {
        setSession(s);
        if (s.brandColor) applyBrand(s.brandColor);
        // Start on the method this checkout actually offers.
        if (!s.options.some((o) => o.modes.includes("wallet"))) setMode("deposit");
        const { progress, quote } = s.resume ?? {};
        // Money that waits for the order has a page of its own, for as long as it waits.
        if (s.protect?.view && s.protect.view.stage !== "paid" && api.hold) return setScreen({ name: "hold", view: s.protect.view });
        if (progress?.step === "expired") return setScreen({ name: "expired" });
        // Back from a wallet app, or a reload: the same address, or how far the payment got. Never the first screen
        // again, or they could pay twice. A wallet payment not yet sent has nothing to go back to.
        if (quote && progress && progress.step !== "awaiting") {
          setMode(quote.mode);
          setScreen({ name: "progress", quote, progress });
          return startRef.current(quote);
        }
        if (quote?.mode === "deposit") {
          setMode("deposit");
          return setScreen({ name: "review", quote });
        }
        // A payment from their bank is under way, or just finished: back to it, never to a second way to pay.
        if (s.localMoney?.open && api.local) return setScreen({ name: "local" });
        // The same for a card page that's still open, or was just paid.
        if (s.card && s.card.state !== "none" && api.card) return setScreen({ name: "card", left: cardLeft && s.card.state === "open" });
        setScreen({ name: "choose" });
      })
      .catch((e) => e instanceof NoConnection ? setScreen({ name: "error", message: e.message, retry: true }) : setScreen({ name: "error", message: t("We couldn't load this checkout. Check the link or ask the store for a new one.") }));
  }, [api, cardLeft]);

  useEffect(() => {
    if (!session) return;
    post("ready");
    void Promise.all([later.receipt(), later.report()]).catch(() => undefined);
  }, [session, post]);
  useEffect(() => () => stopRef.current?.(), []);

  // Move focus to the new content when the screen changes, so keyboard and
  // screen-reader users start at the top of what just appeared.
  const screenRef = useRef<HTMLDivElement>(null);
  const prevScreen = useRef(screen.name);
  useEffect(() => {
    const from = prevScreen.current;
    prevScreen.current = screen.name;
    if (from === screen.name || from === "loading") return;
    screenRef.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }, [screen.name]);

  const choose = async (opt: PayOption) => {
    setBusy(opt.id);
    try {
      // Keep the customer's last choice when this coin allows it; otherwise use what it supports.
      const m: Mode = opt.modes.includes(mode) ? mode : (opt.modes[0] as Mode);
      const quote = await api.quote(opt.id, m);
      setWalletStage("idle");
      setScreen({ name: "review", quote });
    } catch (e) {
      notify("error", t("No price right now"), e instanceof Error ? e.message : t("Try another token."));
    } finally {
      setBusy(null);
    }
  };

  const payByCard = async () => {
    if (!api.card) return;
    setBusy("card");
    // Inside a shop's page this one can't leave, so the card page gets a tab, opened before waiting or the browser blocks it.
    const tab = embedded ? window.open("", "_blank") : null;
    try {
      const { url } = await api.card.start();
      if (tab) (tab.opener = null), (tab.location.href = url);
      else location.assign(url);
      setScreen({ name: "card" });
    } catch (e) {
      tab?.close();
      notify("error", t("Couldn't open the card page"), e instanceof Error ? e.message : t("Pay another way."));
    }
    setBusy(null);
  };

  const requote = useCallback(
    async (prev: QuoteView) => {
      try {
        const quote = await api.quote(prev.option.id, prev.mode);
        const before = displayPay(prev);
        const after = displayPay(quote);
        notify("info", t("Price refreshed"), before === after ? t("Your amount hasn't changed.") : t("{before} to {after} {symbol}", { before, after, symbol: quote.option.symbol }));
        setScreen((s) => (s.name === "review" ? { name: "review", quote } : s));
      } catch {
        notify("error", t("Couldn't refresh the price"), t("Go back and pick the token again."));
      }
    },
    [api, notify],
  );

  const onProgress = useCallback(
    (quote: QuoteView) => (p: Progress) => {
      // While nothing has arrived, keep the address and QR on screen.
      if (p.step === "awaiting") return;
      if (p.step !== "completed") sawProgress.current = true;
      setScreen({ name: "progress", quote, progress: p });
      // The screen itself shows each step; only the finish is announced to the store.
      if (p.step === milestone.current) return;
      milestone.current = p.step;
      if (p.step === "completed") post("completed");
    },
    [post],
  );

  const startWatching = useCallback(
    (quote: QuoteView) => {
      stopRef.current?.();
      milestone.current = "";
      stopRef.current = api.watch(quote.id, onProgress(quote));
    },
    [api, onProgress],
  );

  startRef.current = startWatching;

  // Deposit mode watches the chain as soon as the address is on screen.
  const watchedQuote = screen.name === "review" && screen.quote.mode === "deposit" ? screen.quote : null;
  useEffect(() => {
    if (watchedQuote) startWatching(watchedQuote);
  }, [watchedQuote, startWatching]);

  const payWallet = async (quote: QuoteView, conn: Connection, email?: string) => {
    try {
      if (email && api.hold) {
        await api.hold.pay({ provider: conn.wallet.provider, account: conn.account }, email, setWalletStage);
        setWalletStage("idle");
        return setScreen({ name: "hold", view: null });
      }
      await api.payFromWallet(quote.id, { provider: conn.wallet.provider, account: conn.account }, (stage) => {
        setWalletStage(stage);
        if (stage === "approving") notify("info", t("Approve in {name}", { name: conn.wallet.info.name }), t("Check the amount reads {amount} {symbol}.", { amount: displayPay(quote), symbol: quote.option.symbol }));
      });
      notify("success", t("Payment sent"), t("Waiting for the network to confirm."));
      setTimeout(() => startWatching(quote), 450);
    } catch (err) {
      setWalletStage("idle");
      const e = walletErrorMessage(err);
      notify(e.rejected ? "info" : "warn", e.rejected ? t("Payment not sent") : t("Something went wrong"), e.message);
    }
  };

  /** Same token, the other way of paying: from a browser wallet, or by sending to an address. */
  const switchMode = async (quote: QuoteView, m: Mode) => {
    setMode(m);
    stopRef.current?.();
    try {
      const next = await api.quote(quote.option.id, m);
      setWalletStage("idle");
      setScreen({ name: "review", quote: next });
    } catch {
      notify("error", t("No price right now"), t("Pick the token again."));
    }
  };

  const back = () => {
    stopRef.current?.();
    setWalletStage("idle");
    setScreen({ name: "choose" });
  };
  const close = () => {
    stopRef.current?.();
    post("closed");
  };

  const [localBusy, setLocalBusy] = useState(false);
  const canBack = (screen.name === "review" && walletStage === "idle") || (screen.name === "local" && !screen.paid && !localBusy);

  const completed = screen.name === "progress" && screen.progress.step === "completed";
  useEffect(() => {
    if (!completed) return setReceiptReady(false);
    // Arrived on a finished payment (or the watcher jumped straight to done from the address screen): a short beat, then the receipt.
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const t = setTimeout(() => setReceiptReady(true), reduced ? 700 : sawProgress.current ? 2300 : 1600);
    return () => clearTimeout(t);
  }, [completed]);
  const reportChain = screen.name === "review" || screen.name === "progress" ? screen.quote.option.chain : null;

  return (
    <div className={`shell ${embedded ? "embedded" : ""}`}>
      <main className="card">
        <header className="masthead">
          {canBack ? (
            <button className="icon-btn" onClick={back} aria-label={screen.name === "local" ? t("Back") : t("Back to coins")}>
              <BackIcon />
            </button>
          ) : (
            <span className="icon-spacer" />
          )}
          {screen.name === "choose" || screen.name === "review" || screen.name === "loading" || screen.name === "local" || (screen.name === "card" && !screen.paidAt) ? (
            <h1 className="masthead-title"><T k="{lock} Secure checkout" v={{ lock: <LockIcon /> }} /></h1>
          ) : (
            <span className="masthead-title"><T k="{lock} Secure checkout" v={{ lock: <LockIcon /> }} /></span>
          )}
          {embedded ? (
            <button className="icon-btn" onClick={close} aria-label={t("Close checkout")}>
              <CloseIcon />
            </button>
          ) : (
            <span className="icon-spacer" />
          )}
        </header>

        {session?.testMode && (
          <p className="test-banner" role="note"><T k="{mode} No real money moves here. Don't send coins to this checkout." v={{ mode: <b>{t("Test mode")}</b> }} /></p>
        )}
        <OfflineBanner />

        <div className="screen" key={screen.name} ref={screenRef} tabIndex={-1}>
          {screen.name === "loading" && <Skeleton />}
          {screen.name === "error" && (
            <section className="flow">
              <div className="hero center-stack">
                <h1 className="title">{t("Checkout unavailable")}</h1>
                <p className="hero-sub wide">{screen.message}</p>
                {screen.retry ? (
                  <button className="btn btn-black btn-lg" onClick={() => location.reload()}>
                    {t("Try again")}
                  </button>
                ) : null}
              </div>
            </section>
          )}
          {session && screen.name === "expired" && <Problem session={session} progress={{ step: "expired" }} onReport={() => setReporting(true)} />}
          {session && screen.name === "choose" && <Choose session={session} onCard={() => void payByCard()} onLocal={() => setScreen({ name: "local" })} onChoose={choose} busy={busy} api={api} />}
          {session && api.local && screen.name === "local" && !screen.paid && (
            <Suspense fallback={<Skeleton />}>
              <Local session={session} api={{ ...api, local: api.local }} embedded={embedded} onBack={back} onBusy={setLocalBusy} onReport={() => setReporting(true)} onPaid={(paid) => { post("completed"); setLocalBusy(false); move(() => flushSync(() => setScreen({ name: "local", paid })), "in", "amount"); }} />
            </Suspense>
          )}
          {session && screen.name === "local" && screen.paid && (
            <Suspense fallback={<Skeleton />}>
              <Receipt session={session} quote={null} local={screen.paid} txHash={screen.paid.txHash} paidAt={screen.paid.paidAt} embedded={embedded} onDone={close} api={api} onReport={() => setReporting(true)} />
            </Suspense>
          )}
          {session && api.hold && screen.name === "hold" && !screen.paid && (
            <Suspense fallback={<Skeleton />}>
              <Hold session={session} hold={api.hold} first={screen.view} onPaid={({ txHash }) => { post("completed"); move(() => flushSync(() => setScreen({ name: "hold", view: null, paid: { txHash, paidAt: Date.now() } })), "in", "amount"); }} />
            </Suspense>
          )}
          {session && screen.name === "hold" && screen.paid && (
            <Suspense fallback={<Skeleton />}>
              <Receipt session={session} quote={null} txHash={screen.paid.txHash} paidAt={screen.paid.paidAt} embedded={embedded} onDone={close} api={api} onReport={() => setReporting(true)} />
            </Suspense>
          )}
          {session && api.card && screen.name === "card" && !screen.paidAt && (
            <Suspense fallback={<Skeleton />}>
              <Card session={session} card={api.card} tab={embedded} left={!!screen.left} onReport={() => setReporting(true)}
                onPaid={({ paidAt }) => { post("completed"); move(() => flushSync(() => setScreen({ name: "card", paidAt })), "in", "amount"); }}
                onFree={(said) => {
                  if (!said) notify("info", t("Your card wasn't charged"), t("Try again, or pay another way."));
                  setScreen({ name: "choose" });
                }} />
            </Suspense>
          )}
          {session && screen.name === "card" && screen.paidAt && (
            <Suspense fallback={<Skeleton />}>
              <Receipt session={session} quote={null} cardCents={session.card?.amountCents ?? session.amountCents} txHash="" paidAt={screen.paidAt} embedded={embedded} onDone={close} api={api} onReport={() => setReporting(true)} />
            </Suspense>
          )}
          {session && screen.name === "review" && (
            <Review
              session={session}
              quote={screen.quote}
              walletStage={walletStage}
              onPay={(conn, email) => payWallet(screen.quote, conn, email)}
              onRequote={() => requote(screen.quote)}
              onSwitch={(m) => switchMode(screen.quote, m)}
              onOtherToken={back}
              onReport={() => setReporting(true)}
            />
          )}
          {session && screen.name === "progress" && screen.progress.step === "completed" && receiptReady && (
            <div className="swap-in receipt-in">
              <Suspense fallback={<Skeleton />}>
              <Receipt session={session} quote={screen.quote} txHash={screen.progress.txHash} paidAt={screen.progress.paidAt} {...(screen.progress.paidOn ? { paidOn: screen.progress.paidOn } : {})} embedded={embedded} onDone={close} api={api} onReport={() => setReporting(true)} />
              </Suspense>
            </div>
          )}
          {session && screen.name === "progress" && (screen.progress.step === "expired" || screen.progress.step === "underpaid") && (
            <Problem session={session} progress={screen.progress} onReport={() => setReporting(true)} />
          )}
          {session && screen.name === "progress" && !["expired", "underpaid"].includes(screen.progress.step) && !(screen.progress.step === "completed" && receiptReady) && (
            <ProgressView session={session} quote={screen.quote} progress={screen.progress} onReport={() => setReporting(true)} api={api} />
          )}
        </div>

        {session && reporting && (
          <Suspense fallback={null}>
            <ReportSheet api={api} session={session} chain={reportChain} onClose={() => setReporting(false)} />
          </Suspense>
        )}

        <footer className="foot">
          {session?.poweredBy && /^https:\/\//.test(session.poweredBy) ? (
            <a className="foot-brand" href={session.poweredBy} target="_blank" rel="noopener noreferrer" title={t("Take crypto payments like this shop")}><T k="Secured by {name}" v={{ name: <RecievrLogo height={18} label={BRAND.name} /> }} /></a>
          ) : (
            <>
              <T k="Secured by {name}" v={{ name: <RecievrLogo height={18} label={BRAND.name} /> }} />
            </>
          )}
          <span className="foot-sep" aria-hidden="true" />
          {t("We never hold your keys")}
          {session?.poweredBy && /^https:\/\//.test(session.poweredBy) ? (
            <>
              <span className="foot-sep" aria-hidden="true" />
              <a className="foot-link" href={new URL("/payer-terms/", session.poweredBy).href} target="_blank" rel="noopener noreferrer">{t("Terms")}</a>
            </>
          ) : null}
          <span className="foot-sep" aria-hidden="true" />
          <select className="foot-lang" aria-label={t("Language")} value={lang} onChange={(e) => void pickWords(e.target.value as Lang)}>
            {Object.entries(LANGUAGES).map(([code, name]) => (
              <option key={code} value={code} lang={code}>
                {name}
              </option>
            ))}
          </select>
        </footer>
      </main>
    </div>
  );
}

function Skeleton() {
  return (
    <section className="flow" aria-label={t("Loading checkout")}>
      <div className="sk sk-hero" />
      <div className="sk sk-card" />
    </section>
  );
}

/** The shop's accent colour on buttons, darkened until white text on it stays easy to read. */
function applyBrand(hex: string) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
  let [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
  const lum = (c: number) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const contrast = () => 1.05 / (0.2126 * lum(r) + 0.7152 * lum(g) + 0.0722 * lum(b) + 0.05);
  for (let i = 0; i < 20 && contrast() < 4.5; i++) [r, g, b] = [r * 0.9, g * 0.9, b * 0.9];
  const css = (f: number) => `rgb(${Math.round(r * f)}, ${Math.round(g * f)}, ${Math.round(b * f)})`;
  document.documentElement.style.setProperty("--accent-500", css(1));
  document.documentElement.style.setProperty("--accent-600", css(0.85));
}

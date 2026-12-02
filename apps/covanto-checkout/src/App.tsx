import { EMBED_SOURCE, type EmbedMessage } from "@covanto/core/embed-protocol";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CheckoutApi, Mode, PayOption, Progress, QuoteView, SessionView } from "./api";
import { Choose } from "./screens/Choose";
import { Problem, ProgressView } from "./screens/Progress";
import { Receipt } from "./screens/Receipt";
import { Review, displayPay } from "./screens/Review";
import { FeedbackProvider, OfflineBanner, useToast } from "./ui/feedback";
import { BackIcon, CloseIcon, ShieldIcon } from "./ui/primitives";
import { CovantoMark } from "./ui/route";
import { walletErrorMessage, type Connection } from "./wallet/wallet";

type Screen =
  | { name: "loading" }
  | { name: "error"; message: string }
  | { name: "choose" }
  | { name: "review"; quote: QuoteView }
  | { name: "progress"; quote: QuoteView; progress: Progress };

export function App(props: { api: CheckoutApi; embedded: boolean }) {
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

function Checkout({ api, embedded }: { api: CheckoutApi; embedded: boolean }) {
  const notify = useToast();
  const [session, setSession] = useState<SessionView | null>(null);
  const [screen, setScreen] = useState<Screen>({ name: "loading" });
  const [mode, setMode] = useState<Mode>("wallet");
  const [busy, setBusy] = useState<string | null>(null);
  const [walletStage, setWalletStage] = useState<"idle" | "approving" | "sent">("idle");
  const post = useParent(session?.id ?? null, embedded);
  const stopRef = useRef<(() => void) | null>(null);
  const milestone = useRef<string>("");

  useEffect(() => {
    api
      .session()
      .then((s) => {
        setSession(s);
        // Start on the method this checkout actually offers.
        if (!s.options.some((o) => o.modes.includes("wallet"))) setMode("deposit");
        setScreen({ name: "choose" });
      })
      .catch(() => setScreen({ name: "error", message: "We couldn't load this checkout. Check the link or ask the store for a new one." }));
  }, [api]);

  useEffect(() => {
    if (session) post("ready");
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
      const m: Mode = opt.modes.includes(mode) ? mode : (opt.modes[0] as Mode);
      if (m !== mode) {
        setMode(m);
        notify("info", `${opt.chainName} uses Send to address`, "Switched for you.");
      }
      const quote = await api.quote(opt.id, m);
      setWalletStage("idle");
      setScreen({ name: "review", quote });
    } catch (e) {
      notify("error", "No price right now", e instanceof Error ? e.message : "Try another token.");
    } finally {
      setBusy(null);
    }
  };

  const requote = useCallback(
    async (prev: QuoteView) => {
      try {
        const quote = await api.quote(prev.option.id, prev.mode);
        const before = displayPay(prev);
        const after = displayPay(quote);
        notify("info", "Price refreshed", before === after ? "Your amount hasn't changed." : `${before} to ${after} ${quote.option.symbol}`);
        setScreen((s) => (s.name === "review" ? { name: "review", quote } : s));
      } catch {
        notify("error", "Couldn't refresh the price", "Go back and pick the token again.");
      }
    },
    [api, notify],
  );

  const onProgress = useCallback(
    (quote: QuoteView) => (p: Progress) => {
      // While nothing has arrived, keep the address and QR on screen.
      if (p.step === "awaiting") return;
      setScreen({ name: "progress", quote, progress: p });
      const key = p.step === "confirming" ? (p.have * 2 >= p.need ? "half" : "confirming") : p.step;
      if (key === milestone.current) return;
      milestone.current = key;
      if (p.step === "detected") notify("success", "Payment detected", `Confirming on ${quote.option.chainName}.`);
      else if (key === "half") notify("info", "Halfway confirmed", "Almost there.");
      else if (p.step === "completed") {
        notify("success", "Payment complete", "The store has been told.");
        post("completed");
      }
    },
    [notify, post],
  );

  const startWatching = useCallback(
    (quote: QuoteView) => {
      stopRef.current?.();
      milestone.current = "";
      stopRef.current = api.watch(quote.id, onProgress(quote));
    },
    [api, onProgress],
  );

  // Deposit mode watches the chain as soon as the address is on screen.
  const watchedQuote = screen.name === "review" && screen.quote.mode === "deposit" ? screen.quote : null;
  useEffect(() => {
    if (watchedQuote) startWatching(watchedQuote);
  }, [watchedQuote, startWatching]);

  const payWallet = async (quote: QuoteView, conn: Connection) => {
    try {
      await api.payFromWallet(quote.id, { provider: conn.wallet.provider, account: conn.account }, (stage) => {
        setWalletStage(stage);
        if (stage === "approving") notify("info", `Approve in ${conn.wallet.info.name}`, `Check the amount reads ${displayPay(quote)} ${quote.option.symbol}.`);
      });
      notify("success", "Payment sent", "Waiting for the network to confirm.");
      setTimeout(() => startWatching(quote), 450);
    } catch (err) {
      setWalletStage("idle");
      const e = walletErrorMessage(err);
      notify(e.rejected ? "info" : "warn", e.rejected ? "Payment not sent" : "Something went wrong", e.message);
    }
  };

  /** Same token, but paid by sending to an address (any wallet or exchange). */
  const switchToAddress = async (quote: QuoteView) => {
    setMode("deposit");
    try {
      const next = await api.quote(quote.option.id, "deposit");
      setScreen({ name: "review", quote: next });
      notify("info", "Send to an address", "Scan the code or copy the details below.");
    } catch {
      notify("error", "No price right now", "Pick the token again.");
    }
  };

  const back = () => {
    stopRef.current?.();
    setWalletStage("idle");
    setScreen({ name: "choose" });
    notify("info", "Pick another token");
  };
  const close = () => {
    stopRef.current?.();
    post("closed");
  };

  const canBack = screen.name === "review" && walletStage === "idle";

  return (
    <div className={`shell ${embedded ? "embedded" : ""}`}>
      <main className="card">
        <header className="masthead">
          {canBack ? (
            <button className="icon-btn" onClick={back} aria-label="Back to tokens">
              <BackIcon />
            </button>
          ) : (
            <span className="merchant-mark" aria-hidden="true">
              {session?.merchantName.slice(0, 1) ?? ""}
            </span>
          )}
          <div className="merchant">
            <div className="merchant-name">{session?.merchantName ?? "\u00a0"}</div>
            <div className="merchant-domain">
              {session && (
                <>
                  <ShieldIcon /> {session.merchantDomain}
                </>
              )}
            </div>
          </div>
          {embedded && (
            <button className="icon-btn" onClick={close} aria-label="Close checkout">
              <CloseIcon />
            </button>
          )}
        </header>

        <OfflineBanner />

        <div className="screen" key={screen.name} ref={screenRef} tabIndex={-1}>
          {screen.name === "loading" && <Skeleton />}
          {screen.name === "error" && (
            <section className="pane main">
              <h1 className="title">Checkout unavailable</h1>
              <p className="muted">{screen.message}</p>
            </section>
          )}
          {session && screen.name === "choose" && <Choose session={session} mode={mode} setMode={setMode} onChoose={choose} busy={busy} api={api} />}
          {session && screen.name === "review" && (
            <Review
              session={session}
              quote={screen.quote}
              walletStage={walletStage}
              onPay={(conn) => payWallet(screen.quote, conn)}
              onRequote={() => requote(screen.quote)}
              onUseAddress={() => switchToAddress(screen.quote)}
              onOtherToken={back}
            />
          )}
          {session && screen.name === "progress" && screen.progress.step === "completed" && (
            <Receipt session={session} quote={screen.quote} txHash={screen.progress.txHash} paidAt={screen.progress.paidAt} embedded={embedded} onDone={close} />
          )}
          {session && screen.name === "progress" && (screen.progress.step === "expired" || screen.progress.step === "underpaid") && (
            <Problem session={session} kind={screen.progress.step} {...(screen.progress.step === "underpaid" ? { receivedCents: screen.progress.receivedCents } : {})} />
          )}
          {session && screen.name === "progress" && !["completed", "expired", "underpaid"].includes(screen.progress.step) && (
            <ProgressView session={session} quote={screen.quote} progress={screen.progress} />
          )}
        </div>

        <footer className="foot">
          <CovantoMark size={14} /> <b>Covanto Secure</b>
          <span className="foot-sep" aria-hidden="true" />
          We never hold your keys
        </footer>
      </main>
    </div>
  );
}

function Skeleton() {
  return (
    <section className="pane main" aria-label="Loading checkout">
      <div className="sk sk-pill" />
      <div className="sk sk-amount" />
      <div className="sk sk-row" />
      <div className="sk sk-row" />
      <div className="sk sk-row" />
    </section>
  );
}

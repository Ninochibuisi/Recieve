import { useEffect, useRef, useState } from "react";
import type { CardApi, SessionView } from "../api";
import { t } from "../i18n";
import { useEvery } from "../every";
import { Orb } from "../ui/orb";
import { PayButton, ReportLink } from "../ui/primitives";

/** While the card page is open elsewhere, and the moment after. The server asks the provider; coming back proves nothing. */
export function Card({ session, card, tab, left, onPaid, onFree, onReport }: { session: SessionView; card: CardApi; /** The card page is in its own tab, because a shop's page can't be left. */ tab: boolean; /** They just pressed back on the card page. */ left: boolean; onPaid: (p: { paidAt: number }) => void; onFree: (said: boolean) => void; onReport: () => void }) {
  const [paid, setPaid] = useState(session.card?.state === "paid");
  const [busy, setBusy] = useState<"open" | "leave" | null>(null);
  const [oops, setOops] = useState<string | null>(null);

  const see = (s: "none" | "open" | "paid") => {
    if (s === "paid") setPaid(true);
    // The card page ended without a payment.
    if (s === "none") onFree(false);
  };
  useEvery(3_000, !paid && busy === null, async () => see(await card.status()));
  useEvery(2_000, paid, async () => {
    const done = await card.finished();
    if (done) onPaid(done);
  });

  const leave = async () => {
    setBusy("leave");
    setOops(null);
    try {
      if ((await card.leave()) === "free") return onFree(true);
      setPaid(true);
    } catch (e) {
      setOops(e instanceof Error ? e.message : t("Something went wrong. Try again."));
    }
    setBusy(null);
  };
  const tried = useRef(false);
  useEffect(() => {
    if (!left || tried.current) return;
    tried.current = true;
    void leave();
  });
  const open = async () => {
    setBusy("open");
    setOops(null);
    const w = tab ? window.open("", "_blank") : null;
    try {
      const { url } = await card.start();
      if (w) (w.opener = null), (w.location.href = url);
      else location.assign(url);
    } catch (e) {
      w?.close();
      setOops(e instanceof Error ? e.message : t("Something went wrong. Try again."));
    }
    setBusy(null);
  };

  return (
    <section className="flow">
      <div className="hero center-stack" data-thing="amount">
        <Orb phase={paid ? "confirmed" : "listening"} {...(paid ? { frac: 1 } : {})} />
        <h1 className="title" aria-live="polite">{paid ? t("Payment confirmed") : t("Waiting for your card payment")}</h1>
        <p className="hero-sub wide">{paid ? t("{merchantName} has been told. Getting your receipt ready.", { merchantName: session.merchantName }) : t("Finished paying? This updates on its own.")}</p>
      </div>
      {oops ? <p className="consent-error" role="alert">{oops}</p> : null}
      {paid ? null : (
        <div className="actions">
          <PayButton onClick={() => void open()} disabled={busy === "leave"} state={busy === "open" ? "busy" : "idle"} busyLabel={t("Opening")}>{t("Back to the card page")}</PayButton>
          <PayButton variant="soft" onClick={() => void leave()} disabled={busy === "open"} state={busy === "leave" ? "busy" : "idle"} busyLabel={t("Closing the card page")}>{t("Pay another way")}</PayButton>
        </div>
      )}
      {paid ? null : <ReportLink onReport={onReport} />}
    </section>
  );
}

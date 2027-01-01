import { useState } from "react";
import { formatUsd } from "@recievr/core/amounts";
import type { HoldApi, HoldView, SessionView } from "../api";
import { useEvery } from "../every";
import { dateLocale, t } from "../i18n";
import { Orb, Timeline } from "../ui/orb";
import { PayButton } from "../ui/primitives";
import { PayCard, ToPill } from "../ui/sheet";
import { findAccount, useInjectedWallets, walletErrorMessage } from "../wallet/wallet";

const by = (iso: string) => new Date(iso).toLocaleString(dateLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** Money that waits for the order: where it is, when it moves, and the two buttons that are the buyer's alone. */
export function Hold({ session, hold, first, onPaid }: { session: SessionView; hold: HoldApi; first: HoldView | null; onPaid: (v: { txHash: string }) => void }) {
  const [v, setV] = useState(first);
  const [busy, setBusy] = useState<"accept" | "dispute" | "say" | null>(null);
  const [asked, setAsked] = useState<"accept" | "dispute" | null>(null);
  const [oops, setOops] = useState<string | null>(null);
  const [text, setText] = useState("");
  const { wallets } = useInjectedWallets();
  const over = v?.stage === "returned" || v?.stage === "paid";
  // After a button, the network needs a moment before the new step can be believed.
  useEvery(asked || !v || v.stage === "waiting" ? 3_000 : 30_000, !over, async () => {
    const n = await hold.status();
    if (n && n.stage !== v?.stage) setAsked(null);
    setV(n);
    if (n?.stage === "paid" && n.txHash) onPaid({ txHash: n.txHash });
  });

  const press = async (what: "accept" | "dispute") => {
    setOops(null);
    setBusy(what);
    try {
      const w = v && (await findAccount(wallets, v.payer));
      if (!w) throw new Error(t("Open this page in the wallet you paid from."));
      await hold.press(w, what);
      setAsked(what);
    } catch (e) {
      const w = walletErrorMessage(e);
      // Our own words where we have them; a wallet's errors are often code.
      setOops(w.rejected ? t("Nothing was changed.") : e instanceof Error && !("code" in e) ? e.message : w.message);
    }
    setBusy(null);
  };
  const say = async () => {
    setBusy("say");
    setOops(null);
    try {
      setV(await hold.say(text.trim()));
      setText("");
    } catch (e) {
      setOops(e instanceof Error ? e.message : t("Something went wrong. Try again."));
    }
    setBusy(null);
  };

  if (!v || v.stage === "waiting")
    return (
      <section className="flow">
        <div className="hero center-stack" data-thing="amount">
          <Orb phase="confirming" frac={0.5} />
          <h1 className="title" aria-live="polite">{t("Putting your money somewhere safe")}</h1>
          <p className="hero-sub wide">{t("Usually under a minute.")}</p>
        </div>
      </section>
    );

  const name = { merchantName: session.merchantName };
  const head = {
    held: [t("Waiting for {merchantName} to send it", name), t("Not sent by {date}? You get everything back.", { date: by(v.sendBy) })],
    sent: [t("It's on its way"), v.canObject && v.objectBy ? t("The shop is paid on {date}, or sooner if you say you have it.", { date: by(v.objectBy) }) : t("The time to object has ended. The shop is being paid.")],
    disputed: [t("Your money is safe while we sort this out"), t("Write what happened. {merchantName} sees it and can answer. If you can't agree, our team decides.", name)],
    returned: [t("Your money came back"), t("All {amount} is in the wallet you paid from.", { amount: formatUsd(v.returnedCents) })],
    paid: [t("Payment confirmed"), t("{merchantName} has been told. Getting your receipt ready.", name)],
  }[v.stage] as [string, string];

  return (
    <section className="flow">
      <PayCard session={session}>
        <ToPill session={session} />
        <div className="hero-label">{v.stage === "returned" ? t("Returned") : t("Waiting safely")}</div>
        <div className="hero-amount num due-amount">{formatUsd(session.amountCents)}</div>
        <div className="hero-sub">{session.reference}</div>
      </PayCard>
      <div className="hold-head">
        <h1 className="title" aria-live="polite">{head[0]}</h1>
        <p className="hero-sub wide">{head[1]}</p>
      </div>
      {v.stage === "held" || v.stage === "sent" ? (
        <div className="sheet-card">
          <Timeline
            stages={[
              { label: t("Paid"), state: "done" },
              { label: v.tracking ? t("Sent: {tracking}", { tracking: v.tracking }) : t("Sent"), state: v.stage === "sent" ? "done" : "now" },
              { label: t("You have it"), state: v.stage === "sent" ? "now" : "next" },
              { label: t("{merchantName} paid", name), state: "next" },
            ]}
          />
        </div>
      ) : null}

      {v.stage === "disputed" ? (
        <div className="sheet-card hold-talk">
          {v.notes.length ? (
            <ul className="hold-notes">
              {v.notes.map((n, i) => (
                <li key={i} className={n.from}>
                  <span className="t-label">{n.from === "buyer" ? t("You") : session.merchantName}</span>
                  <p>{n.text}</p>
                </li>
              ))}
            </ul>
          ) : null}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void say();
            }}
          >
            <label className="field">
              <span className="field-label">{t("What happened?")}</span>
              <textarea className="field-input" rows={3} maxLength={1_000} value={text} onChange={(e) => setText(e.target.value)} />
            </label>
            <PayButton type="submit" disabled={!text.trim()} state={busy === "say" ? "busy" : "idle"} busyLabel={t("Sending")}>{t("Send")}</PayButton>
          </form>
        </div>
      ) : null}

      {oops ? <p className="consent-error" role="alert">{oops}</p> : null}
      {asked ? <p className="local-note" role="status">{t("Your wallet sent it. Waiting for the network.")}</p> : null}
      {over || asked ? null : (
        <div className="actions">
          <PayButton variant={v.stage === "sent" ? "black" : "soft"} onClick={() => void press("accept")} disabled={busy !== null && busy !== "accept"} state={busy === "accept" ? "busy" : "idle"} busyLabel={t("Check your wallet")}>{t("I have it. Pay the shop")}</PayButton>
          {v.canObject ? <PayButton variant="soft" onClick={() => void press("dispute")} disabled={busy !== null && busy !== "dispute"} state={busy === "dispute" ? "busy" : "idle"} busyLabel={t("Check your wallet")}>{t("Something's wrong")}</PayButton> : null}
        </div>
      )}
    </section>
  );
}

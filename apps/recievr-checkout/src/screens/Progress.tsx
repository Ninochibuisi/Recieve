import { T, t } from "../i18n";
import { formatUsd } from "@recievr/core/amounts";
import type { CheckoutApi, Progress, QuoteView, SessionView } from "../api";
import { CopyField } from "../ui/clipboard";
import { AddressBlock, PayButton, ReportLink, humanEta } from "../ui/primitives";
import { Breakdown } from "../ui/sheet";
import { Orb, Timeline, type OrbPhase, type Stage } from "../ui/orb";
import { EmailReceipt } from "./EmailReceipt";
import { displayPay } from "./Review";

const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

export function ProgressView({ session, quote, progress, onReport, api }: { session: SessionView; quote: QuoteView; progress: Progress; onReport: () => void; api?: CheckoutApi }) {
  const signing = progress.step === "signing";
  const review = progress.step === "review";
  const confirming = progress.step === "confirming";
  const confirmed = progress.step === "completed";
  const frac = confirming ? progress.have / progress.need : progress.step === "detected" ? 0.04 : 0;
  const phase: OrbPhase = confirmed ? "confirmed" : confirming ? "confirming" : progress.step === "detected" ? "seen" : "listening";

  const on = progress.paidOn?.chainName ?? quote.option.chainName;
  const title = confirmed ? t("Payment confirmed") : signing ? t("Approve in your wallet") : review ? t("Your payment is being checked") : progress.step === "detected" ? t("Payment received") : t("Confirming your payment");
  const sub = confirmed
    ? t("{merchantName} has been told. Getting your receipt ready.", { merchantName: session.merchantName })
    : review
      ? t("It arrived and is getting a routine check. {merchantName} will be in touch; there's nothing you need to do.", { merchantName: session.merchantName })
      : signing
        ? t("Your wallet shows the exact amount. Nothing moves until you approve.")
        : confirming
          ? t("The network is confirming it. {time} left.", { time: capitalize(humanEta(progress.etaSeconds)) })
          : t("We see it on {on}. Confirmations start now.", { on });

  const stages: Stage[] = [
    { label: signing ? t("Approve in your wallet") : t("Sent"), state: signing ? "now" : "done" },
    { label: t("Seen on {on}", { on }), state: signing ? "next" : "done" },
    {
      label: t("Confirming"),
      state: confirmed ? "done" : confirming || progress.step === "detected" || review ? "now" : "next",
      ...(confirming ? { note: t("{have} of {need}", { have: progress.have, need: progress.need }) } : {}),
    },
    { label: t("{merchantName} paid", { merchantName: session.merchantName }), state: confirmed ? "done" : "next" },
  ];

  return (
    <section className="flow">
      <div className="hero center-stack">
        <Orb phase={phase} frac={frac}>
          {confirming ? (
            <>
              <b className="num">
                {progress.have}/{progress.need}
              </b>
              <span>{t("confirmed")}</span>
            </>
          ) : null}
        </Orb>
        <h1 className="title" aria-live="polite">
          {title}
        </h1>
        <p className="hero-sub wide">{sub}</p>
        {progress.paidOn && (
          <p className="hero-sub wide"><T k="You sent it on {chainName}, not {chainName2}. We found it and matched it to your order." v={{ chainName: progress.paidOn.chainName, chainName2: quote.option.chainName }} /></p>
        )}
      </div>

      <Timeline stages={stages} />

      <Breakdown
        rows={[
          { label: t("You sent"), value: <span className="num">{progress.paidOn && progress.paidOn.symbol !== quote.option.symbol ? progress.paidOn.symbol : `${displayPay(quote)} ${quote.option.symbol}`}</span> },
          { label: t("To"), value: session.merchantName },
          { label: t("Amount"), strong: true, value: <span className="num">{formatUsd(session.amountCents)}</span> },
        ]}
      />

      {!signing && !review && api && <EmailReceipt session={session} api={api} />}
      {!signing && !confirmed && <p className="foot-note"><T k="You can close this page. It finishes on its own and {merchantName} is told automatically." v={{ merchantName: session.merchantName }} /></p>}
      {!signing && !confirmed && <ReportLink onReport={onReport} />}
    </section>
  );
}

export function Problem({ session, progress, onReport }: { session: SessionView; progress: Extract<Progress, { step: "expired" | "underpaid" }>; onReport: () => void }) {
  if (progress.step === "expired") {
    return (
      <section className="flow">
        <div className="hero center-stack">
          <span className="state-badge muted-badge" aria-hidden="true">
            !
          </span>
          <h1 className="title">{t("This checkout has expired")}</h1>
          <p className="hero-sub wide">{t("No payment arrived in time and nothing was charged. If you already sent it, it will still be matched to your order.")}</p>
        </div>
        {session.returnUrl ? <PayButton href={session.returnUrl}><T k="Back to {merchantName}" v={{ merchantName: session.merchantName }} /></PayButton> : null}
        <ReportLink onReport={onReport} label={t("Already paid? Tell us and we'll check")} />
      </section>
    );
  }
  const { receivedCents, missingCents, topUp } = progress;
  return (
    <section className="flow">
      <div className="hero center-stack">
        <span className="state-badge warn-badge" aria-hidden="true">
          !
        </span>
        <h1 className="title">{t("This payment is short")}</h1>
        <p className="hero-sub wide">{topUp ? t("Send the rest to the same address and your order completes.") : t("{merchantName} has been told and will contact you about the rest or a refund.", { merchantName: session.merchantName })}</p>
      </div>

      <Breakdown
        rows={[
          { label: t("Order total"), value: <span className="num">{formatUsd(session.amountCents)}</span> },
          { label: t("Received"), value: <span className="num">{formatUsd(receivedCents)}</span> },
          { label: t("Still missing"), strong: true, value: <span className="num">{formatUsd(missingCents)}</span> },
        ]}
      />

      {topUp && (
        <>
          <div className="sheet-card send-card">
            <p className="qr-hint"><T k="Send {missingCents} in {symbol} on {chainName}." v={{ missingCents: <b>{formatUsd(missingCents)}</b>, symbol: topUp.symbol, chainName: topUp.chainName }} /></p>
            <CopyField label={t("Same address")} kind="address" badge={topUp.chainName} value={topUp.address} display={<AddressBlock address={topUp.address} />} />
          </div>
          <div className="watching small"><T k="{pulse} Waiting for the rest" v={{ pulse: <span className="pulse" aria-hidden="true" /> }} /></div>
          <p className="foot-note"><T k="If you'd rather not, {merchantName} has been told and will contact you about the rest or a refund." v={{ merchantName: session.merchantName }} /></p>
        </>
      )}
      {session.returnUrl ? <PayButton variant={topUp ? "soft" : "black"} href={session.returnUrl}><T k="Back to {merchantName}" v={{ merchantName: session.merchantName }} /></PayButton> : null}
      <ReportLink onReport={onReport} />
    </section>
  );
}

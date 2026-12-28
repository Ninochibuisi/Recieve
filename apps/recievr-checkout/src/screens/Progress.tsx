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
  const title = confirmed ? "Payment confirmed" : signing ? "Approve in your wallet" : review ? "Your payment is being checked" : progress.step === "detected" ? "Payment received" : "Confirming your payment";
  const sub = confirmed
    ? `${session.merchantName} has been told. Getting your receipt ready.`
    : review
      ? `It arrived and is getting a routine check. ${session.merchantName} will be in touch; there's nothing you need to do.`
      : signing
        ? "Your wallet shows the exact amount. Nothing moves until you approve."
        : confirming
          ? `The network is confirming it. ${capitalize(humanEta(progress.etaSeconds))} left.`
          : `We see it on ${on}. Confirmations start now.`;

  const stages: Stage[] = [
    { label: signing ? "Approve in your wallet" : "Sent", state: signing ? "now" : "done" },
    { label: `Seen on ${on}`, state: signing ? "next" : "done" },
    {
      label: "Confirming",
      state: confirmed ? "done" : confirming || progress.step === "detected" || review ? "now" : "next",
      ...(confirming ? { note: `${progress.have} of ${progress.need}` } : {}),
    },
    { label: `${session.merchantName} paid`, state: confirmed ? "done" : "next" },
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
              <span>confirmed</span>
            </>
          ) : null}
        </Orb>
        <h1 className="title" aria-live="polite">
          {title}
        </h1>
        <p className="hero-sub wide">{sub}</p>
        {progress.paidOn && (
          <p className="hero-sub wide">
            You sent it on {progress.paidOn.chainName}, not {quote.option.chainName}. We found it and matched it to your order.
          </p>
        )}
      </div>

      <Timeline stages={stages} />

      <Breakdown
        rows={[
          { label: "You sent", value: <span className="num">{progress.paidOn && progress.paidOn.symbol !== quote.option.symbol ? progress.paidOn.symbol : `${displayPay(quote)} ${quote.option.symbol}`}</span> },
          { label: "To", value: session.merchantName },
          { label: "Amount", strong: true, value: <span className="num">{formatUsd(session.amountCents)}</span> },
        ]}
      />

      {!signing && !review && api && <EmailReceipt session={session} api={api} />}
      {!signing && !confirmed && <p className="foot-note">You can close this page. It finishes on its own and {session.merchantName} is told automatically.</p>}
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
          <h1 className="title">This checkout has expired</h1>
          <p className="hero-sub wide">No payment arrived in time and nothing was charged. If you already sent it, it will still be matched to your order.</p>
        </div>
        <PayButton href={session.returnUrl}>Back to {session.merchantName}</PayButton>
        <ReportLink onReport={onReport} label="Already paid? Tell us and we'll check" />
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
        <h1 className="title">This payment is short</h1>
        <p className="hero-sub wide">{topUp ? `Send the rest to the same address and your order completes.` : `${session.merchantName} has been told and will contact you about the rest or a refund.`}</p>
      </div>

      <Breakdown
        rows={[
          { label: "Order total", value: <span className="num">{formatUsd(session.amountCents)}</span> },
          { label: "Received", value: <span className="num">{formatUsd(receivedCents)}</span> },
          { label: "Still missing", strong: true, value: <span className="num">{formatUsd(missingCents)}</span> },
        ]}
      />

      {topUp && (
        <>
          <div className="sheet-card send-card">
            <p className="qr-hint">
              Send <b>{formatUsd(missingCents)}</b> in {topUp.symbol} on {topUp.chainName}.
            </p>
            <CopyField label="Same address" kind="address" badge={topUp.chainName} value={topUp.address} display={<AddressBlock address={topUp.address} />} />
          </div>
          <div className="watching small">
            <span className="pulse" aria-hidden="true" /> Waiting for the rest
          </div>
          <p className="foot-note">If you'd rather not, {session.merchantName} has been told and will contact you about the rest or a refund.</p>
        </>
      )}
      <PayButton variant={topUp ? "soft" : "black"} href={session.returnUrl}>
        Back to {session.merchantName}
      </PayButton>
      <ReportLink onReport={onReport} />
    </section>
  );
}

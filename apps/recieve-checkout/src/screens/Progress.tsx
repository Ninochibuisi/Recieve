import { formatUsd } from "@recieve/core/amounts";
import type { Progress, QuoteView, SessionView } from "../api";
import { CopyField } from "../ui/clipboard";
import { AddressBlock, PayButton, humanEta } from "../ui/primitives";
import { BigRing, Breakdown } from "../ui/sheet";
import { displayPay } from "./Review";

const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

export function ProgressView({ session, quote, progress }: { session: SessionView; quote: QuoteView; progress: Progress }) {
  const signing = progress.step === "signing";
  const review = progress.step === "review";
  const confirming = progress.step === "confirming";
  const frac = confirming ? progress.have / progress.need : progress.step === "detected" ? 0.04 : 0;

  return (
    <section className="flow">
      <div className="hero center-stack">
        <BigRing frac={frac}>
          {confirming ? (
            <>
              <b className="num">
                {progress.have}/{progress.need}
              </b>
              <span>confirmed</span>
            </>
          ) : (
            <span className="ring-dot" aria-hidden="true" />
          )}
        </BigRing>
        <h1 className="title">{signing ? "Approve in your wallet" : review ? "Your payment is being checked" : "Confirming your payment"}</h1>
        <p className="hero-sub wide">
          {review
            ? `It arrived and is getting a routine check. ${session.merchantName} will be in touch; there's nothing you need to do.`
            : signing
              ? "Your wallet shows the exact amount. Nothing moves until you approve."
              : confirming
                ? `Seen on ${quote.option.chainName}. ${capitalize(humanEta(progress.etaSeconds))} left.`
                : `Seen on ${quote.option.chainName}. Confirmations start now.`}
        </p>
      </div>

      <Breakdown
        rows={[
          { label: "You sent", value: <span className="num">{displayPay(quote)} {quote.option.symbol}</span> },
          { label: "To", value: session.merchantName },
          { label: "Amount", strong: true, value: <span className="num">{formatUsd(session.amountCents)}</span> },
        ]}
      />

      {!signing && <p className="foot-note">You can close this page. It finishes on its own and {session.merchantName} is told automatically.</p>}
    </section>
  );
}

export function Problem({ session, progress }: { session: SessionView; progress: Extract<Progress, { step: "expired" | "underpaid" }> }) {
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
    </section>
  );
}

import { formatUsd } from "@covanto/core/amounts";
import type { Progress, QuoteView, SessionView } from "../api";
import { AddressBlock, PayButton, humanEta } from "../ui/primitives";
import { CopyField } from "../ui/clipboard";
import { Route } from "../ui/route";
import { routeEnds } from "./Review";

const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

export function ProgressView({ session, quote, progress }: { session: SessionView; quote: QuoteView; progress: Progress }) {
  const signing = progress.step === "signing";
  const review = progress.step === "review";
  const confirming = progress.step === "confirming";
  const frac = confirming ? progress.have / progress.need : progress.step === "detected" ? 0.04 : 0;

  const note = signing ? (
    <span>Waiting for your approval</span>
  ) : confirming ? (
    <span>
      <b className="num">
        {progress.have} of {progress.need}
      </b>{" "}
      confirmations
    </span>
  ) : (
    <span>Payment seen, confirming</span>
  );

  return (
    <>
    <aside className="pane summary">
      <Route phase={signing ? "signing" : "moving"} {...routeEnds(session, quote)} progress={frac} note={note} />
    </aside>
    <section className="pane main">
      <div className="status">
        <h1 className="title">{signing ? "Approve in your wallet" : review ? "Your payment is being checked" : `Confirming on ${quote.option.chainName}`}</h1>
        <p className="muted">
          {review
            ? `Your payment arrived and is getting a routine check. ${session.merchantName} will be in touch; there's nothing you need to do.`
            : signing
            ? "Your wallet shows the exact amount. Nothing moves until you approve."
            : confirming
              ? `${capitalize(humanEta(progress.etaSeconds))} left. Each confirmation makes the payment harder to reverse.`
              : "We see your payment. Confirmations start now."}
        </p>
      </div>
      {!signing && <p className="aside">You can close this page. Your payment finishes on its own and {session.merchantName} is told automatically.</p>}
    </section>
    </>
  );
}

export function Problem({ session, progress }: { session: SessionView; progress: Extract<Progress, { step: "expired" | "underpaid" }> }) {
  if (progress.step === "expired") {
    return (
      <section className="pane main">
        <div className="status">
          <h1 className="title">This checkout has expired</h1>
          <p className="muted">No payment arrived in time and nothing was charged. If you already sent it, it will still be matched to your order.</p>
        </div>
        <PayButton href={session.returnUrl}>Back to {session.merchantName}</PayButton>
      </section>
    );
  }
  const { receivedCents, missingCents, topUp } = progress;
  return (
    <section className="pane main">
      <div className="status">
        <h1 className="title">This payment is short</h1>
        <p className="muted">
          We received {formatUsd(receivedCents)} of {formatUsd(session.amountCents)}. {formatUsd(missingCents)} is still missing.
        </p>
      </div>
      {topUp ? (
        <div className="topup">
          <p>
            To finish, send <b>{formatUsd(missingCents)}</b> in {topUp.symbol} on {topUp.chainName} to the same address. This page updates on its own when it arrives.
          </p>
          <CopyField label="Same address" kind="address" badge={`${topUp.chainName} network`} value={topUp.address} display={<AddressBlock address={topUp.address} />} />
          <p className="aside">If you'd rather not, {session.merchantName} has been told and will contact you about the rest or a refund.</p>
        </div>
      ) : (
        <p className="aside">{session.merchantName} has been told and will contact you about the rest or a refund. If you send the rest to the same address, it is still added to your order.</p>
      )}
      <PayButton href={session.returnUrl}>Back to {session.merchantName}</PayButton>
    </section>
  );
}

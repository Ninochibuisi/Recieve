import { formatUsd } from "@recieve/core/amounts";
import type { QuoteView, SessionView } from "../api";
import { CheckIcon, CopyChip, PayButton, TokenGlyph, useCopy } from "../ui/primitives";
import { displayPay, rateLine } from "./Review";

const short = (h: string) => `${h.slice(0, 8)}...${h.slice(-6)}`;
const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const time = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** A ticket the customer can keep. */
export function Receipt({ session, quote, txHash, paidAt, embedded, onDone }: { session: SessionView; quote: QuoteView; txHash: string; paidAt: number; embedded: boolean; onDone: () => void }) {
  const { copied, copy } = useCopy();
  const receiptId = session.id.replace(/^sess_/, "").toUpperCase();
  return (
    <section className="flow">
      <article className="ticket" aria-label="Receipt">
        <div className="ticket-top">
          <span className="state-badge ok-badge" aria-hidden="true">
            <CheckIcon size={30} />
          </span>
          <h1 className="title">Thank you!</h1>
          <p className="hero-sub wide">{session.merchantName} has your payment.</p>
        </div>

        <div className="ticket-cut" aria-hidden="true" />

        <div className="ticket-body">
          <div className="ticket-grid">
            <div>
              <span className="t-label">Receipt</span>
              <span className="t-value mono">{receiptId}</span>
            </div>
            <div className="right">
              <span className="t-label">Amount</span>
              <span className="t-value num">{formatUsd(session.amountCents)}</span>
            </div>
            <div>
              <span className="t-label">Date and time</span>
              <span className="t-value num">
                {day(paidAt)} · {time(paidAt)}
              </span>
            </div>
            <div className="right">
              <span className="t-label">Order</span>
              <span className="t-value">{session.reference}</span>
            </div>
          </div>

          <div className="paid-with">
            <TokenGlyph symbol={quote.option.symbol} chain={quote.option.chain} size={36} />
            <span className="grow">
              <span className="pw-amount num">
                {displayPay(quote)} {quote.option.symbol}
              </span>
              <span className="pw-sub">
                on {quote.option.chainName}
                {!quote.direct && <> · {rateLine(quote)}</>}
              </span>
            </span>
          </div>
        </div>

        <div className="ticket-stub">
          <span className="t-label">Transaction</span>
          <span className="stub-row">
            <span className="mono">{short(txHash)}</span>
            <CopyChip copied={copied === "Transaction"} onClick={() => copy("Transaction", txHash)} label="Transaction" />
          </span>
        </div>
      </article>

      <div className="actions">
        {embedded ? <PayButton onClick={onDone}>Done</PayButton> : <PayButton href={session.returnUrl}>Back to {session.merchantName}</PayButton>}
        <PayButton variant="soft" onClick={() => window.print()}>
          Save receipt
        </PayButton>
      </div>

      {session.receiptInvite && session.poweredBy && /^https:\/\//.test(session.poweredBy) && (
        <p className="invite">
          Paid with Recieve.{" "}
          <a href={session.poweredBy} target="_blank" rel="noopener noreferrer">
            Take crypto payments on your own site
          </a>
          .
        </p>
      )}
    </section>
  );
}

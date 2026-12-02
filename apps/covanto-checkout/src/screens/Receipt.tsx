import type { QuoteView, SessionView } from "../api";
import { CopyChip, PayButton, useCopy } from "../ui/primitives";
import { Route } from "../ui/route";
import { rateLine, routeEnds } from "./Review";

const short = (h: string) => `${h.slice(0, 10)}...${h.slice(-8)}`;
const when = (ms: number) => {
  const d = new Date(ms);
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}, ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`;
};

/** The finished route, then the record: a statement the customer can keep. */
export function Receipt({ session, quote, txHash, paidAt, embedded, onDone }: { session: SessionView; quote: QuoteView; txHash: string; paidAt: number; embedded: boolean; onDone: () => void }) {
  const { copied, copy } = useCopy();
  const receiptId = session.id.replace(/^sess_/, "").toUpperCase();
  const ends = routeEnds(session, quote);
  return (
    <>
    <aside className="pane summary">
      <div className="status settled-head">
        <h1 className="title">Paid</h1>
        <p className="muted">{session.merchantName} has your payment. Keep this for your records.</p>
      </div>

      <Route phase="settled" from={{ ...ends.from, label: "You sent" }} to={{ ...ends.to, label: `${session.merchantName} received` }} note={<span>Settled</span>} />
    </aside>

    <section className="pane main">
      <h2 className="pane-title">Receipt</h2>

      <dl className="statement">
        <div>
          <dt>Receipt</dt>
          <dd className="mono">{receiptId}</dd>
        </div>
        <div>
          <dt>Order</dt>
          <dd>{session.reference}</dd>
        </div>
        <div>
          <dt>Paid on</dt>
          <dd className="num">{when(paidAt)}</dd>
        </div>
        {!quote.direct && (
          <div>
            <dt>Rate</dt>
            <dd className="num">{rateLine(quote)}</dd>
          </div>
        )}
        <div className="tx">
          <dt>Transaction</dt>
          <dd>
            <span className="mono">{short(txHash)}</span>
            <CopyChip copied={copied === "Transaction"} onClick={() => copy("Transaction", txHash)} label="Transaction" />
          </dd>
        </div>
      </dl>

      <div className="actions dock">
        {embedded ? <PayButton onClick={onDone}>Done</PayButton> : <PayButton href={session.returnUrl}>Back to {session.merchantName}</PayButton>}
        <PayButton variant="soft" onClick={() => window.print()}>
          Save receipt
        </PayButton>
      </div>
    </section>
    </>
  );
}

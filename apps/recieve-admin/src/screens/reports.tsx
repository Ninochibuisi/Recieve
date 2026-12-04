import { Fragment, useState } from "react";
import { api, ApiError, type CustomerReport } from "../api";
import { Address, ago, Button, Dialog, Empty, Field, money, useLoad, useToast } from "../ui";

const CATEGORY: Record<CustomerReport["category"], string> = {
  not_showing: "Sent it, but it isn't showing",
  wrong_amount: "Sent the wrong amount",
  wrong_coin: "Sent a different coin or network",
  other: "Something else",
};
const FOUND: Record<string, string> = {
  needs_person: "The automatic check couldn't settle it",
  wrong_coin: "It reached the checkout's address in a coin it didn't ask for",
  wrong_network: "It reached the checkout's address on another network",
  found: "The check found the payment; it's going through the normal checks",
  already_seen: "We already had this payment",
  not_yet_visible: "The network didn't show that transaction",
  not_to_this_order: "That transaction paid nothing to this checkout",
  status: "No transaction ID given",
  complete: "The checkout was already paid",
};

/** Reports the automatic check couldn't settle. Customer words are shown as plain text, never as markup. */
export function Reports() {
  const { data, error, reload } = useLoad(() => api.reports());
  const [closing, setClosing] = useState<CustomerReport | null>(null);
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <p className="eyebrow">Customers</p>
          <h1 className="h1">Customer reports</h1>
          <p className="muted">When a customer says something went wrong, the network is checked first. These are the ones that need a person.</p>
        </div>
      </header>

      {!data.length ? <Empty title="Nothing to look at">Reports the automatic check can't settle land here, and on the overview.</Empty> : null}

      {data.map((r) => (
        <section className="panel" key={r.id}>
          <div className="panel-head">
            <h2 className="h2">{CATEGORY[r.category]}</h2>
            <span className="muted small">{ago(r.at)}</span>
          </div>
          <p className="strong">{FOUND[r.outcome] ?? r.outcome}</p>
          <dl className="facts gap-top">
            <dt>Project</dt>
            <dd>
              <a href={`#/projects/${r.project}/payments`}>{r.projectName}</a>
            </dd>
            <dt>Order</dt>
            <dd>
              {r.reference} · {money(r.amountCents)} · {r.state.replace(/_/g, " ")}
            </dd>
            {r.paidWith ? (
              <>
                <dt>Asked for</dt>
                <dd>
                  {r.paidWith.symbol} on {r.paidWith.chainName}
                </dd>
              </>
            ) : null}
            {r.depositAddress ? (
              <>
                <dt>Checkout address</dt>
                <dd>
                  <Address value={r.depositAddress} />
                </dd>
              </>
            ) : null}
            {r.txHash ? (
              <>
                <dt>Their transaction</dt>
                <dd className="mono small break">
                  {r.txHash}
                  {r.chainName ? <span className="muted"> on {r.chainName}</span> : null}
                </dd>
              </>
            ) : null}
            {r.deposits.length ? (
              <>
                <dt>Seen at the address</dt>
                <dd>
                  {r.deposits.map((d) => (
                    <span key={d.txHash} className="block mono small break">
                      {d.txHash.slice(0, 14)}… · {d.depth} confirmations{d.succeeded ? "" : " · failed"}
                    </span>
                  ))}
                </dd>
              </>
            ) : null}
            {r.message ? (
              <>
                <dt>In their words</dt>
                <dd className="quote">{r.message}</dd>
              </>
            ) : null}
            {r.contact ? (
              <>
                <dt>Reply to</dt>
                <dd>{r.contact}</dd>
              </>
            ) : null}
            {r.earlier.length ? (
              <>
                <dt>Earlier</dt>
                <dd>
                  {r.earlier.map((e, i) => (
                    <Fragment key={i}>
                      <span className="block small muted">
                        {ago(e.at)}: {FOUND[e.outcome] ?? e.outcome}
                        {e.resolved ? `. Closed: ${e.resolved}` : ""}
                      </span>
                    </Fragment>
                  ))}
                </dd>
              </>
            ) : null}
          </dl>
          <div className="row end gap-top">
            <Button kind="black" onClick={() => setClosing(r)}>
              Close with a note
            </Button>
          </div>
        </section>
      ))}

      {closing ? (
        <CloseReport
          report={closing}
          onClose={() => setClosing(null)}
          onDone={async () => {
            setClosing(null);
            await reload();
          }}
        />
      ) : null}
    </div>
  );
}

function CloseReport({ report, onClose, onDone }: { report: CustomerReport; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title="Close this report" onClose={busy ? undefined : onClose}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.resolveReport(report.session, report.id, note.trim());
            toast("Report closed.");
            onDone();
          } catch (err) {
            setError(err instanceof ApiError ? err.message : "Couldn't close it.");
            setBusy(false);
          }
        }}
      >
        <Field label="What happened" hint="For the record: what you found and what you did. Kept with the payment." error={error}>
          {(id, d) => <textarea id={id} aria-describedby={d} className="input" rows={3} maxLength={600} value={note} onChange={(e) => setNote(e.target.value)} required autoFocus />}
        </Field>
        <div className="row end">
          <Button type="button" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button kind="black" busy={busy} disabled={note.trim().length < 3}>
            Close report
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

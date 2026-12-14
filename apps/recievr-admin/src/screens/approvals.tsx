import { Fragment, useState } from "react";
import { api, ApiError, type HeldPayout } from "../api";
import { Address, ago, Button, Empty, useLoad, useStepUp, useToast, when } from "../ui";

const LABELS: Record<string, string> = { amount: "Amount", coin: "Coin", chain: "Network", network: "Network", to: "To", wallet: "From wallet", from: "From wallet", fee: "Fee" };

/** Payouts the signer is holding until an owner approves them with a passkey. */
export function Approvals() {
  const { data, error, reload } = useLoad(() => api.approvals());
  const stepUp = useStepUp();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;

  const approve = async (a: HeldPayout) => {
    setBusy(a.id);
    setProblem(null);
    try {
      await api.approveHeld(a, data.credentials, data.rpId ?? location.hostname);
      toast("Approved. The payout goes out on the next run.");
      await reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : "That approval didn't go through.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <p className="eyebrow">Payouts</p>
          <h1 className="h1">Approvals</h1>
          <p className="muted">Payouts to a new address, above your limit or past a daily total wait here. Nothing leaves until you approve it with your passkey.</p>
        </div>
      </header>

      {!data.available ? (
        <div className="notice tone-idle">This server isn't connected to a payout signer, so nothing can be held here.</div>
      ) : !data.credentials.length ? (
        <div className="notice tone-warn">
          None of your passkeys can approve payouts yet. Copy an approver entry from <a href="#/security">Security</a> into the signer's settings.
        </div>
      ) : null}
      {problem ? (
        <div className="notice tone-bad" role="alert">
          {problem}
        </div>
      ) : null}

      {data.available && !data.approvals.length ? (
        <Empty title="Nothing waiting">Held payouts show up here, and you get an alert when one arrives.</Empty>
      ) : null}

      {data.approvals.map((a) => (
        <section className="panel" key={a.id}>
          <div className="panel-head">
            <h2 className="h2">{a.summary.amount ? `${a.summary.amount} ${a.summary.coin ?? ""}`.trim() : "Payout"}</h2>
            <span className="muted small">
              Held {ago(a.createdAt)} · expires {when(a.expiresAt)}
            </span>
          </div>
          <p className="strong">Why it's held: {a.reason}</p>
          <dl className="facts gap-top">
            {Object.entries(a.summary)
              .filter(([k]) => k !== "amount")
              .map(([k, v]) => (
                <Fragment key={k}>
                  <dt>{LABELS[k] ?? k}</dt>
                  <dd>{/^0x[0-9a-fA-F]{40}$/.test(v) ? <Address value={v} /> : v}</dd>
                </Fragment>
              ))}
          </dl>
          <p className="field-hint gap-top">Check the address against what the merchant gave you, character by character, before approving.</p>
          <div className="row end gap-top">
            <Button
              kind="ghost"
              disabled={!!busy}
              onClick={() =>
                stepUp({
                  title: "Decline this payout?",
                  detail: "The signer won't send it. The money stays in the company wallet.",
                  confirm: "Decline",
                  danger: true,
                  run: async (proof) => {
                    await api.declineHeld(a.id, proof);
                    toast("Declined.");
                    await reload();
                  },
                })
              }
            >
              Decline
            </Button>
            <Button kind="black" busy={busy === a.id} disabled={!data.credentials.length || (!!busy && busy !== a.id)} onClick={() => void approve(a)}>
              Approve with passkey
            </Button>
          </div>
        </section>
      ))}
    </div>
  );
}

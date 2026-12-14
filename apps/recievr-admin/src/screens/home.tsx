import { useState } from "react";
import { api, type Outflows } from "../api";
import { Button, Dialog, Empty, Field, ago, money, useLoad, useStepUp, useToast, when } from "../ui";

export function Overview() {
  const { data, error } = useLoad(() => api.overview());
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
  const max = Math.max(1, ...data.daily.map((d) => d.cents));
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1 className="h1">Overview</h1>
          <p className="muted">All your projects, live. Refreshes on its own.</p>
        </div>
      </header>

      <StopSwitch />

      <section className="stats" aria-label="Totals">
        <div className="stat">
          <span className="label">Received, last 7 days</span>
          <span className="stat-value num">{money(data.settled7dCents)}</span>
        </div>
        <div className="stat">
          <span className="label">Checkouts, last 24 hours</span>
          <span className="stat-value num">{data.payments24h}</span>
        </div>
        <div className="stat">
          <span className="label">In progress now</span>
          <span className="stat-value num">{data.open}</span>
        </div>
        <div className="stat">
          <span className="label">Customers happy, 30 days</span>
          <span className="stat-value num" title={data.satisfaction ? `Average ${data.satisfaction.average} of 5` : undefined}>
            {data.satisfaction ? `${data.satisfaction.score}%` : "No ratings yet"}
            {data.satisfaction ? <span className="stat-sub"> · {data.satisfaction.answers} {data.satisfaction.answers === 1 ? "rating" : "ratings"}</span> : null}
          </span>
        </div>
        <div className="stat">
          <span className="label">Projects</span>
          <span className="stat-value num">
            {data.projects}
            {data.paused ? <span className="stat-sub"> · {data.paused} paused</span> : null}
          </span>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="h2">Received per day</h2>
          <span className="muted small">last 14 days</span>
        </div>
        {data.daily.every((d) => d.cents === 0) ? (
          <Empty title="No payments in the last 14 days." />
        ) : (
        <div className="bars" role="img" aria-label={`Received per day, highest ${money(max)}`}>
          {data.daily.map((d) => (
            <div key={d.day} className="bar-col" title={`${d.day}: ${money(d.cents)}`}>
              <div className="bar" style={{ height: `${Math.max(2, (d.cents / max) * 100)}%` }} />
              <span className="bar-label">{new Date(`${d.day}T12:00:00Z`).toLocaleDateString("en-US", { day: "numeric" })}</span>
            </div>
          ))}
        </div>
        )}
      </section>

      <Fees />

      <section className="panel">
        <div className="panel-head">
          <h2 className="h2">Needs your attention</h2>
        </div>
        {data.attention.length === 0 ? (
          <Empty title="Nothing needs you right now." />
        ) : (
          <ul className="list">
            {data.attention.map((a) => (
              <li key={`${a.kind}-${a.id}`}>
                <a className="list-row" href={a.kind === "report" ? "#/reports" : `#/projects/${a.project}/${a.kind === "payout" ? "payouts" : a.kind === "webhook" ? "webhooks" : "payments"}`}>
                  <span className={`dot tone-${a.kind === "payout" ? "warn" : "bad"}`} aria-hidden />
                  <span className="grow">
                    <span className="strong">{a.note}</span>
                    <span className="muted small"> · {a.projectName}</span>
                  </span>
                  <span className="muted small">{ago(a.at)}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export function Activity() {
  const { data, error } = useLoad(() => api.activity());
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1 className="h1">Activity</h1>
          <p className="muted">Every sign-in and change, newest first. Stored encrypted.</p>
        </div>
      </header>
      <section className="panel flush">
        {data.length === 0 ? (
          <Empty title="Nothing yet." />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>What</th>
                <th className="hide-sm">Details</th>
                <th className="hide-sm">From</th>
              </tr>
            </thead>
            <tbody>
              {data.map((e, i) => (
                <tr key={i}>
                  <td className="nowrap muted">{when(e.at)}</td>
                  <td>
                    <span className={/refused/.test(e.action) ? "text-bad" : "strong"}>{cap(e.action)}</span>
                    {e.by ? <span className="muted small block">{e.by}</span> : null}
                    {e.project ? (
                      <a className="muted small block" href={`#/projects/${e.project}`}>
                        {e.project}
                      </a>
                    ) : null}
                  </td>
                  <td className="hide-sm muted small break">{e.detail ?? ""}</td>
                  <td className="hide-sm mono small muted">{e.ip}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The stop switch. Any one owner can stop every payout, refund and forward at once with a passkey
 * touch; money coming in is still recorded. Lifting it takes both owners.
 */
function StopSwitch() {
  const { data, reload } = useLoad(() => api.outflows().catch(() => null));
  const stepUp = useStepUp();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  if (!data) return null;
  const s: Outflows = data;
  if (!s.paused) {
    return (
      <section className="panel">
        <div className="panel-head">
          <h2 className="h2">Money going out</h2>
          <Button kind="danger" className="btn-sm" onClick={() => setAsking(true)}>
            Stop all money going out
          </Button>
        </div>
        <p className="muted small">Flowing normally. If a key may have leaked or something looks wrong, stop it first and look second. Payments coming in keep being recorded.</p>
        {asking ? <PauseDialog onClose={() => setAsking(false)} onDone={() => (setAsking(false), void reload())} /> : null}
      </section>
    );
  }
  return (
    <section className="panel" aria-live="polite">
      <div className="notice tone-bad">
        <strong>All money going out is stopped.</strong> {s.reason}
        <span className="block small">
          {[s.since ? `Since ${when(s.since)}` : "", s.by ? `by ${s.by}` : ""].filter(Boolean).join(" ")}
          {s.since || s.by ? ". " : ""}Payouts wait in line; payments coming in are still recorded.
        </span>
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <span className="muted small grow">
          {s.waitingOn.length ? `${s.waitingOn.join(", ")} asked to start it again. A second owner needs to confirm within the hour.` : "Starting it again needs both owners, each with their own passkey, within an hour."}
        </span>
        <Button
          kind="black"
          className="btn-sm"
          onClick={() =>
            stepUp({
              title: "Start money going out again?",
              detail: "Only once you know what happened and it is fixed. Waiting payouts go out on the next run.",
              confirm: "Confirm",
              run: async (proof) => {
                const r = await api.resumeOutflows(proof);
                toast(r.paused ? "Noted. The other owner needs to confirm too." : "Money going out has started again.");
                await reload();
              },
            })
          }
        >
          Start it again
        </Button>
      </div>
    </section>
  );
}

function PauseDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const stepUp = useStepUp();
  const toast = useToast();
  const [reason, setReason] = useState("");
  return (
    <Dialog title="Stop all money going out" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          stepUp({
            title: "Stop all money going out?",
            detail: "Every payout, refund and forward stops at once, on every server. Starting again needs both owners.",
            confirm: "Stop it",
            danger: true,
            run: async (proof) => {
              await api.pauseOutflows(reason.trim(), proof);
              toast("All money going out is stopped.");
              onDone();
            },
          });
        }}
      >
        <Field label="Why" hint="A few words for the other owner and the activity log.">
          {(id, d) => <input id={id} aria-describedby={d} className="input" value={reason} minLength={3} maxLength={300} onChange={(e) => setReason(e.target.value)} required autoFocus />}
        </Field>
        <div className="row end">
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="danger" disabled={reason.trim().length < 3}>
            Continue
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Recievr's own fees for the last 30 days: what reached the treasury, what waits in Recievr's wallets, what is on its way. */
function Fees() {
  const { data } = useLoad(() => api.revenue().catch(() => null));
  if (!data) return null;
  return (
    <section className="panel flush">
      <div className="panel-head pad">
        <h2 className="h2">Fees earned</h2>
        <span className="muted small">last 30 days · {data.payments} {data.payments === 1 ? "payment" : "payments"}</span>
      </div>
      {data.totals.length === 0 ? (
        <Empty title="No fees yet." />
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Coin</th>
              <th className="num-col">In the treasury</th>
              <th className="num-col">Waiting to move</th>
              <th className="num-col hide-sm">On the way</th>
            </tr>
          </thead>
          <tbody>
            {data.totals.map((t) => (
              <tr key={`${t.chain}${t.symbol}`}>
                <td>
                  <span className="strong">{t.symbol}</span>
                  <span className="muted small block">{t.chain}</span>
                </td>
                <td className="num-col num strong">{t.inTreasury}</td>
                <td className="num-col num">{t.waiting}</td>
                <td className="num-col num hide-sm">{t.moving}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

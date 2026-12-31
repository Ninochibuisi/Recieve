import { useState } from "react";
import { api, type Checks, type Outflows, type PeopleStats } from "../api";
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

      <CheckList checks={data.checks} reviews={data.people?.reviewsWaiting ?? 0} />

      {data.people ? <People p={data.people} /> : null}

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
                <a className="list-row" href={a.kind === "dispute" ? "#/disputes" : a.kind === "report" ? "#/reports" : a.kind === "review" ? "#/businesses" : `#/projects/${a.project}/${a.kind === "payout" ? "payouts" : a.kind === "webhook" ? "webhooks" : "payments"}`}>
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

/** The general checks, each a count that links to where it's handled. Zero shows as all clear. */
function CheckList({ checks, reviews }: { checks: Checks; reviews: number }) {
  const rows: { label: string; n: number; href: string; tone: "bad" | "warn" }[] = [
    { label: "Payments held for review", n: checks.held, href: "#/projects", tone: "bad" },
    { label: "Payments that couldn't finish", n: checks.failed, href: "#/projects", tone: "bad" },
    { label: "Payments seen but not confirmed after a day", n: checks.unconfirmed, href: "#/projects", tone: "warn" },
    { label: "Payouts waiting for approval", n: checks.payoutsWaiting, href: "#/approvals", tone: "warn" },
    { label: "Projects with failing webhooks", n: checks.webhooksFailing, href: "#/projects", tone: "warn" },
    { label: "Customer reports open", n: checks.reports, href: "#/reports", tone: "warn" },
    ...(checks.disputes === undefined ? [] : [{ label: "Local payments in dispute", n: checks.disputes, href: "#/disputes", tone: "bad" as const }]),
    { label: "Business reviews waiting", n: reviews, href: "#/businesses", tone: "warn" },
    { label: "Projects paused", n: checks.pausedProjects, href: "#/projects", tone: "warn" },
  ];
  return (
    <section className="panel" aria-labelledby="checks-h">
      <div className="panel-head">
        <h2 className="h2" id="checks-h">
          Checks
        </h2>
        <span className="muted small">{rows.every((r) => r.n === 0) ? "All clear" : `${rows.filter((r) => r.n > 0).length} to look at`}</span>
      </div>
      <ul className="list">
        {rows.map((r) => (
          <li key={r.label}>
            <a className="list-row" href={r.href}>
              <span className={`dot tone-${r.n ? r.tone : "ok"}`} aria-hidden />
              <span className="grow">{r.label}</span>
              <span className={`num strong ${r.n ? "" : "muted"}`}>{r.n}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Businesses and people: totals, the last week, and sign-ups per day. */
function People({ p }: { p: PeopleStats }) {
  const max = Math.max(1, ...p.daily.map((d) => d.people));
  return (
    <section className="panel" aria-labelledby="people-h">
      <div className="panel-head">
        <h2 className="h2" id="people-h">
          Businesses and people
        </h2>
        <a className="muted small" href="#/businesses">
          See all
        </a>
      </div>
      <div className="stats" aria-label="Businesses and people">
        <div className="stat">
          <span className="label">Businesses</span>
          <span className="stat-value num">
            {p.businesses}
            <span className="stat-sub"> · {p.liveBusinesses} live</span>
          </span>
        </div>
        <div className="stat">
          <span className="label">With a project</span>
          <span className="stat-value num">{p.withProjects}</span>
        </div>
        <div className="stat">
          <span className="label">People</span>
          <span className="stat-value num">
            {p.people}
            {p.suspended ? <span className="stat-sub"> · {p.suspended} paused</span> : null}
          </span>
        </div>
        <div className="stat">
          <span className="label">Signed in with a passkey</span>
          <span className="stat-value num">{p.people ? `${Math.round((p.withPasskey / p.people) * 100)}%` : "None yet"}</span>
        </div>
        <div className="stat">
          <span className="label">Joined, last 7 days</span>
          <span className="stat-value num">
            {p.newPeople7d}
            <span className="stat-sub">
              {" "}
              · {p.newBusinesses7d} {p.newBusinesses7d === 1 ? "business" : "businesses"}
            </span>
          </span>
        </div>
      </div>
      <h3 className="h3 gap-top">Sign-ups per day</h3>
      {p.daily.every((d) => d.people === 0) ? (
        <Empty title="No sign-ups in the last 14 days." />
      ) : (
        <div className="bars" role="img" aria-label={`Sign-ups per day, highest ${max}`}>
          {p.daily.map((d) => (
            <div key={d.day} className="bar-col" title={`${d.day}: ${d.people} ${d.people === 1 ? "person" : "people"}, ${d.businesses} ${d.businesses === 1 ? "business" : "businesses"}`}>
              <div className="bar" style={{ height: `${Math.max(2, (d.people / max) * 100)}%` }} />
              <span className="bar-label">{new Date(`${d.day}T12:00:00Z`).toLocaleDateString("en-US", { day: "numeric" })}</span>
            </div>
          ))}
        </div>
      )}
    </section>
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

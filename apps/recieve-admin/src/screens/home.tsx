import { api } from "../api";
import { Empty, ago, money, useLoad, when } from "../ui";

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

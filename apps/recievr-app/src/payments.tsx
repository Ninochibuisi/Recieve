/**
 * Payments across every project, and one payment's full record: what was asked, what arrived on the
 * network and when, what was sent on to the business, and every update sent to its server.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, cancelled, type OrgRef, type PaymentRecord, type PaymentRow, type Project, type Tx } from "./api";
import { PAYMENT_STATE, StateTag, tokens, usd } from "./dashboard";
import { CopyButton, Problem, when } from "./ui";

const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);
const DAY = 86_400_000;

const FILTERS = {
  all: { label: "All", states: null },
  paid: { label: "Paid", states: ["paid", "converting", "forwarding", "settled"] },
  waiting: { label: "Waiting", states: ["open", "awaiting_payment", "confirming"] },
  attention: { label: "Needs a look", states: ["underpaid", "held", "failed"] },
  closed: { label: "Expired or refunded", states: ["expired", "refunded"] },
} as const;
type Filter = keyof typeof FILTERS;
const RANGES = { 7: "Last 7 days", 30: "Last 30 days", 90: "Last 90 days", 0: "All time" } as const;

type Row = PaymentRow & { project: Project };

export function Payments({ org }: { org: OrgRef }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [range, setRange] = useState<keyof typeof RANGES>(30);
  const [only, setOnly] = useState("");
  const load = useCallback(async () => {
    try {
      const list = await api.projects(org.id);
      setProjects(list);
      const all = await Promise.all(list.map((p) => api.payments(org.id, p.id).then((r) => r.payments.map((x) => ({ ...x, project: p })), () => [] as Row[])));
      setRows(all.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      setError(null);
    } catch (e) {
      setError(errText(e, "Couldn't load payments."));
    }
  }, [org.id]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);

  const shown = useMemo(() => {
    const since = range ? Date.now() - range * DAY : 0;
    const states = FILTERS[filter].states as readonly string[] | null;
    const needle = q.trim().toLowerCase();
    return (rows ?? []).filter(
      (r) =>
        (!states || states.includes(r.state)) &&
        (!only || r.project.id === only) &&
        Date.parse(r.createdAt) >= since &&
        (!needle || r.reference.toLowerCase().includes(needle) || r.id.toLowerCase().includes(needle)),
    );
  }, [rows, q, filter, range, only]);

  const exportCsv = () => {
    const cell = (v: string | number | null) => {
      const s = v === null ? "" : String(v);
      // Neutralise spreadsheet formulas, then quote.
      return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
    };
    const head = ["Payment ID", "Order", "Project", "Price (USD)", "Charged (USD)", "Status", "Coin", "Network", "Created"];
    const lines = shown.map((r) => [r.id, r.reference, r.project.name, (r.priceCents / 100).toFixed(2), (r.amountCents / 100).toFixed(2), PAYMENT_STATE[r.state]?.label ?? r.state, r.coin?.symbol ?? "", r.coin?.chainName ?? "", r.createdAt].map(cell).join(","));
    const blob = new Blob([[head.map(cell).join(","), ...lines].join("\r\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `payments-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const paidTotal = shown.filter((r) => (FILTERS.paid.states as readonly string[]).includes(r.state)).reduce((t, r) => t + r.amountCents, 0);

  return (
    <section className="stack">
      <div className="page-head">
        <div>
          <h1 className="h1">Payments</h1>
          <p className="muted">
            {rows ? `${shown.length} shown · ${usd(paidTotal)} paid` : "Every checkout, from every project."}
          </p>
        </div>
        <button type="button" className="btn btn-soft" onClick={exportCsv} disabled={!shown.length}>
          Export CSV
        </button>
      </div>
      <div className="filters">
        <input className="input search" type="search" placeholder="Search by order or payment ID" aria-label="Search payments" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" aria-label="Period" value={range} onChange={(e) => setRange(Number(e.target.value) as keyof typeof RANGES)}>
          {Object.entries(RANGES).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        {projects.length > 1 ? (
          <select className="input" aria-label="Project" value={only} onChange={(e) => setOnly(e.target.value)}>
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      <div className="chips" role="group" aria-label="Status">
        {(Object.keys(FILTERS) as Filter[]).map((f) => (
          <button key={f} type="button" className={`chip ${filter === f ? "on" : ""}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {FILTERS[f].label}
          </button>
        ))}
      </div>
      <Problem error={error} />
      {rows === null && !error ? <div className="panel skeleton" aria-busy="true" /> : null}
      {rows ? (
        <div className="panel">
          {shown.length === 0 ? (
            <p className="empty-line">{rows.length ? "No payments match." : "No payments yet."}</p>
          ) : (
            <PaymentTable rows={shown} showProject={projects.length > 1} />
          )}
        </div>
      ) : null}
    </section>
  );
}

export function PaymentTable({ rows, showProject }: { rows: (PaymentRow & { project: Project })[]; showProject: boolean }) {
  return (
    <table className="table rows-link">
      <thead>
        <tr>
          <th scope="col">Order</th>
          <th scope="col" className="num">
            Amount
          </th>
          <th scope="col">Status</th>
          <th scope="col">{showProject ? "Project" : "Paid with"}</th>
          <th scope="col">When</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const href = `#/payments/${r.project.id}/${r.id}`;
          return (
            <tr key={r.id} onClick={() => (location.hash = href.slice(1))}>
              <td className="mono ref">
                <a href={href}>{r.reference}</a>
              </td>
              <td className="num">{usd(r.amountCents)}</td>
              <td>
                <StateTag map={PAYMENT_STATE} state={r.state} />
              </td>
              <td className="muted">{showProject ? r.project.name : r.coin ? `${r.coin.symbol} on ${r.coin.chainName}` : "Not chosen yet"}</td>
              <td className="muted">{when(r.createdAt)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/* ---------- one payment ---------- */

const EVENT_WORDS: Record<string, string> = {
  created: "Checkout opened",
  quote_issued: "Customer chose a coin",
  payment_seen: "Payment seen on the network",
  payment_confirmed: "Payment confirmed",
  payment_reorged: "The network dropped the block it was in; waiting for it again",
  conversion_started: "Converting to your payout coin",
  conversion_done: "Converted",
  forward_confirmed: "Sent to your wallet",
  window_closed_short: "Closed with less than the price paid",
  window_closed_empty: "Closed with nothing paid",
  funds_flagged: "Held for review",
  review_released: "Review finished",
  refund_confirmed: "Refunded",
  pipeline_failed: "Stopped; a person is looking at it",
  settled_direct: "Paid straight to your wallet",
};
const UPDATE_WORDS: Record<string, string> = { pending: "Sending", delivered: "Delivered", dead: "Failed", skipped: "Not sent, turned off" };

const short = (v: string) => (v.length > 20 ? `${v.slice(0, 10)}…${v.slice(-8)}` : v);

function TxLink({ tx }: { tx: Tx }) {
  return tx.url ? (
    <a className="mono link" href={tx.url} target="_blank" rel="noreferrer noopener">
      {short(tx.hash)}
    </a>
  ) : (
    <span className="mono">{short(tx.hash)}</span>
  );
}

export function PaymentPage({ org, project, id }: { org: OrgRef; project: string; id: string }) {
  const [p, setP] = useState<PaymentRecord | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    api.payment(org.id, project, id).then((r) => (setP(r.payment), setError(null)), (e) => setError(errText(e, "Couldn't load this payment.")));
  }, [org.id, project, id]);
  useEffect(() => {
    load();
    api.projects(org.id).then((l) => setName(l.find((x) => x.id === project)?.name ?? ""), () => {});
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load, org.id, project]);
  const d = p?.coin?.decimals ?? null;
  const sym = p?.coin ? ` ${p.coin.symbol}` : "";
  return (
    <section className="stack">
      <div>
        <a className="link back" href="#/payments">
          ‹ Payments
        </a>
        <div className="title-row">
          <h1 className="h1">{p ? usd(p.amountCents) : " "}</h1>
          {p ? <StateTag map={PAYMENT_STATE} state={p.state} /> : null}
        </div>
        {p ? (
          <p className="muted">
            Order <span className="mono">{p.reference}</span>
            {name ? ` · ${name}` : ""}
          </p>
        ) : null}
      </div>
      <Problem error={error} />
      {!p && !error ? <div className="panel skeleton" aria-busy="true" /> : null}
      {p ? (
        <>
          <div className="panel">
            <h2 className="h2">Details</h2>
            <dl className="details">
              <div>
                <dt>Payment ID</dt>
                <dd className="row">
                  <span className="mono">{p.id}</span>
                  <CopyButton value={p.id} kind="ghost" />
                </dd>
              </div>
              <div>
                <dt>Price</dt>
                <dd>{usd(p.priceCents)}</dd>
              </div>
              {p.customerFeeCents > 0 ? (
                <div>
                  <dt>Service fee, paid by the customer</dt>
                  <dd>{usd(p.customerFeeCents)}</dd>
                </div>
              ) : null}
              <div>
                <dt>Charged</dt>
                <dd>{usd(p.amountCents)}</dd>
              </div>
              {p.receivedCents !== null ? (
                <div>
                  <dt>Received</dt>
                  <dd>{usd(p.receivedCents)}</dd>
                </div>
              ) : null}
              <div>
                <dt>Paid with</dt>
                <dd>{p.coin ? `${p.coin.symbol} on ${p.coin.chainName}` : "Not chosen yet"}</dd>
              </div>
              {p.quotedAmount ? (
                <div>
                  <dt>Amount asked</dt>
                  <dd className="num">
                    {tokens(p.quotedAmount, d)}
                    {sym}
                  </dd>
                </div>
              ) : null}
              {p.how ? (
                <div>
                  <dt>How</dt>
                  <dd>{p.how === "address" ? "Sent to a payment address" : "Paid from a connected wallet"}</dd>
                </div>
              ) : null}
              {p.depositAddress ? (
                <div>
                  <dt>Payment address</dt>
                  <dd className="mono break">{p.depositAddress}</dd>
                </div>
              ) : null}
              {p.payTo ? (
                <div>
                  <dt>Pays out to</dt>
                  <dd>
                    <span className="mono break">{p.payTo}</span>
                    {p.settlesIn ? <span className="muted"> ({p.settlesIn.symbol} on {p.settlesIn.chainName})</span> : null}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>Opened</dt>
                <dd>{when(p.createdAt)}</dd>
              </div>
              <div>
                <dt>{Date.parse(p.expiresAt) < Date.now() ? "Closed for payment" : "Open for payment until"}</dt>
                <dd>{when(p.expiresAt)}</dd>
              </div>
              {p.linkId ? (
                <div>
                  <dt>From payment link</dt>
                  <dd className="mono">{p.linkId}</dd>
                </div>
              ) : null}
              {p.payer ? (
                <div>
                  <dt>Payer</dt>
                  <dd>
                    {p.payer.name}, {p.payer.country}
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>

          <div className="panel">
            <h2 className="h2">On the network</h2>
            {p.deposits.length + p.walletPayments.length + p.sentToYou.length + p.sentPending.length === 0 ? (
              <p className="empty-line">Nothing on the network yet.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">What</th>
                    <th scope="col">Transaction</th>
                    <th scope="col" className="num">
                      Amount
                    </th>
                    <th scope="col">Confirmations</th>
                  </tr>
                </thead>
                <tbody>
                  {p.deposits.map((t) => (
                    <tr key={`d${t.hash}`}>
                      <td>{t.counted ? "Customer paid" : "Customer paid (not counted)"}</td>
                      <td>
                        <TxLink tx={t} />
                      </td>
                      <td className="num">
                        {tokens(t.amount, d)}
                        {sym}
                      </td>
                      <td>{t.confirmations}</td>
                    </tr>
                  ))}
                  {p.walletPayments.map((t) => (
                    <tr key={`w${t.hash}`}>
                      <td>{t.counted ? "Customer paid from a wallet" : "Wallet payment (not counted)"}</td>
                      <td>
                        <TxLink tx={t} />
                      </td>
                      <td className="num">
                        {tokens(t.amount, d)}
                        {sym}
                      </td>
                      <td>-</td>
                    </tr>
                  ))}
                  {p.sentToYou.map((t) => (
                    <tr key={`s${t.hash}`}>
                      <td>Sent to your wallet</td>
                      <td>
                        <TxLink tx={t} />
                      </td>
                      <td className="num">{tokens(t.amount, p.settlesIn?.decimals ?? null)}{p.settlesIn ? ` ${p.settlesIn.symbol}` : ""}</td>
                      <td>{t.confirmations}</td>
                    </tr>
                  ))}
                  {p.sentPending.map((t) => (
                    <tr key={`p${t.hash}`}>
                      <td>Sending to your wallet</td>
                      <td>
                        <TxLink tx={t} />
                      </td>
                      <td className="num">-</td>
                      <td>0</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {p.duplicates.length ? (
              <p className="notice tone-warn" style={{ marginTop: 12 }}>
                The customer paid more than once. Refund {p.duplicates.length === 1 ? "this extra payment" : "these extra payments"}: {p.duplicates.map((t) => short(t.hash)).join(", ")}.
              </p>
            ) : null}
          </div>

          <div className="grid2">
            <div className="panel">
              <h2 className="h2">Timeline</h2>
              <ol className="timeline">
                {[...p.history].reverse().map((h, i) => (
                  <li key={i}>
                    <span>{EVENT_WORDS[h.event] ?? PAYMENT_STATE[h.state]?.label ?? "Updated"}</span>
                    <span className="muted small">{when(h.at)}</span>
                  </li>
                ))}
              </ol>
            </div>
            <div className="panel">
              <h2 className="h2">Updates sent to your server</h2>
              {p.webhooks.length === 0 ? (
                <p className="empty-line">None yet.</p>
              ) : (
                <ul className="rows">
                  {p.webhooks.map((w) => (
                    <li key={w.id} className="row between">
                      <span>
                        <span className="mono small">{w.type}</span>
                        <span className="muted small"> · {when(w.createdAt)}</span>
                      </span>
                      <span className={`badge tone-${w.status === "delivered" ? "ok" : w.status === "dead" ? "bad" : "wait"}`}>
                        {UPDATE_WORDS[w.status]}
                        {w.attempts > 1 ? `, ${w.attempts} tries` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}

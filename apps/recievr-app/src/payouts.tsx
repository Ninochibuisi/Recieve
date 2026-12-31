/**
 * Money out, across every project: what is held for payouts, payouts sent from that balance, and a
 * statement for each month of what customers paid, Recievr's fee, refunds and what reached the wallet.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, cancelled, type OrgRef, type PaymentRow, type Project, type ProjectDetail } from "./api";
import { PAYOUT_STATE, StateTag, tokens, usd } from "./dashboard";
import { Button, Problem, when } from "./ui";

const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);
type Row = PaymentRow & { project: Project };
type Month = { key: string; label: string; rows: Row[]; collected: number; fees: number; refunded: number; net: number };

const monthOf = (iso: string) => iso.slice(0, 7);
const monthLabel = (key: string) => new Date(`${key}-01T12:00:00Z`).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
const dollars = (c: number) => (c / 100).toFixed(2);

function cell(v: string | number | null) {
  const s = v === null ? "" : String(v);
  // Neutralise spreadsheet formulas, then quote.
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
}

function download(m: Month) {
  const head = ["Paid on", "Payment ID", "Order", "Project", "Customer", "Collected (USD)", "Recievr fee (USD)", "Refunded (USD)", "To your wallet (USD)", "Coin", "Network"];
  const lines = m.rows.map((r) => [r.settledAt ?? r.createdAt, r.id, r.reference, r.project.name, r.customer?.email ?? r.customer?.name ?? r.customer?.id ?? "", dollars(r.amountCents), dollars(r.feeCents), dollars(r.refundedCents), dollars(r.amountCents - r.feeCents), r.coin?.symbol ?? "", r.coin?.chainName ?? ""].map(cell).join(","));
  const total = ["Total", "", "", "", "", dollars(m.collected), dollars(m.fees), dollars(m.refunded), dollars(m.net), "", ""].map(cell).join(",");
  const blob = new Blob([[head.map(cell).join(","), ...lines, total].join("\r\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `recievr-statement-${m.key}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function Payouts({ org }: { org: OrgRef }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [details, setDetails] = useState<ProjectDetail[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const list = await api.projects(org.id);
      const [pays, dets] = await Promise.all([
        Promise.all(list.map((p) => api.payments(org.id, p.id).then((r) => r.payments.map((x) => ({ ...x, project: p })), () => [] as Row[]))),
        Promise.all(list.map((p) => api.project(org.id, p.id).catch(() => null))),
      ]);
      setRows(pays.flat());
      setDetails(dets.filter((d): d is ProjectDetail => !!d));
    } catch (e) {
      setError(errText(e, "Couldn't load payouts."));
    }
  }, [org.id]);
  useEffect(() => void load(), [load]);

  const months = useMemo(() => {
    const by = new Map<string, Month>();
    for (const r of rows ?? []) {
      if (r.state !== "settled") continue;
      const key = monthOf(r.settledAt ?? r.createdAt);
      const m = by.get(key) ?? { key, label: monthLabel(key), rows: [], collected: 0, fees: 0, refunded: 0, net: 0 };
      m.rows.push(r);
      m.collected += r.amountCents;
      m.fees += r.feeCents;
      m.refunded += r.refundedCents;
      m.net += r.amountCents - r.feeCents;
      by.set(key, m);
    }
    for (const m of by.values()) m.rows.sort((a, b) => (a.settledAt ?? a.createdAt).localeCompare(b.settledAt ?? b.createdAt));
    return [...by.values()].sort((a, b) => b.key.localeCompare(a.key));
  }, [rows]);
  const held = details.flatMap((d) => d.balances.filter((b) => b.available !== "0" || b.reserved !== "0").map((b) => ({ ...b, project: d.project })));
  const payouts = details.flatMap((d) => d.payouts.map((p) => ({ ...p, project: d.project }))).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const thisMonth = months.find((m) => m.key === monthOf(new Date().toISOString()));

  return (
    <section className="stack">
      <div>
        <h1 className="h1">Payouts</h1>
        <p className="muted">Paid checkouts go straight to each project's payout wallet. Here is what reached it, month by month, and anything held for payouts you send yourself.</p>
      </div>
      <Problem error={error} />
      {!rows && !error ? <div className="panel skeleton" aria-busy="true" /> : null}
      {rows ? (
        <>
          <div className="stat-row three">
            <div className="stat">
              <p className="stat-k">To your wallets this month</p>
              <p className="stat-v">{usd(thisMonth?.net ?? 0)}</p>
            </div>
            <div className="stat">
              <p className="stat-k">Recievr fees this month</p>
              <p className="stat-v">{usd(thisMonth?.fees ?? 0)}</p>
            </div>
            <div className="stat">
              <p className="stat-k">Refunded this month</p>
              <p className="stat-v">{usd(thisMonth?.refunded ?? 0)}</p>
            </div>
          </div>

          <div className="panel stack">
            <h2 className="h2">Statements</h2>
            {!months.length ? (
              <p className="empty-line">Your first statement appears once a customer pays.</p>
            ) : (
              <table className="table statements">
                <thead>
                  <tr>
                    <th scope="col">Month</th>
                    <th scope="col" className="num">
                      Payments
                    </th>
                    <th scope="col" className="num">
                      Collected
                    </th>
                    <th scope="col" className="num">
                      Fees
                    </th>
                    <th scope="col" className="num">
                      Refunded
                    </th>
                    <th scope="col" className="num">
                      To your wallet
                    </th>
                    <th scope="col">
                      <span className="sr-only">Download</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {months.map((m) => (
                    <tr key={m.key}>
                      <td>{m.label}</td>
                      <td className="num">{m.rows.length}</td>
                      <td className="num">{usd(m.collected)}</td>
                      <td className="num">{usd(m.fees)}</td>
                      <td className="num">{usd(m.refunded)}</td>
                      <td className="num strong">{usd(m.net)}</td>
                      <td className="num">
                        <Button kind="ghost" className="btn-sm" onClick={() => download(m)} aria-label={`Download ${m.label} statement`}>
                          Download
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="muted small">Refunds are sent from your own wallet, so "To your wallet" is before refunds. Months start and end at midnight UTC.</p>
          </div>

          <div className="panel stack">
            <h2 className="h2">Held for payouts</h2>
            {!held.length ? (
              <p className="empty-line">Nothing held. Payments go straight to your payout wallets.</p>
            ) : (
              <ul className="rows">
                {held.map((b) => (
                  <li key={`${b.project.id}:${b.chain}:${b.symbol}`} className="row between">
                    <span>
                      <a className="link" href={`#/projects/${b.project.id}/payouts`}>
                        {b.project.name}
                      </a>
                      <span className="muted">
                        {" "}
                        {b.symbol} on {b.chainName}
                      </span>
                    </span>
                    <span className="num">
                      {tokens(b.available, b.decimals)} available
                      {b.reserved !== "0" ? <span className="muted"> · {tokens(b.reserved, b.decimals)} on the way out</span> : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {payouts.length ? (
            <div className="panel stack">
              <h2 className="h2">Payouts sent</h2>
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Reference</th>
                    <th scope="col">Project</th>
                    <th scope="col" className="num">
                      Amount
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">When</th>
                  </tr>
                </thead>
                <tbody>
                  {payouts.map((p) => (
                    <tr key={p.id}>
                      <td className="mono break">{p.reference}</td>
                      <td className="muted">{p.project.name}</td>
                      <td className="num">{p.amountCents === null ? p.symbol : usd(p.amountCents)}</td>
                      <td>
                        <StateTag map={PAYOUT_STATE} state={p.status} />
                      </td>
                      <td className="muted">{when(p.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

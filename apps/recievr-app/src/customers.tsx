/**
 * Customers: everyone a business named when it made a checkout (`customer` on POST /v1/sessions),
 * across all its projects, with what each has paid and been refunded.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, cancelled, type Customer, type OrgRef, type PaymentRow, type Project } from "./api";
import { usd } from "./dashboard";
import { customerKey, PaymentTable } from "./payments";
import { Problem, when } from "./ui";

const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);
const PAID = new Set(["paid", "converting", "forwarding", "settled"]);
type Row = PaymentRow & { project: Project };
type Person = { key: string; customer: Customer; payments: Row[]; paidCents: number; refundedCents: number; last: string };

function group(rows: Row[]): Person[] {
  const by = new Map<string, Person>();
  for (const r of rows) {
    if (!r.customer) continue;
    const key = customerKey(r.customer);
    const p = by.get(key) ?? { key, customer: {}, payments: [], paidCents: 0, refundedCents: 0, last: r.createdAt };
    // The newest checkout's details win, so a changed name or email shows as it is now.
    p.customer = { ...r.customer, ...p.customer };
    p.payments.push(r);
    if (PAID.has(r.state)) p.paidCents += r.amountCents;
    p.refundedCents += r.refundedCents;
    if (r.createdAt > p.last) p.last = r.createdAt;
    by.set(key, p);
  }
  return [...by.values()].sort((a, b) => b.last.localeCompare(a.last));
}

function useRows(org: OrgRef) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const list = await api.projects(org.id);
      const all = await Promise.all(list.map((p) => api.payments(org.id, p.id).then((r) => r.payments.map((x) => ({ ...x, project: p })), () => [] as Row[])));
      setRows(all.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch (e) {
      setError(errText(e, "Couldn't load customers."));
    }
  }, [org.id]);
  useEffect(() => void load(), [load]);
  return { rows, error };
}

export function Customers({ org }: { org: OrgRef }) {
  const { rows, error } = useRows(org);
  const [q, setQ] = useState("");
  const people = useMemo(() => group(rows ?? []), [rows]);
  const needle = q.trim().toLowerCase();
  const shown = people.filter((p) => !needle || [p.customer.name, p.customer.email, p.customer.id].some((v) => v?.toLowerCase().includes(needle)));
  return (
    <section className="stack">
      <div>
        <h1 className="h1">Customers</h1>
        <p className="muted">People with a name or email on their checkout, and what they've paid you.</p>
      </div>
      <Problem error={error} />
      {!rows && !error ? <div className="panel skeleton" aria-busy="true" /> : null}
      {rows ? (
        <div className="panel stack">
          <input className="input" type="search" aria-label="Search customers" placeholder="Name, email or your customer ID" value={q} onChange={(e) => setQ(e.target.value)} />
          {!people.length ? (
            <div className="stack-sm">
              <p className="empty-line">No customers yet.</p>
              <p className="muted small">Selling from a link? Each buyer's name and address is on their payment, under Payments.</p>
              <p className="muted small">
                Using our API? Send <span className="mono">customer</span> with an <span className="mono">id</span>, <span className="mono">email</span> or <span className="mono">name</span> when you make a checkout, and each person shows up here with their payments and refunds.
              </p>
            </div>
          ) : !shown.length ? (
            <p className="empty-line">No customers match.</p>
          ) : (
            <table className="table rows-link">
              <thead>
                <tr>
                  <th scope="col">Customer</th>
                  <th scope="col" className="num">
                    Paid
                  </th>
                  <th scope="col" className="num">
                    Payments
                  </th>
                  <th scope="col">Last payment</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((p) => {
                  const href = `#/customers/${encodeURIComponent(p.key)}`;
                  return (
                    <tr key={p.key} onClick={() => (location.hash = href.slice(1))}>
                      <td>
                        <a href={href}>{p.customer.name ?? p.customer.email ?? p.customer.id}</a>
                        <p className="muted small">{[p.customer.name ? p.customer.email : null, p.customer.id].filter(Boolean).join(" · ")}</p>
                      </td>
                      <td className="num">
                        {usd(p.paidCents)}
                        {p.refundedCents ? <p className="muted small">{usd(p.refundedCents)} refunded</p> : null}
                      </td>
                      <td className="num">{p.payments.length}</td>
                      <td className="muted">{when(p.last)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      ) : null}
    </section>
  );
}

export function CustomerPage({ org, id }: { org: OrgRef; id: string }) {
  const { rows, error } = useRows(org);
  const person = useMemo(() => group(rows ?? []).find((p) => p.key === id) ?? null, [rows, id]);
  return (
    <section className="stack">
      <div>
        <a className="link back" href="#/customers">
          ‹ Customers
        </a>
        <h1 className="h1">{person ? (person.customer.name ?? person.customer.email ?? person.customer.id) : " "}</h1>
      </div>
      <Problem error={error} />
      {rows && !person ? <p className="empty-line">No payments for this customer.</p> : null}
      {person ? (
        <>
          <div className="panel">
            <dl className="details">
              {person.customer.email ? (
                <div>
                  <dt>Email</dt>
                  <dd>{person.customer.email}</dd>
                </div>
              ) : null}
              {person.customer.id ? (
                <div>
                  <dt>Your customer ID</dt>
                  <dd className="mono">{person.customer.id}</dd>
                </div>
              ) : null}
              <div>
                <dt>Paid</dt>
                <dd>{usd(person.paidCents)}</dd>
              </div>
              <div>
                <dt>Refunded</dt>
                <dd>{usd(person.refundedCents)}</dd>
              </div>
              <div>
                <dt>Payments</dt>
                <dd>{person.payments.length}</dd>
              </div>
            </dl>
          </div>
          <div className="panel">
            <h2 className="h2">Payments</h2>
            <PaymentTable rows={person.payments} showProject />
          </div>
        </>
      ) : null}
    </section>
  );
}

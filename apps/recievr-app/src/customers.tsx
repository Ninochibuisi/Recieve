/**
 * Customers: everyone a business named when it made a checkout (`customer` on POST /v1/sessions),
 * across all its projects, with what each has paid and been refunded.
 */
import { useMemo, useState } from "react";
import { type Customer, type OrgRef, type PaymentRow, type Project } from "./api";
import { Blank, letters, PayGhosts, PayList } from "./pay-list";
import { customerKey, usePayments } from "./payments";
import { Problem, when } from "./ui";
import { usd } from "./words";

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

export function Customers({ org }: { org: OrgRef }) {
  const { data: rows, error } = usePayments(org.id);
  const [q, setQ] = useState("");
  const people = useMemo(() => group(rows ?? []), [rows]);
  const needle = q.trim().toLowerCase();
  const shown = people.filter((p) => !needle || [p.customer.name, p.customer.email, p.customer.id].some((v) => v?.toLowerCase().includes(needle)));
  return (
    <section className="stack">
      <div>
        <h1 className="h1">Customers</h1>
        <p className="muted">Who paid you, and how much.</p>
      </div>
      <Problem error={error} />
      {rows || !error ? (
        <div className="panel">
          {people.length > 6 ? <input className="input search" type="search" aria-label="Search customers" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} /> : null}
          {!rows ? (
            <PayGhosts />
          ) : !people.length ? (
            <Blank title="No customers yet" text="Selling from a link? Open a payment to see the buyer.">
              <p className="small muted">
                Using our API? Send <span className="mono">customer</span> when you make a checkout.
              </p>
            </Blank>
          ) : !shown.length ? (
            <Blank title="No customers match" />
          ) : (
            <ul className="pays">
              {shown.map((p) => {
                const name = p.customer.name ?? p.customer.email ?? p.customer.id ?? "";
                return (
                  <li key={p.key}>
                    <a className="pay" href={`#/customers/${encodeURIComponent(p.key)}`}>
                      <span className="mark" aria-hidden>
                        {letters(name)}
                      </span>
                      <span className="pay-main">
                        <span className="pay-ref">{name}</span>
                        <span className="pay-sub">
                          {p.customer.name && p.customer.email ? <span>{p.customer.email}</span> : <span>{when(p.last)}</span>}
                        </span>
                      </span>
                      <span className="pay-side">
                        {p.payments.length} {p.payments.length === 1 ? "payment" : "payments"}
                      </span>
                      <span className="pay-sum num">
                        {usd(p.paidCents)}
                        {p.refundedCents ? <span className="pay-less">{usd(p.refundedCents)} refunded</span> : null}
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}

export function CustomerPage({ org, id }: { org: OrgRef; id: string }) {
  const { data: rows, error } = usePayments(org.id);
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
            <PayList rows={person.payments} side={(r) => r.project.name} />
          </div>
        </>
      ) : null}
    </section>
  );
}

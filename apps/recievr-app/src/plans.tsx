/**
 * Billing plans: an invoice emailed to one customer every week or month.
 *
 * Each invoice is a one-time payment link with its own number. The list shows each plan's recent invoices as
 * paid, open or overdue, read from the payments themselves. Stopping a plan sends no more invoices; ones already
 * sent can still be paid.
 */
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, cancelled, type Plan, type Project } from "./api";
import { toCents } from "./links";
import { Button, Field, Problem } from "./ui";

const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);
const STATE: Record<Plan["invoices"][number]["state"], { word: string; tone: string }> = {
  paid: { word: "Paid", tone: "ok" },
  open: { word: "Open", tone: "wait" },
  overdue: { word: "Overdue", tone: "warn" },
};

export function BillingPlans({ org, project, canMake }: { org: string; project: Project; canMake: boolean }) {
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [making, setMaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const load = useCallback(() => void api.plans(org, project.id).then((r) => setPlans(r.plans), (e) => setError(errText(e, "Couldn't load your plans."))), [org, project.id]);
  useEffect(load, [load]);
  const stop = async (p: Plan) => {
    if (!window.confirm(`Stop "${p.label}"? No more invoices will be sent to ${p.customer}. Ones already sent can still be paid.`)) return;
    setBusy(p.id);
    try {
      await api.cancelPlan(org, project.id, p.id);
      load();
    } catch (e) {
      setError(errText(e, "Couldn't stop the plan."));
    } finally {
      setBusy("");
    }
  };
  if (plans === null) return error ? <Problem error={error} /> : null;
  return (
    <div className="panel stack">
      <div className="row between">
        <div>
          <h2 className="h2">Billing plans</h2>
          <p className="muted small">Bill a customer the same amount every week or month. Each invoice is emailed with a link to pay.</p>
        </div>
        {canMake && !making ? <Button onClick={() => (setMaking(true), setNote(null))}>New plan</Button> : null}
      </div>
      {making ? (
        <PlanForm
          org={org}
          project={project}
          onCancel={() => setMaking(false)}
          onMade={(msg) => {
            setMaking(false);
            setNote(msg);
            load();
          }}
        />
      ) : null}
      {note ? (
        <p className="notice tone-ok" role="status">
          {note}
        </p>
      ) : null}
      <Problem error={error} />
      {plans.length ? (
        <ul className="rows">
          {plans.map((p) => (
            <li key={p.id} className="stack plan-row">
              <div className="row between">
                <div className="grow">
                  <p className="strong">
                    {p.label} <span className="muted">· {usd(p.amountCents)} every {p.every}</span>
                  </p>
                  <p className="muted small">
                    {p.customer} · {p.issued} sent
                    {p.active ? ` · next on ${day(p.nextAt)}` : " · stopped"}
                    {p.maxInvoices ? ` · ${p.maxInvoices} in all` : ""}
                  </p>
                </div>
                {canMake && p.active ? (
                  <Button kind="ghost" className="btn-sm" busy={busy === p.id} onClick={() => void stop(p)}>
                    Stop plan
                  </Button>
                ) : null}
              </div>
              {p.invoices.length ? (
                <ul className="plan-invoices" aria-label={`Invoices for ${p.label}`}>
                  {p.invoices.slice(0, 6).map((i) => (
                    <li key={i.number} className="small">
                      <span>Invoice {i.number}</span>
                      <span className="muted">due {day(i.dueAt)}</span>
                      <span className={`badge tone-${STATE[i.state].tone}`}>{STATE[i.state].word}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      ) : !making ? (
        <p className="muted small">No plans yet.</p>
      ) : null}
    </div>
  );
}

function PlanForm({ org, project, onCancel, onMade }: { org: string; project: Project; onCancel: () => void; onMade: (note: string) => void }) {
  const [label, setLabel] = useState("");
  const [amount, setAmount] = useState("");
  const [every, setEvery] = useState<"week" | "month">("month");
  const [customer, setCustomer] = useState("");
  const [dueDays, setDueDays] = useState("7");
  const [start, setStart] = useState("");
  const [count, setCount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const make = async () => {
    setError(null);
    const cents = toCents(amount);
    if (!label.trim()) return setError("Give the plan a name your customer will recognise.");
    if (!(cents >= 100)) return setError("Enter an amount of at least $1.");
    if (!/^\S+@\S+\.\S+$/.test(customer.trim())) return setError("Enter the customer's email address.");
    const due = Number(dueDays);
    if (!Number.isInteger(due) || due < 1 || due > (every === "week" ? 7 : 60)) return setError(every === "week" ? "A weekly plan gives 1 to 7 days to pay." : "Give 1 to 60 days to pay.");
    const n = count.trim() ? Number(count) : undefined;
    if (n !== undefined && (!Number.isInteger(n) || n < 1 || n > 520)) return setError("Stop after 1 to 520 invoices, or leave it empty to keep going.");
    const startAt = start ? new Date(`${start}T09:00:00`) : undefined;
    if (startAt && startAt.getTime() < Date.now() - 86_400_000) return setError("The first invoice can't be in the past.");
    setBusy(true);
    try {
      await api.makePlan(org, project.id, {
        label: label.trim(),
        amountCents: cents,
        every,
        customer: customer.trim(),
        dueDays: due,
        ...(startAt && startAt > new Date() ? { startAt: startAt.toISOString() } : {}),
        ...(n ? { maxInvoices: n } : {}),
      });
      onMade(startAt && startAt > new Date() ? `Plan made. The first invoice goes to ${customer.trim()} on ${startAt.toLocaleDateString()}.` : `Plan made. The first invoice goes to ${customer.trim()} in the next few minutes.`);
    } catch (e) {
      setError(errText(e, "Couldn't make the plan."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void make();
      }}
    >
      <Field label="Name">{(id) => <input id={id} className="input" maxLength={120} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Monthly support" />}</Field>
      <div className="row wrap">
        <Field label="Amount">{(id) => <input id={id} className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="$250.00" />}</Field>
        <Field label="Every">
          {(id) => (
            <select id={id} className="input" value={every} onChange={(e) => setEvery(e.target.value as "week" | "month")}>
              <option value="month">Month</option>
              <option value="week">Week</option>
            </select>
          )}
        </Field>
      </div>
      <Field label="Customer's email">{(id) => <input id={id} className="input" type="email" autoComplete="off" value={customer} onChange={(e) => setCustomer(e.target.value)} placeholder="billing@customer.com" />}</Field>
      <div className="row wrap">
        <Field label="Days to pay" hint="After this it shows as overdue.">
          {(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="numeric" value={dueDays} onChange={(e) => setDueDays(e.target.value)} />}
        </Field>
        <Field label="First invoice" hint="Leave empty to send it now.">
          {(id, d) => <input id={id} aria-describedby={d} className="input" type="date" value={start} onChange={(e) => setStart(e.target.value)} />}
        </Field>
        <Field label="Stop after" hint="Invoices in all. Empty keeps going.">
          {(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} placeholder="12" />}
        </Field>
      </div>
      <Problem error={error} />
      <div className="row">
        <Button kind="ink" type="submit" busy={busy}>
          Make plan
        </Button>
        <Button kind="ghost" type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

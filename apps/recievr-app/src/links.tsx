/**
 * Payment links and invoices.
 *
 *   payment link  shared anywhere; every visitor pays separately. A set price, or the customer chooses
 *                 between a lowest and highest amount (donations, tips). Can end on a date and stop after a
 *                 number of payments (limited stock, tickets).
 *   invoice       paid once, by one customer. A total, or lines that add up to it. Can be emailed to the
 *                 customer from here, and can end on a date.
 */
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, cancelled, type PayLink, type Project } from "./api";
import { Button, Dialog, Field, Problem, Qr } from "./ui";

const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);

/** "12", "$12.50", "1,200" to cents; NaN for anything else. */
export function toCents(x: string): number {
  const t = x.replace(/[$,\s]/g, "");
  return /^\d{1,9}(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : NaN;
}

type Line = { label: string; quantity: string; price: string };
const blankLine = (): Line => ({ label: "", quantity: "1", price: "" });

function describe(l: PayLink): string {
  const bits = [l.once ? "Invoice" : "Payment link", `opened ${l.opened} ${l.opened === 1 ? "time" : "times"}`];
  if (l.maxPayments) bits.push(`${l.paid ?? 0} of ${l.maxPayments} paid`);
  if (l.expiresAt) bits.push(new Date(l.expiresAt) > new Date() ? `ends ${new Date(l.expiresAt).toLocaleDateString()}` : "ended");
  if (l.bill) {
    const due = new Date(l.bill.dueAt).toLocaleDateString();
    if (l.bill.ended === "paid") bits.push("paid");
    else {
      bits.push(new Date(l.bill.dueAt) > new Date() ? `due ${due}` : `was due ${due}`);
      if (l.bill.ended === "customer") bits.push("customer stopped reminders");
      else if (l.bill.ended === "business") bits.push("reminders off");
      else if (l.active) bits.push(l.bill.sent.length ? "reminded" : "reminders on");
    }
  }
  if (!l.active) bits.push("off");
  return bits.join(" · ");
}

function price(l: PayLink): string {
  if (l.custom) return `${usd(l.custom.minCents)} to ${usd(l.custom.maxCents)}, customer chooses`;
  return usd(l.amountCents);
}

export function PaymentLinks({ org, project, canMake }: { org: string; project: Project; canMake: boolean }) {
  const [links, setLinks] = useState<PayLink[] | null>(null);
  const [making, setMaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const [copied, setCopied] = useState("");
  const [qr, setQr] = useState<PayLink | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => void api.links(org, project.id).then((r) => setLinks(r.links), (e) => setError(errText(e, "Couldn't load your links."))), [org, project.id]);
  useEffect(load, [load]);
  const toggle = async (l: PayLink) => {
    setBusy(l.id);
    try {
      await api.setLinkActive(org, project.id, l.id, !l.active);
      load();
    } catch (e) {
      setError(errText(e, "Couldn't change the link."));
    } finally {
      setBusy("");
    }
  };
  const quiet = async (l: PayLink) => {
    setBusy(`r:${l.id}`);
    try {
      await api.stopReminders(org, project.id, l.id);
      load();
    } catch (e) {
      setError(errText(e, "Couldn't stop the reminders."));
    } finally {
      setBusy("");
    }
  };
  const copy = (l: PayLink) => void navigator.clipboard?.writeText(l.url).then(() => (setCopied(l.id), setTimeout(() => setCopied(""), 2000)));
  if (links === null) return error ? <Problem error={error} /> : null;
  return (
    <div className="panel stack">
      <div className="row between">
        <h2 className="h2">Payment links</h2>
        {canMake && !making ? <Button onClick={() => (setMaking(true), setNote(null))}>New link</Button> : null}
      </div>
      {making ? (
        <LinkForm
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
      {links.length ? (
        <ul className="rows">
          {links.map((l) => (
            <li key={l.id} className="row between">
              <div className="grow">
                <p className="strong">
                  {l.label} <span className="muted">· {price(l)}</span>
                </p>
                <p className="muted small">{describe(l)}</p>
              </div>
              <div className="row">
                {l.active ? (
                  <>
                    <Button kind="soft" className="btn-sm" onClick={() => copy(l)}>
                      {copied === l.id ? "Copied" : "Copy link"}
                    </Button>
                    <Button kind="ghost" className="btn-sm" onClick={() => setQr(l)}>
                      QR code
                    </Button>
                  </>
                ) : null}
                {canMake && l.active && l.bill && !l.bill.ended ? (
                  <Button kind="ghost" className="btn-sm" busy={busy === `r:${l.id}`} onClick={() => void quiet(l)}>
                    Stop reminders
                  </Button>
                ) : null}
                {canMake ? (
                  <Button kind="ghost" className="btn-sm" busy={busy === l.id} onClick={() => void toggle(l)}>
                    {l.active ? "Turn off" : "Turn on"}
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : !making ? (
        <p className="muted small">No links yet. Make one to take a payment without any code: share it in a message, on social media or on a printed QR code.</p>
      ) : null}
      {qr ? (
        <Dialog title={qr.label} onClose={() => setQr(null)}>
          <div className="stack qr-sheet">
            <Qr text={qr.url} label={`Code to scan to pay for ${qr.label}`} size={240} />
            <p className="muted small">Customers scan this with their phone camera to open the payment. Print it, or show it on a screen.</p>
            <p className="mono small">{qr.url}</p>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

function LinkForm({ org, project, onCancel, onMade }: { org: string; project: Project; onCancel: () => void; onMade: (note: string) => void }) {
  const [once, setOnce] = useState(false);
  const [label, setLabel] = useState("");
  const [choose, setChoose] = useState(false);
  const [amount, setAmount] = useState("");
  const [min, setMin] = useState("");
  const [max, setMax] = useState("");
  const [reference, setReference] = useState("");
  const [itemised, setItemised] = useState(false);
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  const [ends, setEnds] = useState("");
  const [limit, setLimit] = useState("");
  const [sendTo, setSendTo] = useState("");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const total = lines.reduce((t, l) => t + (Number(l.quantity) || 0) * (toCents(l.price) || 0), 0);
  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const make = async () => {
    setError(null);
    const body: Parameters<typeof api.makeLink>[2] = { label: label.trim(), once };
    if (once && itemised) {
      const items = lines.filter((l) => l.label.trim() || l.price.trim());
      if (!items.length) return setError("Add at least one line.");
      for (const l of items) {
        if (!l.label.trim()) return setError("Every line needs a description.");
        if (!Number.isInteger(Number(l.quantity)) || Number(l.quantity) < 1) return setError(`Give "${l.label}" a quantity of at least 1.`);
        if (!(toCents(l.price) >= 1)) return setError(`Give "${l.label}" a price.`);
      }
      body.items = items.map((l) => ({ label: l.label.trim(), quantity: Number(l.quantity), unitCents: toCents(l.price) }));
      if (total < 100) return setError("An invoice is at least $1.");
    } else if (!once && choose) {
      const lo = toCents(min);
      const hi = toCents(max);
      if (!(lo >= 100)) return setError("Enter a lowest amount of at least $1.");
      if (!(hi >= lo)) return setError("The highest amount must be at least the lowest.");
      body.custom = { minCents: lo, maxCents: hi };
      if (amount.trim()) {
        const s = toCents(amount);
        if (!(s >= lo && s <= hi)) return setError("The suggested amount must be between the lowest and highest.");
        body.amountCents = s;
      }
    } else {
      const c = toCents(amount);
      if (!(c >= 100)) return setError("Enter an amount of at least $1.");
      body.amountCents = c;
    }
    if (reference.trim()) body.reference = reference.trim();
    if (ends) {
      const at = new Date(`${ends}T23:59:59`);
      if (Number.isNaN(at.getTime()) || at <= new Date()) return setError("Pick an end date in the future.");
      body.expiresAt = at.toISOString();
    }
    if (!once && limit.trim()) {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1 || n > 500) return setError("A payment limit is a whole number from 1 to 500.");
      body.maxPayments = n;
    }
    if (once && sendTo.trim()) {
      body.sendTo = sendTo.trim();
      if (due) {
        // Due by the end of that day where the business is.
        const at = new Date(`${due}T23:59:00`);
        if (Number.isNaN(at.getTime()) || at <= new Date()) return setError("Pick a due date that hasn't passed.");
        body.dueAt = at.toISOString();
      }
    }
    setBusy(true);
    try {
      const r = await api.makeLink(org, project.id, body);
      onMade(r.emailed ? (r.emailed.sent ? `Invoice made and emailed to ${sendTo.trim()}.` : `Invoice made, but not emailed: ${r.emailed.error ?? "try sharing the link instead."}`) : once ? "Invoice made. Copy its link to send it." : "Payment link made.");
    } catch (e) {
      setError(errText(e, "Couldn't make the link."));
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
      <div className="seg" role="radiogroup" aria-label="Kind">
        <button type="button" role="radio" aria-checked={!once} className={once ? "seg-b" : "seg-b on"} onClick={() => setOnce(false)}>
          Payment link
        </button>
        <button type="button" role="radio" aria-checked={once} className={once ? "seg-b on" : "seg-b"} onClick={() => setOnce(true)}>
          Invoice
        </button>
      </div>
      <p className="muted small">{once ? "Paid once, by one customer. Send it by email from here, or share its link." : "Share anywhere. Every visitor pays separately."}</p>
      <Field label={once ? "What it's for" : "What they're paying for"}>{(id, d) => <input id={id} aria-describedby={d} className="input" required maxLength={120} value={label} onChange={(e) => setLabel(e.target.value)} />}</Field>

      {once ? (
        <label className="opt-in-row">
          <input type="checkbox" checked={itemised} onChange={(e) => setItemised(e.target.checked)} />
          <span className="opt-in-text">
            <span className="opt-in-title">List what's on the invoice</span>
            <span className="opt-in-hint">Lines with a quantity and price. The total adds up for you.</span>
          </span>
        </label>
      ) : (
        <label className="opt-in-row">
          <input type="checkbox" checked={choose} onChange={(e) => setChoose(e.target.checked)} />
          <span className="opt-in-text">
            <span className="opt-in-title">Customer chooses the amount</span>
            <span className="opt-in-hint">For donations, tips and top-ups. You set the lowest and highest.</span>
          </span>
        </label>
      )}

      {once && itemised ? (
        <fieldset className="stack">
          <legend className="strong small">Lines</legend>
          {lines.map((l, i) => (
            <div key={i} className="row">
              <Field label="Description">{(id, d) => <input id={id} aria-describedby={d} className="input" maxLength={120} value={l.label} onChange={(e) => setLine(i, { label: e.target.value })} />}</Field>
              <Field label="Quantity">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="numeric" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} />}</Field>
              <Field label="Price each, dollars">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" value={l.price} onChange={(e) => setLine(i, { price: e.target.value })} />}</Field>
              {lines.length > 1 ? (
                <Button type="button" kind="ghost" className="btn-sm" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} aria-label={`Remove line ${i + 1}`}>
                  Remove
                </Button>
              ) : null}
            </div>
          ))}
          <div className="row between">
            {lines.length < 20 ? (
              <Button type="button" kind="soft" className="btn-sm" onClick={() => setLines((ls) => [...ls, blankLine()])}>
                Add a line
              </Button>
            ) : (
              <span />
            )}
            <p className="strong">Total {usd(total)}</p>
          </div>
        </fieldset>
      ) : !once && choose ? (
        <div className="row">
          <Field label="Lowest, dollars">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" required value={min} onChange={(e) => setMin(e.target.value)} />}</Field>
          <Field label="Highest, dollars">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" required value={max} onChange={(e) => setMax(e.target.value)} />}</Field>
          <Field label="Suggested, dollars" hint="Optional.">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        </div>
      ) : (
        <Field label="Amount, dollars">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
      )}

      <div className="row">
        {once ? <Field label="Invoice number" hint="Optional. Comes back with the payment.">{(id, d) => <input id={id} aria-describedby={d} className="input" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} />}</Field> : null}
        <Field label="Ends on" hint="Optional. After this day it no longer opens.">{(id, d) => <input id={id} aria-describedby={d} className="input" type="date" value={ends} onChange={(e) => setEnds(e.target.value)} />}</Field>
        {!once ? <Field label="Stop after this many payments" hint="Optional. For limited stock or tickets.">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} />}</Field> : null}
      </div>
      {once ? <Field label="Email it to" hint="Optional. We send the link from Recievr, with your business name and website.">{(id, d) => <input id={id} aria-describedby={d} className="input" type="email" autoComplete="off" maxLength={254} value={sendTo} onChange={(e) => setSendTo(e.target.value)} />}</Field> : null}
      {once && sendTo.trim() ? <Field label="Due by" hint="Optional. We remind them 3 days before, on the day, then 3, 7 and 14 days after, and stop as soon as it's paid.">{(id, d) => <input id={id} aria-describedby={d} className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} />}</Field> : null}

      <Problem error={error} />
      <div className="row">
        <Button kind="ink" type="submit" busy={busy}>
          {once ? (sendTo.trim() ? "Make and email invoice" : "Make invoice") : "Make link"}
        </Button>
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

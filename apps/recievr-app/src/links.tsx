/**
 * Payment links and invoices.
 *
 *   payment link  shared anywhere; every visitor pays separately. A set price, or the customer chooses
 *                 between a lowest and highest amount (donations, tips). Can end on a date and stop after a
 *                 number of payments (limited stock, tickets). Can open on a sale page first: photos, a
 *                 description, the shop's logo, and where to deliver.
 *   invoice       paid once, by one customer. A total, or lines that add up to it. Can be emailed to the
 *                 customer from here, and can end on a date. Can be paid in parts: a deposit now, the rest
 *                 when the business asks for it.
 */
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, cancelled, type PayLink, type Project, type SalePage } from "./api";
import { Pictures } from "./pictures";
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
  const bits = [l.once ? "Invoice" : l.page ? "Sale page" : "Payment link", `opened ${l.opened} ${l.opened === 1 ? "time" : "times"}`];
  if (l.maxPayments) bits.push(`${l.paid ?? 0} of ${l.maxPayments} paid`);
  if (l.expiresAt) bits.push(new Date(l.expiresAt) > new Date() ? `ends ${new Date(l.expiresAt).toLocaleDateString()}` : "ended");
  if (l.parts) {
    const paid = l.parts.filter((p) => p.state === "paid").length;
    const due = l.parts.find((p) => p.state === "due" || p.state === "paying");
    bits.push(`${paid} of ${l.parts.length} parts paid`);
    if (due) bits.push(`${due.label} ${usd(due.amountCents)} ${due.state === "paying" ? "on its way" : "to pay"}`);
  }
  if (l.bill) {
    const due = new Date(l.bill.dueAt).toLocaleDateString();
    if (l.bill.ended === "paid") {
      if (!l.parts) bits.push("paid");
    }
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

/** The part to ask for next, once everything asked for so far is paid. */
const nextPart = (l: PayLink) => (l.parts?.every((p) => p.state === "paid" || p.state === "later") ? l.parts.find((p) => p.state === "later") : undefined);

function price(l: PayLink): string {
  if (l.custom) return `${usd(l.custom.minCents)} to ${usd(l.custom.maxCents)}, customer chooses`;
  return usd(l.amountCents);
}

export function PaymentLinks({ org, project, canMake }: { org: string; project: Project; canMake: boolean }) {
  const [links, setLinks] = useState<PayLink[] | null>(null);
  const [making, setMaking] = useState(() => canMake && location.hash.endsWith("?new"));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const [copied, setCopied] = useState("");
  const [qr, setQr] = useState<PayLink | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** The note is about a link just made: offer to share it on the spot. */
  const [fresh, setFresh] = useState(false);
  const [asking, setAsking] = useState<PayLink | null>(null);
  const [editing, setEditing] = useState<PayLink | null>(null);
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
        {canMake && !making ? <Button onClick={() => (setMaking(true), setNote(null), setFresh(false))}>New link</Button> : null}
      </div>
      {making ? (
        <LinkForm
          org={org}
          project={project}
          onCancel={() => setMaking(false)}
          onMade={(msg) => {
            setMaking(false);
            setNote(msg);
            setFresh(true);
            load();
          }}
        />
      ) : null}
      {note ? (
        <p className="notice tone-ok" role="status">
          {note}
        </p>
      ) : null}
      {note && fresh && links[0]?.active ? (
        <div className="row">
          {typeof navigator.share === "function" ? (
            <Button kind="ink" onClick={() => void navigator.share({ title: links[0]!.label, url: links[0]!.url }).catch(() => {})}>
              Share it
            </Button>
          ) : null}
          <Button kind="soft" onClick={() => copy(links[0]!)}>
            {copied === links[0].id ? "Copied" : "Copy the link"}
          </Button>
        </div>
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
                {l.page && l.active ? (
                  <a className="btn btn-ghost btn-sm" href={l.url} target="_blank" rel="noopener noreferrer" aria-label={`Open the page for ${l.label}`}>
                    Open
                  </a>
                ) : null}
                {canMake && l.page ? (
                  <Button kind="ghost" className="btn-sm" aria-label={`Edit the page for ${l.label}`} onClick={() => (setEditing(l), setNote(null))}>
                    Edit
                  </Button>
                ) : null}
                {canMake && l.active && nextPart(l) ? (
                  <Button kind="soft" className="btn-sm" onClick={() => (setAsking(l), setNote(null))}>
                    Ask for {nextPart(l)?.label}
                  </Button>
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
      {asking ? (
        <AskNext
          org={org}
          project={project}
          link={asking}
          onClose={() => setAsking(null)}
          onAsked={(msg) => {
            setAsking(null);
            setNote(msg);
            load();
          }}
        />
      ) : null}
      {editing ? (
        <EditPage
          org={org}
          project={project}
          link={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            setNote("Sale page saved.");
            load();
          }}
        />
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

const emptyPage: SalePage = { photos: [], delivery: true };

function PageFields({ org, project, page, onChange }: { org: string; project: Project; page: SalePage; onChange: (p: SalePage) => void }) {
  return (
    <>
      <Pictures org={org} project={project.id} label="Photos" hint="Up to 4. The first one is what people see when you share the link." ids={page.photos} max={4} side={1200} onChange={(photos) => onChange({ ...page, photos })} />
      <Field label="Description" hint="Size, colour, condition, delivery time: what a buyer would ask you.">{(id, d) => <textarea id={id} aria-describedby={d} className="input area" maxLength={2000} value={page.description ?? ""} onChange={(e) => onChange({ ...page, description: e.target.value })} />}</Field>
      <label className="opt-in-row">
        <input type="checkbox" checked={!!page.delivery} onChange={(e) => onChange({ ...page, delivery: e.target.checked })} />
        <span className="opt-in-text">
          <span className="opt-in-title">Ask where to deliver</span>
          <span className="opt-in-hint">Name, phone or email, and address. You see them on the payment once it's paid.</span>
        </span>
      </label>
    </>
  );
}

const pageProblem = (p: SalePage) => (p.photos.length || p.description?.trim() ? null : "Add a photo or a description for the sale page.");

function EditPage({ org, project, link, onClose, onSaved }: { org: string; project: Project; link: PayLink; onClose: () => void; onSaved: () => void }) {
  const [page, setPage] = useState<SalePage>(link.page ?? emptyPage);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const wrong = pageProblem(page);
    if (wrong) return setError(wrong);
    setBusy(true);
    setError(null);
    try {
      await api.setLinkPage(org, project.id, link.id, page);
      onSaved();
    } catch (e) {
      setError(errText(e, "Couldn't save the page."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={`Edit ${link.label}`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <p className="muted small">The name and price stay the same, because someone may have the page open. To change them, make a new page and turn this one off.</p>
        <PageFields org={org} project={project} page={page} onChange={(p) => (setError(null), setPage(p))} />
        <Problem error={error} />
        <Button kind="ink" type="submit" busy={busy}>
          Save page
        </Button>
      </form>
    </Dialog>
  );
}

function AskNext({ org, project, link, onClose, onAsked }: { org: string; project: Project; link: PayLink; onClose: () => void; onAsked: (note: string) => void }) {
  const part = nextPart(link);
  const [sendTo, setSendTo] = useState(link.partsTo ?? "");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!part) return null;
  const ask = async () => {
    setError(null);
    const at = due ? new Date(`${due}T23:59:00`) : null;
    if (at && (Number.isNaN(at.getTime()) || at <= new Date())) return setError("Pick a due date that hasn't passed.");
    setBusy(true);
    try {
      const to = sendTo.trim();
      const r = await api.askNextPart(org, project.id, link.id, { ...(to ? { sendTo: to } : {}), ...(to && at ? { dueAt: at.toISOString() } : {}) });
      onAsked(r.emailed ? (r.emailed.sent ? `${part.label} asked for and emailed to ${to}.` : `${part.label} asked for, but not emailed: ${r.emailed.error ?? "share the link instead."}`) : `${part.label} asked for. The invoice's link now takes it: copy the link to send it.`);
    } catch (e) {
      setError(errText(e, "Couldn't ask for it."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={`Ask for ${part.label}`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <p>
          {usd(part.amountCents)} for {link.label}. The customer pays it on the same link as before.
        </p>
        <Field label="Email it to" hint="Leave empty to share the link yourself.">{(id, d) => <input id={id} aria-describedby={d} className="input" type="email" autoComplete="off" maxLength={254} value={sendTo} onChange={(e) => setSendTo(e.target.value)} />}</Field>
        {sendTo.trim() ? <Field label="Due by" hint={link.bill?.ended === "customer" ? "Optional. This customer stopped reminders, so we won't send any." : "Optional. We remind them around this date and stop as soon as it's paid."}>{(id, d) => <input id={id} aria-describedby={d} className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} />}</Field> : null}
        <Problem error={error} />
        <Button kind="ink" type="submit" busy={busy}>
          Ask for {usd(part.amountCents)}
        </Button>
      </form>
    </Dialog>
  );
}

function LinkForm({ org, project, onCancel, onMade }: { org: string; project: Project; onCancel: () => void; onMade: (note: string) => void }) {
  const [once, setOnce] = useState(false);
  const [label, setLabel] = useState("");
  const [choose, setChoose] = useState(false);
  // A shop that sells from links wants a sale page nearly every time.
  const [selling, setSelling] = useState(project.useCase === "sales");
  const [page, setPage] = useState<SalePage>(emptyPage);
  const [amount, setAmount] = useState("");
  const [min, setMin] = useState("");
  const [max, setMax] = useState("");
  const [reference, setReference] = useState("");
  const [itemised, setItemised] = useState(false);
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  const [split, setSplit] = useState(false);
  // Every part but the last, which is whatever is left, so the parts always add up.
  const [parts, setParts] = useState<{ label: string; amount: string }[]>([{ label: "Deposit", amount: "" }]);
  const [lastPart, setLastPart] = useState("Balance");
  const [ends, setEnds] = useState("");
  const [limit, setLimit] = useState("");
  const [sendTo, setSendTo] = useState("");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const total = lines.reduce((t, l) => t + (Number(l.quantity) || 0) * (toCents(l.price) || 0), 0);
  const whole = itemised ? total : toCents(amount) || 0;
  const left = whole - parts.reduce((t, p) => t + (toCents(p.amount) || 0), 0);
  const setPart = (i: number, patch: Partial<{ label: string; amount: string }>) => setParts((ps) => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)));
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
    if (!once && selling) {
      const wrong = pageProblem(page);
      if (wrong) return setError(wrong);
      body.page = page;
    }
    if (once && split) {
      for (const p of parts) {
        if (!p.label.trim()) return setError("Every part needs a name.");
        if (!(toCents(p.amount) >= 100)) return setError(`Give "${p.label}" an amount of at least $1.`);
      }
      if (!lastPart.trim()) return setError("Name the last part.");
      if (left < 100) return setError("Leave at least $1 for the last part.");
      body.parts = [...parts.map((p) => ({ label: p.label.trim(), amountCents: toCents(p.amount) })), { label: lastPart.trim(), amountCents: left }];
    }
    if (reference.trim()) body.reference = reference.trim();
    if (ends && !(once && split)) {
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
      onMade(r.emailed ? (r.emailed.sent ? `Invoice made and emailed to ${sendTo.trim()}.` : `Invoice made, but not emailed: ${r.emailed.error ?? "try sharing the link instead."}`) : once ? "Invoice made. Copy its link to send it." : selling ? "Sale page made. Copy its link to share it." : "Payment link made.");
    } catch (e) {
      setError(errText(e, "Couldn't make the link."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="stack"
      // Once something is changed, what was wrong before may not be.
      onChange={() => setError(null)}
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

      {!once ? (
        <label className="opt-in-row">
          <input type="checkbox" checked={selling} onChange={(e) => setSelling(e.target.checked)} />
          <span className="opt-in-text">
            <span className="opt-in-title">Make it a sale page</span>
            <span className="opt-in-hint">Photos, a description and your logo, before the payment. Good for selling one thing without a shop website.</span>
          </span>
        </label>
      ) : null}
      {!once && selling ? <PageFields org={org} project={project} page={page} onChange={(p) => (setError(null), setPage(p))} /> : null}

      {once ? (
        <label className="opt-in-row">
          <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} />
          <span className="opt-in-text">
            <span className="opt-in-title">Take it in parts</span>
            <span className="opt-in-hint">A deposit now, the rest later. You ask for each part when it's time, once the one before is paid.</span>
          </span>
        </label>
      ) : null}
      {once && split ? (
        <fieldset className="stack">
          <legend className="strong small">Parts, in order</legend>
          {parts.map((p, i) => (
            <div key={i} className="row">
              <Field label={`Part ${i + 1}`}>{(id, d) => <input id={id} aria-describedby={d} className="input" maxLength={120} value={p.label} onChange={(e) => setPart(i, { label: e.target.value })} />}</Field>
              <Field label={`Part ${i + 1} amount, dollars`}>{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" value={p.amount} onChange={(e) => setPart(i, { amount: e.target.value })} />}</Field>
              {parts.length > 1 ? (
                <Button type="button" kind="ghost" className="btn-sm" onClick={() => setParts((ps) => ps.filter((_, j) => j !== i))} aria-label={`Remove part ${i + 1}`}>
                  Remove
                </Button>
              ) : null}
            </div>
          ))}
          <Field label="Last part" hint={left > 0 ? `What's left: ${usd(left)}` : "What's left after the parts above."}>{(id, d) => <input id={id} aria-describedby={d} className="input" maxLength={120} value={lastPart} onChange={(e) => setLastPart(e.target.value)} />}</Field>
          {parts.length < 5 ? (
            <div className="row">
              <Button type="button" kind="soft" className="btn-sm" onClick={() => setParts((ps) => [...ps, { label: "", amount: "" }])}>
                Add a part
              </Button>
            </div>
          ) : null}
        </fieldset>
      ) : null}

      <div className="row">
        {once ? <Field label="Invoice number" hint="Optional. Comes back with the payment.">{(id, d) => <input id={id} aria-describedby={d} className="input" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} />}</Field> : null}
        {once && split ? null : <Field label="Ends on" hint="Optional. After this day it no longer opens.">{(id, d) => <input id={id} aria-describedby={d} className="input" type="date" value={ends} onChange={(e) => setEnds(e.target.value)} />}</Field>}
        {!once ? <Field label="Stop after this many payments" hint="Optional. For limited stock or tickets.">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} />}</Field> : null}
      </div>
      {once ? <Field label="Email it to" hint="Optional. We send the link from Recievr, with your business name and website.">{(id, d) => <input id={id} aria-describedby={d} className="input" type="email" autoComplete="off" maxLength={254} value={sendTo} onChange={(e) => setSendTo(e.target.value)} />}</Field> : null}
      {once && sendTo.trim() ? <Field label="Due by" hint="Optional. We remind them 3 days before, on the day, then 3, 7 and 14 days after, and stop as soon as it's paid.">{(id, d) => <input id={id} aria-describedby={d} className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} />}</Field> : null}

      <Problem error={error} />
      <div className="row">
        <Button kind="ink" type="submit" busy={busy}>
          {once ? (sendTo.trim() ? "Make and email invoice" : "Make invoice") : selling ? "Make sale page" : "Make link"}
        </Button>
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

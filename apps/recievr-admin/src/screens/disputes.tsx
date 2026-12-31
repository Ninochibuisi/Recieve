import { useState } from "react";
import { api, ApiError, type Dispute } from "../api";
import { Address, ago, Button, CopyButton, Dialog, Empty, Field, money, useLoad, useStepUp, useToast, when } from "../ui";

/** Local money from its smallest unit, with as many decimals as that currency has. */
function local(amount: string, currency: string): string {
  const f = new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "code" });
  const digits = f.resolvedOptions().maximumFractionDigits ?? 2;
  const s = amount.padStart(digits + 1, "0");
  return f.format((digits ? `${s.slice(0, -digits)}.${s.slice(-digits)}` : s) as unknown as number);
}

const TITLE: Record<Dispute["kind"], string> = {
  other_account: "Paid from someone else's account",
  unclear: "The money that arrived doesn't clearly match",
  unconfirmed: "The customer says they paid. The partner hasn't confirmed",
};

/** Local payments a person has to settle. Bank messages are shown as plain text, never as markup. */
export function Disputes() {
  const { data, error, reload } = useLoad(() => api.disputes());
  const [deciding, setDeciding] = useState<Dispute | null>(null);
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <p className="eyebrow">Local payments</p>
          <h1 className="h1">Disputes</h1>
          <p className="muted">The dollars stay locked until someone decides.</p>
        </div>
      </header>
      {!data.length ? <Empty title="Nothing to settle">Payments that don't match, or that a partner hasn't confirmed, land here.</Empty> : null}
      {data.map((d) => (
        <Case key={d.id} d={d} onDecide={() => setDeciding(d)} />
      ))}
      {deciding ? <Decide d={deciding} onClose={() => setDeciding(null)} reload={reload} /> : null}
    </div>
  );
}

function Case({ d, onDecide }: { d: Dispute; onDecide: () => void }) {
  const waiting = d.held && !d.canDecide;
  return (
    <section className="panel" aria-label={`${TITLE[d.kind]}, ${money(d.cents)}`}>
      <div className="panel-head">
        <h2 className="h2">{TITLE[d.kind]}</h2>
        <span className="muted small">{ago(d.openedAt)}</span>
      </div>
      <div className="versus">
        <div className="side">
          <span className="label">Agreed</span>
          <p className="side-value num">{local(d.amount, d.currency)}</p>
          <p className="small">{d.buyer}</p>
          <p className="small muted">Code {d.code}</p>
        </div>
        {d.arrived ? (
          <div className="side">
            <span className="label">Arrived</span>
            <p className="side-value num">{local(d.arrived.amount, d.arrived.currency)}</p>
            <p className="small">{d.arrived.sender}</p>
            <p className="small muted">{d.arrived.text || "No message"}</p>
          </div>
        ) : (
          <div className="side empty-side">
            <p className="strong">Nothing seen arriving</p>
            <p className="small muted">{d.claimedAt ? `Customer says they sent it ${ago(d.claimedAt)}` : ""}</p>
          </div>
        )}
      </div>
      {d.checks ? (
        <ul className="marks">
          <Mark ok={d.checks.amount} yes="Full amount" no="Wrong amount" />
          <Mark ok={d.checks.name === "yes" ? true : d.checks.name === "no" ? false : null} yes="Same name" no="Different name" unsure="Name unclear" />
          <Mark ok={d.checks.code || null} yes="Code matches" no="" unsure="No code" />
          <Mark ok={d.arrived?.source === "bank" || null} yes="Seen by the bank" no="" unsure="Typed in by the partner" />
        </ul>
      ) : null}
      <dl className="facts gap-top">
        <dt>Held</dt>
        <dd>{d.held ? money(d.cents) : "Can't be confirmed right now. Look again in a minute."}</dd>
        {d.shop ? (
          <>
            <dt>For</dt>
            <dd>
              <a href={`#/projects/${d.shop.id}/payments`}>{d.shop.name}</a> · {d.shop.reference}
            </dd>
          </>
        ) : null}
        {d.partner ? (
          <>
            <dt>Partner</dt>
            <dd>
              {d.partner.name} · {d.partner.done.toLocaleString("en-US")} completed, {d.partner.missed} slow, {d.partner.lost} decided against
            </dd>
          </>
        ) : null}
        <dt>Paid into</dt>
        <dd>
          {d.account.bank} {d.account.number}, {d.account.holder}
        </dd>
        {d.returnsAt ? (
          <>
            <dt>Decide by</dt>
            <dd>{when(d.returnsAt)}, or the dollars go back to the partner</dd>
          </>
        ) : null}
      </dl>
      <details className="gap-top">
        <summary className="small">What happened, step by step</summary>
        <ul className="list">
          {d.history.map((h, i) => (
            <li key={i} className="small">
              <span className="muted">{when(h.at)}</span> {h.what}
            </li>
          ))}
        </ul>
      </details>
      {d.decision && d.call ? (
        <div className="notice tone-warn gap-top">
          <p className="strong">
            Decided: {d.decision.to === "shop" ? "pay the shop" : "return the dollars to the partner"}. Nothing has moved yet.
          </p>
          <p className="small">Now approve it in the group wallet. Send no money with it.</p>
          <p className="label gap-top">Contract, on {d.call.chain}</p>
          <Address value={d.call.to} />
          <p className="label gap-top">Data</p>
          <p className="mono small break">{d.call.data}</p>
          <div className="row gap-top">
            <CopyButton value={d.call.to} label="Copy contract" />
            <CopyButton value={d.call.data} label="Copy data" />
          </div>
        </div>
      ) : null}
      <div className="row end gap-top">
        {waiting ? <span className="muted small grow">The partner can still answer until {when(d.decideFrom as string)}</span> : null}
        <Button kind={d.decision ? "soft" : "black"} disabled={!d.held || (waiting && !d.canConfirm)} onClick={onDecide}>
          {d.decision ? "Change the decision" : "Decide"}
        </Button>
      </div>
    </section>
  );
}

function Mark({ ok, yes, no, unsure = "" }: { ok: boolean | null; yes: string; no: string; unsure?: string }) {
  return (
    <li>
      <span className={`badge tone-${ok ? "ok" : ok === null ? "warn" : "bad"}`}>{ok ? yes : ok === null ? unsure : no}</span>
    </li>
  );
}

type To = "shop" | "partner" | "confirm";
function Decide({ d, onClose, reload }: { d: Dispute; onClose: () => void; reload: () => Promise<void> }) {
  const toast = useToast();
  const stepUp = useStepUp();
  const [to, setTo] = useState<To | null>(null);
  const [why, setWhy] = useState("");
  const choices: { to: To; title: string; detail: string }[] = [
    ...(d.canConfirm ? [{ to: "confirm" as const, title: "It's fine. Ask the partner to confirm", detail: "The shop is paid once they do. No penalty." }] : []),
    ...(!d.canDecide
      ? []
      : [
          { to: "shop" as const, title: "The customer paid. Pay the shop", detail: `The partner also loses a ${money(d.penaltyCents)} penalty. Choose this only if they kept the money.` },
          { to: "partner" as const, title: "Return the dollars to the partner", detail: "The shop isn't paid. First make sure any money that arrived was sent back." },
        ]),
  ];
  const TITLES = { confirm: "Ask the partner to confirm", shop: "Pay the shop", partner: "Return the dollars" };
  return (
    <Dialog title={`Decide on ${money(d.cents)}`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!to) return;
          onClose();
          stepUp({
            title: TITLES[to],
            confirm: "Confirm",
            danger: to !== "confirm",
            run: async (proof) => {
              try {
                await api.decideDispute(d.id, to, why.trim(), proof);
              } catch (err) {
                await reload();
                throw err instanceof ApiError ? err : new ApiError(0, "ERROR", "Couldn't save the decision.");
              }
              toast(to === "confirm" ? "The partner has been asked." : "Decision saved. Approve it in the group wallet.");
              await reload();
            },
          });
        }}
      >
        <fieldset className="choices">
          <legend className="label">Your decision</legend>
          {choices.map((c) => (
            <label key={c.to} className="choice">
              <input type="radio" name="to" checked={to === c.to} onChange={() => setTo(c.to)} />
              <span>
                <span className="strong">{c.title}</span>
                <span className="block small muted">{c.detail}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <Field label="Why" hint="Kept with the payment. Say what you checked.">
          {(id, by) => <textarea id={id} aria-describedby={by} className="input" rows={3} maxLength={600} value={why} onChange={(e) => setWhy(e.target.value)} />}
        </Field>
        <div className="row end">
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="black" disabled={!to || why.trim().length < 10}>
            Continue
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

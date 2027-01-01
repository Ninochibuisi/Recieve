import { useState } from "react";
import { api, ApiError, type HeldOrder } from "../api";
import { Address, ago, Button, CopyButton, Dialog, Field, money, useStepUp, useToast, when } from "../ui";

/** What the group wallet has to approve. Nothing of ours can send it. */
export function GroupCall({ what, call }: { what: string; call: { chain: string; to: string; data: string } }) {
  return (
    <div className="notice tone-warn gap-top">
      <p className="strong">Decided: {what}. Nothing has moved yet.</p>
      <p className="small">Now approve it in the group wallet. Send no money with it.</p>
      <p className="label gap-top">Contract, on {call.chain}</p>
      <Address value={call.to} />
      <p className="label gap-top">Data</p>
      <p className="mono small break">{call.data}</p>
      <div className="row gap-top">
        <CopyButton value={call.to} label="Copy contract" />
        <CopyButton value={call.data} label="Copy data" />
      </div>
    </div>
  );
}

const split = (h: HeldOrder, bps: number) => `${money(Math.round((h.amountCents * bps) / 10_000))} to the shop, ${money(h.amountCents - Math.round((h.amountCents * bps) / 10_000))} back to the buyer`;

/** An order its buyer says is wrong: what each side wrote, side by side. Their words are text, never markup. */
export function HeldCase({ h, reload }: { h: HeldOrder; reload: () => Promise<void> }) {
  const toast = useToast();
  const stepUp = useStepUp();
  const [open, setOpen] = useState(false);
  const [percent, setPercent] = useState<number | null>(null);
  const [why, setWhy] = useState("");
  const side = (from: "buyer" | "shop") => h.notes.filter((n) => n.from === from);
  return (
    <section className="panel" aria-label={`The buyer says something is wrong, ${money(h.amountCents)}`}>
      <div className="panel-head">
        <h2 className="h2">The buyer says something is wrong</h2>
        <span className="muted small">{ago(h.openedAt)}</span>
      </div>
      <div className="versus">
        {(["buyer", "shop"] as const).map((who) => (
          <div key={who} className={`party ${side(who).length ? "" : "empty-side"}`}>
            <span className="label">{who === "buyer" ? "Buyer" : h.shop.name}</span>
            {side(who).length ? side(who).map((n, i) => <p key={i} className="small break">{n.text}</p>) : <p className="small muted">Nothing written yet</p>}
          </div>
        ))}
      </div>
      <dl className="facts gap-top">
        <dt>Held</dt>
        <dd>{money(h.amountCents)}</dd>
        <dt>For</dt>
        <dd>
          <a href={`#/projects/${h.shop.id}/payments`}>{h.shop.name}</a> · {h.shop.reference}
        </dd>
        <dt>Tracking</dt>
        <dd>{h.tracking ?? "None given"}</dd>
        <dt>Decide by</dt>
        <dd>{when(h.returnsAt)}, or it all goes back to the buyer</dd>
      </dl>
      {h.decision && h.call ? <GroupCall what={split(h, h.decision.toShopBps)} call={h.call} /> : null}
      <div className="row end gap-top">
        {h.canDecide ? null : <span className="muted small grow">They can still settle it themselves until {when(h.decideFrom)}</span>}
        <Button kind={h.decision ? "soft" : "black"} disabled={!h.canDecide} onClick={() => setOpen(true)}>
          {h.decision ? "Change the decision" : "Decide"}
        </Button>
      </div>
      {open ? (
        <Dialog title={`Decide on ${money(h.amountCents)}`} onClose={() => setOpen(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (percent === null) return;
              setOpen(false);
              stepUp({
                title: split(h, percent * 100),
                confirm: "Confirm",
                danger: true,
                run: async (proof) => {
                  try {
                    await api.decideHeld(h.id, percent * 100, why.trim(), proof);
                  } catch (err) {
                    await reload();
                    throw err instanceof ApiError ? err : new ApiError(0, "ERROR", "Couldn't save the decision.");
                  }
                  toast("Decision saved. Approve it in the group wallet.");
                  await reload();
                },
              });
            }}
          >
            <fieldset className="choices">
              <legend className="label">Your decision</legend>
              {[
                { p: 0, title: "Everything back to the buyer" },
                { p: 50, title: "Half each" },
                { p: 100, title: "Everything to the shop" },
              ].map((c) => (
                <label key={c.p} className="choice">
                  <input type="radio" name="split" checked={percent === c.p} onChange={() => setPercent(c.p)} />
                  <span>
                    <span className="strong">{c.title}</span>
                    <span className="block small muted">{split(h, c.p * 100)}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <Field label="Or the shop's share, in percent">
              {(id, by) => <input id={id} aria-describedby={by} className="input" type="number" inputMode="numeric" min={0} max={100} step={1} value={percent ?? ""} onChange={(e) => setPercent(e.target.value === "" ? null : Math.min(100, Math.max(0, Math.round(Number(e.target.value)))))} />}
            </Field>
            <Field label="Why" hint="Kept with the payment. Say what you checked.">
              {(id, by) => <textarea id={id} aria-describedby={by} className="input" rows={3} maxLength={600} value={why} onChange={(e) => setWhy(e.target.value)} />}
            </Field>
            <div className="row end">
              <Button type="button" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button kind="black" disabled={percent === null || why.trim().length < 10}>
                Continue
              </Button>
            </div>
          </form>
        </Dialog>
      ) : null}
    </section>
  );
}

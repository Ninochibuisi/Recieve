import { useCallback, useEffect, useState } from "react";
import { api, ApiError, cancelled, type CardSettings } from "./api";
import { Button, Field, Problem } from "./ui";

/** Taking cards in the business's own account with a card provider. The money goes straight there. */
export function CardAccounts({ org, project, canManage }: { org: string; project: string; canManage: boolean }) {
  const [v, setV] = useState<CardSettings | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => void api.cards(org, project).then((r) => setV(r.cards), () => undefined), [org, project]);
  useEffect(load, [load]);
  if (!v) return null;

  const run = async (what: string, fn: () => Promise<{ cards: CardSettings | null }>, failed: string) => {
    setBusy(what);
    setError(null);
    try {
      setV((await fn()).cards);
      setAdding(null);
      setKey("");
    } catch (e) {
      if (!cancelled(e)) setError(e instanceof ApiError ? e.message : failed);
    } finally {
      setBusy("");
    }
  };
  const on = v.providers.filter((p) => p.state !== "off");
  const off = v.providers.filter((p) => p.state === "off");
  const form = v.providers.find((p) => p.id === adding);
  const { paid, disputed, warn } = v.disputes;

  return (
    <div className="panel stack" data-testid="cards">
      <div>
        <h2 className="h2">Cards</h2>
        <p className="muted">Paid straight into your own card account. Recievr takes nothing and never sees a card number.</p>
      </div>
      {on.length ? (
        <ul className="rows">
          {on.map((p) => (
            <li key={p.id} className="row">
              <span className="grow">
                <strong>{p.name}</strong>
                <span className="small muted" style={{ display: "block" }}>{p.state === "broken" ? "The key stopped working. Add a new one." : on[0] === p ? "In use" : "Used when the first one isn't working"}</span>
              </span>
              {canManage ? (
                <>
                  {p.state === "broken" ? <Button kind="soft" className="btn-sm" onClick={() => (setAdding(p.id), setError(null))}>New key</Button> : null}
                  <Button kind="ghost" className="btn-sm" busy={busy === p.id} aria-label={`Remove ${p.name}`} onClick={() => void run(p.id, async () => api.removeCards(org, project, p.id, await api.proof()), "Couldn't remove it.")}>
                    Remove
                  </Button>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {paid ? (
        <p className={warn ? "notice tone-warn" : "small muted"}>
          {disputed === 0 ? `No disputes in the last 90 days, from ${paid} card ${paid === 1 ? "payment" : "payments"}.` : `${disputed} of ${paid} card payments in the last 90 days ${disputed === 1 ? "was" : "were"} disputed (${((disputed / paid) * 100).toFixed(1)}%).`}
          {warn ? " Card networks can stop a business at 1.5%. Refund unhappy buyers before they go to their bank." : ""}
        </p>
      ) : null}
      <Problem error={error} />
      {form ? (
        <form
          className="stack-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void run("add", async () => api.connectCards(org, project, form.id, key.trim(), await api.proof()), "Couldn't connect it.");
          }}
        >
          <Field label={`Your ${form.name} key`} hint={form.help}>
            {(id, d) => <input id={id} aria-describedby={d} className="input mono" type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} />}
          </Field>
          <div className="row">
            <Button kind="ink" type="submit" busy={busy === "add"} disabled={key.trim().length < 10}>
              Connect
            </Button>
            <Button kind="ghost" onClick={() => (setAdding(null), setKey(""), setError(null))}>
              Cancel
            </Button>
          </div>
        </form>
      ) : canManage && off.length ? (
        <div className="row">
          {off.map((p) => (
            <Button key={p.id} kind="soft" onClick={() => (setAdding(p.id), setError(null))}>
              Connect {p.name}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

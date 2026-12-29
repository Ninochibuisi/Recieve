import { useCallback, useEffect, useState } from "react";
import { api, ApiError, cancelled, type IncomeShare, type Project } from "./api";
import { Button, Field, Problem } from "./ui";

const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);

/** Read-only links to this project's monthly income, for a lender, landlord or accountant. */
export function IncomeRecords({ org, project }: { org: string; project: Project }) {
  const [shares, setShares] = useState<IncomeShare[] | null>(null);
  const [making, setMaking] = useState(false);
  const [label, setLabel] = useState("");
  const [months, setMonths] = useState("12");
  const [days, setDays] = useState("30");
  const [busy, setBusy] = useState("");
  const [copied, setCopied] = useState("");
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => void api.incomeShares(org, project.id).then((r) => setShares(r.shares), (e) => setError(errText(e, "Couldn't load shared records."))), [org, project.id]);
  useEffect(load, [load]);
  const run = async (what: string, fn: () => Promise<unknown>, failed: string) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
      setMaking(false);
      setLabel("");
      load();
    } catch (e) {
      setError(errText(e, failed));
    } finally {
      setBusy("");
    }
  };
  const copy = (s: IncomeShare) => void navigator.clipboard?.writeText(s.url).then(() => (setCopied(s.id), setTimeout(() => setCopied(""), 2000)));
  return (
    <div className="panel stack-sm" data-testid="income">
      <h2 className="h2">Income record</h2>
      <p className="muted">Show a lender, landlord or accountant what this project earns. They see monthly totals, how many payments and how many different wallets paid. They never see customers or orders.</p>
      {shares?.length ? (
        <ul className="rows">
          {shares.map((s) => (
            <li key={s.id} className="row between">
              <div className="grow">
                <p className="strong">{s.label}</p>
                <p className="muted small">
                  Last {s.months} months · ends {new Date(s.expiresAt).toLocaleDateString()}
                </p>
                <p className="mono break small">{s.url}</p>
              </div>
              <div className="row">
                <Button kind="soft" className="btn-sm" onClick={() => copy(s)}>
                  {copied === s.id ? "Copied" : "Copy link"}
                </Button>
                <Button kind="ghost" className="btn-sm" busy={busy === s.id} aria-label={`Turn off ${s.label}`} onClick={() => void run(s.id, () => api.unshareIncome(org, project.id, s.id), "Couldn't turn it off.")}>
                  Turn off
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : shares ? (
        <p className="empty-line">Nothing shared.</p>
      ) : null}
      <Problem error={error} />
      {making ? (
        <form
          className="stack-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void run("make", async () => api.shareIncome(org, project.id, { label: label.trim(), months: Number(months), days: Number(days) }, await api.proof()), "Couldn't make the link.");
          }}
        >
          <Field label="Who it's for" hint="Only you see this.">{(id, d) => <input id={id} aria-describedby={d} className="input" required maxLength={120} value={label} onChange={(e) => setLabel(e.target.value)} />}</Field>
          <Field label="How far back">
            {(id) => (
              <select id={id} className="input" value={months} onChange={(e) => setMonths(e.target.value)}>
                <option value="3">3 months</option>
                <option value="6">6 months</option>
                <option value="12">12 months</option>
              </select>
            )}
          </Field>
          <Field label="Link works for">
            {(id) => (
              <select id={id} className="input" value={days} onChange={(e) => setDays(e.target.value)}>
                <option value="7">7 days</option>
                <option value="30">30 days</option>
                <option value="90">90 days</option>
              </select>
            )}
          </Field>
          <div className="row">
            <Button kind="ink" type="submit" busy={busy === "make"} disabled={!label.trim()}>
              Make the link
            </Button>
            <Button kind="ghost" onClick={() => setMaking(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div>
          <Button kind="soft" onClick={() => setMaking(true)}>
            Share an income record
          </Button>
        </div>
      )}
    </div>
  );
}

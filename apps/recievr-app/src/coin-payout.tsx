import { useState } from "react";
import { api, ApiError, cancelled, type Project } from "./api";
import { Button, Field, Problem, when } from "./ui";

/**
 * Where Bitcoin payments are paid out, in Bitcoin. Customers are offered Bitcoin only once this is set and its
 * 24 hour hold has passed, so money never goes to an address someone just slipped in.
 */
export function CoinPayout({ org, project, canManage, onProject }: { org: string; project: Project; canManage: boolean; onProject: (p: Project) => void }) {
  const cur = project.coinPayouts?.bitcoin ?? null;
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const held = cur && new Date(cur.usableFrom).getTime() > Date.now();

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      onProject(await api.setCoinPayout(org, project.id, "bitcoin", address.trim(), await api.proof()));
      setEditing(false);
      setAddress("");
    } catch (e) {
      if (!cancelled(e)) setError(e instanceof ApiError ? e.message : "Couldn't save the address.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel" data-testid="coin-payout">
      <h2 className="h2">Bitcoin payouts</h2>
      <p className="muted">
        Add an address to accept Bitcoin, from $20.
      </p>
      {cur ? (
        <div className="stack-sm">
          <p className="mono break">{cur.address}</p>
          {held ? <p className="notice tone-warn">New addresses wait 24 hours. Starts {when(cur.usableFrom)}.</p> : <p className="small muted">In use. You get each payment less our fee and the network's.</p>}
        </div>
      ) : (
        <p className="empty-line">No Bitcoin address yet.</p>
      )}
      <Problem error={error} />
      {canManage ? (
        editing ? (
          <div className="stack-sm">
            <Field label="Your Bitcoin address" hint="Starts with bc1, 1 or 3. In use after 24 hours.">
              {(id, d) => <input id={id} aria-describedby={d} className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} autoComplete="off" spellCheck={false} placeholder="bc1q..." />}
            </Field>
            <div className="row">
              <Button kind="ink" busy={busy} disabled={address.trim().length < 14} onClick={() => void save()}>
                Save address
              </Button>
              <Button kind="ghost" onClick={() => (setEditing(false), setAddress(""), setError(null))}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <Button kind="soft" onClick={() => setEditing(true)}>
            {cur ? "Change address" : "Add a Bitcoin address"}
          </Button>
        )
      ) : null}
    </div>
  );
}

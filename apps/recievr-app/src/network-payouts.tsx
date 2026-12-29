import { useState } from "react";
import { api, ApiError, cancelled, type Project } from "./api";
import { Button, Field, Problem, when } from "./ui";

/**
 * Getting paid on more networks: money is paid out on the network it arrives on, so a network is offered to
 * customers only once the business has an address there. The main address is filled in, because an address in the
 * business's own wallet is the same on all of these; one from an exchange may not be, so nothing is picked for them.
 */
export function NetworkPayouts({ org, project, canManage, onProject }: { org: string; project: Project; canManage: boolean; onProject: (p: Project) => void }) {
  const all = project.networkPayouts ?? [];
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [address, setAddress] = useState(project.settlement.address);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Solana has its own kind of address, so it is never mixed with the others.
  const solana = all.find((n) => n.chain === "solana");
  const evm = all.filter((n) => n.chain !== "solana");
  const mainIsEvm = /^0x/i.test(project.settlement.address);
  const [solOpen, setSolOpen] = useState(false);
  const [solAddress, setSolAddress] = useState("");

  const run = async (what: string, fn: () => Promise<Project>, failed: string) => {
    setBusy(what);
    setError(null);
    try {
      onProject(await fn());
      setEditing(false);
      setSolOpen(false);
      setPicked([]);
    } catch (e) {
      if (!cancelled(e)) setError(e instanceof ApiError ? e.message : failed);
    } finally {
      setBusy("");
    }
  };
  if (!all.length) return null;
  const on = all.filter((n) => n.address);

  return (
    <div className="panel" data-testid="network-payouts">
      <h2 className="h2">Get paid on more networks</h2>
      <p className="muted">
        You're paid on the network your customer pays on. Your main one is {project.settlement.chainName}. Add others and customers can pick them, and a payment sent on the wrong one of these is matched for you{solana ? ", except on Solana" : ""}.
      </p>
      {on.length ? (
        <ul className="rows">
          {on.map((n) => (
            <li key={n.chain} className="row">
              <span className="grow">
                <strong>{n.chainName}</strong> <span className="muted small">{n.symbol}</span>
                <span className="mono break small" style={{ display: "block" }}>{n.address}</span>
                {n.usableFrom && new Date(n.usableFrom).getTime() > Date.now() ? <span className="small muted">New addresses wait 24 hours. Offered to customers from {when(n.usableFrom)}.</span> : null}
              </span>
              {canManage ? (
                <Button kind="ghost" className="btn-sm" busy={busy === n.chain} aria-label={`Remove ${n.chainName}`} onClick={() => void run(n.chain, async () => api.removeNetworkPayout(org, project.id, n.chain, await api.proof()), "Couldn't remove it.")}>
                  Remove
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty-line">Customers can pay on {project.settlement.chainName} only.</p>
      )}
      <Problem error={error} />
      <div className="row">
      {canManage && solana && !editing ? (
        solOpen ? (
          <form
            className="stack-sm"
            onSubmit={(e) => {
              e.preventDefault();
              void run("solana", async () => api.setNetworkPayouts(org, project.id, ["solana"], solAddress.trim(), await api.proof()), "Couldn't save the address.");
            }}
          >
            <Field label="Your Solana address" hint={`From a wallet you already use, like Phantom or Solflare. You're paid in ${solana.symbol}, straight from each payment. We check the wallet exists, but only you can check it's yours: compare every character.`}>
              {(id, d) => <input id={id} aria-describedby={d} className="input mono" value={solAddress} onChange={(e) => setSolAddress(e.target.value)} autoComplete="off" spellCheck={false} />}
            </Field>
            <div className="row">
              <Button kind="ink" type="submit" busy={busy === "solana"} disabled={!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(solAddress.trim())}>
                Save Solana address
              </Button>
              <Button kind="ghost" onClick={() => (setSolOpen(false), setError(null))}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <Button kind="soft" onClick={() => (setSolAddress(""), setSolOpen(true), setError(null))}>
            {solana.address ? "Change Solana address" : "Add Solana"}
          </Button>
        )
      ) : null}
      {canManage && evm.length && !solOpen ? (
        editing ? (
          <form
            className="stack-sm"
            onSubmit={(e) => {
              e.preventDefault();
              void run("save", async () => api.setNetworkPayouts(org, project.id, picked, address.trim(), await api.proof()), "Couldn't save the address.");
            }}
          >
            <Field label="Your address on these networks" hint="An address from your own wallet, like MetaMask or Trust Wallet, works on all of them. If it's from an exchange, pick only networks that exchange says it takes this coin on.">
              {(id, d) => <input id={id} aria-describedby={d} className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} autoComplete="off" spellCheck={false} placeholder="0x..." />}
            </Field>
            <fieldset className="stack-sm">
              <legend className="muted small">Networks</legend>
              <div className="checks-inline">
                {evm.map((n) => (
                  <label key={n.chain} className="check">
                    <input type="checkbox" checked={picked.includes(n.chain)} onChange={() => setPicked((p) => (p.includes(n.chain) ? p.filter((x) => x !== n.chain) : [...p, n.chain]))} />
                    <span>
                      {n.chainName} ({n.symbol})
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="row">
              <Button kind="ink" type="submit" busy={busy === "save"} disabled={!picked.length || !/^0x[0-9a-fA-F]{40}$/.test(address.trim())}>
                Save networks
              </Button>
              <Button kind="ghost" onClick={() => (setEditing(false), setPicked([]), setError(null))}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <Button kind="soft" onClick={() => (setAddress(mainIsEvm ? project.settlement.address : ""), setEditing(true))}>
            {on.some((n) => n.chain !== "solana") ? "Add or change networks" : "Add networks"}
          </Button>
        )
      ) : null}
      </div>
    </div>
  );
}

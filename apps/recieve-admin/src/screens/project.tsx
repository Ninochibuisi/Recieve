import { useState } from "react";
import { api, ApiError, type Detail } from "../api";
import { Address, Badge, Button, CopyButton, Dialog, Empty, Field, SecretReveal, ago, money, units, useLoad, useStepUp, useToast, when } from "../ui";

const TABS = [
  { id: "payments", label: "Payments" },
  { id: "payouts", label: "Payouts" },
  { id: "webhooks", label: "Webhooks" },
  { id: "settings", label: "Settings" },
];

export function ProjectDetail({ id, tab }: { id: string; tab: string }) {
  const { data, error, reload } = useLoad(() => api.project(id), [id]);
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
  const p = data.project;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <a className="back" href="#/projects">
            Projects
          </a>
          <h1 className="h1">
            {p.name} <Badge state={p.paused ? "paused" : "live"} />
          </h1>
          <p className="muted">
            {p.domain} · settles {p.settlement.symbol} on {p.settlement.chainName}
          </p>
        </div>
      </header>
      {p.paused ? <div className="notice tone-warn">This project is paused. New checkouts are refused; payments already under way still complete.</div> : null}
      <nav className="tabs" aria-label="Project">
        {TABS.map((t) => (
          <a key={t.id} href={`#/projects/${id}/${t.id}`} className={tab === t.id ? "on" : undefined} aria-current={tab === t.id ? "page" : undefined}>
            {t.label}
            {t.id === "payouts" && data.payouts.some((x) => x.status === "pending_approval") ? <span className="count">{data.payouts.filter((x) => x.status === "pending_approval").length}</span> : null}
            {t.id === "webhooks" && data.deliveries.some((x) => x.status === "dead") ? <span className="count bad">!</span> : null}
          </a>
        ))}
      </nav>
      {tab === "payouts" ? <Payouts d={data} reload={reload} /> : tab === "webhooks" ? <Webhooks d={data} reload={reload} /> : tab === "settings" ? <Settings d={data} reload={reload} /> : <Payments d={data} />}
    </div>
  );
}

function Payments({ d }: { d: Detail }) {
  if (d.sessions.length === 0)
    return (
      <section className="panel">
        <Empty title="No checkouts yet.">Once the project's server starts a checkout, it shows up here.</Empty>
      </section>
    );
  return (
    <section className="panel flush">
      <table className="table">
        <thead>
          <tr>
            <th>Reference</th>
            <th className="num-col">Amount</th>
            <th>Status</th>
            <th className="hide-sm">Paid with</th>
            <th className="hide-sm">Started</th>
          </tr>
        </thead>
        <tbody>
          {d.sessions.map((s) => (
            <tr key={s.id}>
              <td>
                <span className="strong">{s.reference}</span>
                <span className="muted small mono block">{s.id}</span>
              </td>
              <td className="num-col num strong">{money(s.amountCents)}</td>
              <td>
                <Badge state={s.state} />
              </td>
              <td className="hide-sm">{s.paidWith ? `${s.paidWith.symbol} on ${s.paidWith.chain}` : <span className="muted">not chosen</span>}</td>
              <td className="hide-sm muted nowrap" title={when(s.createdAt)}>
                {ago(s.createdAt)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Payouts({ d, reload }: { d: Detail; reload: () => void }) {
  const stepUp = useStepUp();
  const toast = useToast();
  const [approving, setApproving] = useState<string | null>(null);
  return (
    <>
      <section className="stats">
        {d.balances.length === 0 ? (
          <div className="stat">
            <span className="label">Payout balance</span>
            <span className="stat-value num">$0.00</span>
            <span className="muted small">Fund it by sending to the project's top-up address.</span>
          </div>
        ) : (
          d.balances.map((b) => (
            <div className="stat" key={`${b.chain}${b.token}`}>
              <span className="label">
                {b.symbol} on {b.chain}
              </span>
              <span className="stat-value num">{units(b.available)}</span>
              {b.reserved !== "0" ? <span className="muted small num">{units(b.reserved)} reserved for payouts in flight</span> : null}
            </div>
          ))
        )}
      </section>
      <section className="panel flush">
        <div className="panel-head pad">
          <h2 className="h2">Payouts</h2>
          {!d.approvalKeySet ? <span className="muted small">No approval key yet: large payouts can't be approved. Issue one in Settings.</span> : null}
        </div>
        {d.payouts.length === 0 ? (
          <Empty title="No payouts yet." />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Reference</th>
                <th className="num-col">Amount</th>
                <th>Status</th>
                <th className="hide-sm">To</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d.payouts.map((p) => (
                <tr key={p.id}>
                  <td>
                    <span className="strong">{p.reference}</span>
                    <span className="muted small block">{ago(p.createdAt)}</span>
                  </td>
                  <td className="num-col num strong">{money(p.amountCents)}</td>
                  <td>
                    <Badge state={p.status} />
                    {p.failure ? <span className="small text-bad block">{p.failure}</span> : null}
                  </td>
                  <td className="hide-sm">
                    <Address value={p.to} short />
                  </td>
                  <td className="actions">
                    {p.status === "pending_approval" ? (
                      <Button kind="black" className="btn-sm" onClick={() => setApproving(p.id)}>
                        Approve
                      </Button>
                    ) : null}
                    {p.status === "pending_approval" || (p.status === "queued" && !p.txHash) ? (
                      <Button
                        className="btn-sm"
                        onClick={() =>
                          stepUp({
                            title: "Cancel this payout",
                            detail: <p>{money(p.amountCents)} goes back to the payout balance.</p>,
                            confirm: "Cancel payout",
                            danger: true,
                            run: async (proof) => {
                              await api.cancelPayout(d.project.id, p.id, proof);
                              toast("Payout cancelled. The amount is back in the balance.");
                              reload();
                            },
                          })
                        }
                      >
                        Cancel
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="panel">
        <div className="panel-head">
          <h2 className="h2">Payout destinations</h2>
        </div>
        {d.destinations.length === 0 ? (
          <Empty title="None yet.">The project's server adds destinations through the API. Each can be paid 24 hours after it's added.</Empty>
        ) : (
          <ul className="list">
            {d.destinations.map((x) => (
              <li key={x.id} className="list-row static">
                <span className="grow">
                  <span className="strong">{x.label ?? "Destination"}</span>
                  <span className="muted small">
                    {" "}
                    · {x.symbol} on {x.chain}
                  </span>
                  <span className="block">
                    <Address value={x.address} short />
                  </span>
                </span>
                <span className="muted small">{new Date(x.usableFrom).getTime() > Date.now() ? `usable ${ago(x.usableFrom)}` : "usable"}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {approving ? <ApproveDialog projectId={d.project.id} payoutId={approving} close={() => setApproving(null)} done={reload} /> : null}
    </>
  );
}

function ApproveDialog({ projectId, payoutId, close, done }: { projectId: string; payoutId: string; close: () => void; done: () => void }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  return (
    <Dialog title="Approve payout" onClose={busy ? undefined : close}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.approvePayout(projectId, payoutId, key.trim());
            toast("Approved. It's queued to send.");
            done();
            close();
          } catch (err) {
            setError(err instanceof ApiError ? err.message : "Couldn't approve.");
            setBusy(false);
          }
        }}
      >
        <p className="muted">Large payouts need the project's approval key, kept apart from its API key. Paste it here.</p>
        <Field label="Approval key" error={error}>
          {(id, dd) => <input id={id} aria-describedby={dd} className="input mono" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />}
        </Field>
        <div className="row end">
          <Button type="button" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button kind="black" busy={busy} disabled={!key.trim()}>
            Approve
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Webhooks({ d, reload }: { d: Detail; reload: () => void }) {
  const toast = useToast();
  if (d.deliveries.length === 0)
    return (
      <section className="panel">
        <Empty title="No updates sent yet.">
          Payment updates go to <span className="mono">{d.project.webhookUrl}</span>.
        </Empty>
      </section>
    );
  return (
    <section className="panel flush">
      <div className="panel-head pad">
        <span className="muted small">
          Sent to <span className="mono">{d.project.webhookUrl}</span>. Failed updates retry on their own, for up to three days.
        </span>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Update</th>
            <th>Status</th>
            <th className="hide-sm">Tries</th>
            <th className="hide-sm">Sent</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {d.deliveries.map((o) => (
            <tr key={o.id}>
              <td>
                <span className="strong">{o.type.replace(/^checkout\.session\./, "payment ").replace(/[._]/g, " ")}</span>
                {o.lastError && o.status !== "delivered" ? <span className="small text-bad block">{o.lastError}</span> : null}
              </td>
              <td>
                <Badge state={o.status} />
              </td>
              <td className="hide-sm num">{o.attempts}</td>
              <td className="hide-sm muted nowrap">{ago(o.created * 1000)}</td>
              <td className="actions">
                <Button
                  className="btn-sm"
                  onClick={async () => {
                    try {
                      await api.redeliver(d.project.id, o.id);
                      toast("Sending it again now.");
                      reload();
                    } catch (e) {
                      toast(e instanceof ApiError ? e.message : "Couldn't resend.", "bad");
                    }
                  }}
                >
                  Send again
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Settings({ d, reload }: { d: Detail; reload: () => void }) {
  const p = d.project;
  const stepUp = useStepUp();
  const toast = useToast();
  const [reveal, setReveal] = useState<{ title: string; intro: string; label: string; value: string; where: string } | null>(null);
  const [name, setName] = useState(p.name);
  const [hook, setHook] = useState(p.webhookUrl);
  const [origins, setOrigins] = useState(p.allowedOrigins.join("\n"));
  const [address, setAddress] = useState("");
  const [keyLabel, setKeyLabel] = useState("");
  const [keyScopes, setKeyScopes] = useState<string[]>(["sessions:write"]);
  const referrals = useLoad(() => api.referrals(p.id), [p.id]);
  const changed = name !== p.name || hook !== p.webhookUrl || origins.split(/[\s,]+/).filter(Boolean).join(",") !== p.allowedOrigins.join(",");
  const pending = new Date(p.settlement.usableFrom).getTime() > Date.now();
  const opts = useLoad(() => api.options());
  const base = opts.data?.publicUrl ?? "https://your-recieve-server";

  return (
    <>
      <section className="panel stack">
        <h2 className="h2">Connect the project</h2>
        <p className="muted">Set these in the project's server settings, then use the server library to start checkouts. The full guide is in the repository, under docs, recieve-integrate.</p>
        <pre className="snippet mono">{`RECIEVE_URL=${base}\nRECIEVE_API_KEY=rcsk_…_${p.keyId}_…\nRECIEVE_WEBHOOK_SECRET=whsec_…`}</pre>
        <div className="row">
          <CopyButton value={`RECIEVE_URL=${base}\nRECIEVE_API_KEY=\nRECIEVE_WEBHOOK_SECRET=\n`} label="Copy template" />
        </div>
      </section>

      <section className="panel stack">
        <h2 className="h2">Details</h2>
        <div className="grid2">
          <Field label="Name">{(id) => <input id={id} className="input" value={name} onChange={(e) => setName(e.target.value)} />}</Field>
          <Field label="Domain" hint="Fixed: it's how customers recognise who they pay.">{(id) => <input id={id} className="input" value={p.domain} disabled />}</Field>
        </div>
        <Field label="Webhook address">{(id) => <input id={id} className="input" value={hook} onChange={(e) => setHook(e.target.value)} spellCheck={false} />}</Field>
        <Field label="Sites allowed to show the checkout" hint="One per line.">
          {(id) => <textarea id={id} className="input" rows={2} value={origins} onChange={(e) => setOrigins(e.target.value)} spellCheck={false} />}
        </Field>
        <div className="row end">
          <Button
            kind="black"
            disabled={!changed}
            onClick={() =>
              stepUp({
                title: "Save changes",
                confirm: "Save",
                run: async (proof) => {
                  await api.update(p.id, { name, webhookUrl: hook, allowedOrigins: origins.split(/[\s,]+/).filter(Boolean) }, proof);
                  toast("Saved.");
                  reload();
                },
              })
            }
          >
            Save changes
          </Button>
        </div>
      </section>

      <section className="panel stack">
        <h2 className="h2">Settlement</h2>
        <dl className="facts">
          <dt>Receive as</dt>
          <dd>
            {p.settlement.symbol} on {p.settlement.chainName}
          </dd>
          <dt>Sent to</dt>
          <dd>{p.freshAddresses ? "A fresh address of yours for every payment" : <Address value={p.settlement.address} />}</dd>
          {pending ? (
            <>
              <dt>Used from</dt>
              <dd>
                {when(p.settlement.usableFrom)} <span className="muted">({ago(p.settlement.usableFrom)})</span>
              </dd>
            </>
          ) : null}
        </dl>
        {!p.freshAddresses ? (
          <>
            <Field label="Change the settlement address" hint="Paste it from your wallet. It's used 24 hours after the change.">
              {(id) => <input id={id} className="input mono" value={address} onChange={(e) => setAddress(e.target.value.trim())} placeholder="0x…" spellCheck={false} autoComplete="off" />}
            </Field>
            <div className="row end">
              <Button
                disabled={!address}
                onClick={() =>
                  stepUp({
                    title: "Change where money goes",
                    detail: (
                      <div className="stack">
                        <div className="addr-check">
                          <span className="label">New address</span>
                          <Address value={address} />
                        </div>
                        <p className="muted small">Check the highlighted start and end against your wallet. It's used from 24 hours after this change.</p>
                      </div>
                    ),
                    confirm: "Change address",
                    danger: true,
                    run: async (proof) => {
                      await api.settlement(p.id, address, proof);
                      setAddress("");
                      toast("Address changed. It's used from 24 hours from now.");
                      reload();
                    },
                  })
                }
              >
                Change address
              </Button>
            </div>
          </>
        ) : null}
      </section>

      <section className="panel stack">
        <h2 className="h2">Keys</h2>
        <ul className="list">
          <li className="list-row static">
            <span className="grow">
              <span className="strong">API key</span>
              <span className="muted small block">
                Ends in <span className="mono">…{p.keyId}</span>. Replacing it stops the old one immediately.
              </span>
            </span>
            <Button
              className="btn-sm"
              onClick={() =>
                stepUp({
                  title: "Replace the API key",
                  detail: <p>The current key stops working at once. Update the project's server right after.</p>,
                  confirm: "Replace key",
                  danger: true,
                  run: async (proof) => {
                    const r = await api.rotateKey(p.id, proof);
                    setReveal({ title: "New API key", intro: "The old key no longer works. Put this one in the project's server settings now.", label: "API key", value: r.apiKey, where: "RECIEVE_API_KEY on the project's server." });
                    reload();
                  },
                })
              }
            >
              Replace
            </Button>
          </li>
          <li className="list-row static">
            <span className="grow">
              <span className="strong">Webhook secret</span>
              <span className="muted small block">The previous secret keeps working until the next replacement, so no updates are lost.</span>
            </span>
            <Button
              className="btn-sm"
              onClick={() =>
                stepUp({
                  title: "Replace the webhook secret",
                  confirm: "Replace secret",
                  run: async (proof) => {
                    const r = await api.rotateWebhookSecret(p.id, proof);
                    setReveal({ title: "New webhook secret", intro: "Updates are signed with this from now on. Add it to the project's server; keep the old one there too until it's updated.", label: "Webhook secret", value: r.webhookSecret, where: "RECIEVE_WEBHOOK_SECRET on the project's server." });
                    reload();
                  },
                })
              }
            >
              Replace
            </Button>
          </li>
          <li className="list-row static">
            <span className="grow">
              <span className="strong">Payout approval key</span>
              <span className="muted small block">{d.approvalKeySet ? "Set. Issuing a new one replaces it." : "Not set. Large payouts can't be approved without it."} Keep it away from the API key.</span>
            </span>
            <Button
              className="btn-sm"
              onClick={() =>
                stepUp({
                  title: d.approvalKeySet ? "Replace the approval key" : "Issue an approval key",
                  confirm: "Issue key",
                  run: async (proof) => {
                    const r = await api.approvalKey(p.id, proof);
                    setReveal({ title: "Approval key", intro: "Large payouts wait until approved with this key. Keep it with a person or a separate secret store, never next to the API key.", label: "Approval key", value: r.approvalKey, where: "Needed to approve large payouts here or through the API." });
                    reload();
                  },
                })
              }
            >
              {d.approvalKeySet ? "Replace" : "Issue"}
            </Button>
          </li>
        </ul>
      </section>

      <section className="panel stack">
        <h2 className="h2">Restricted keys</h2>
        <p className="muted small">Give a system only what it needs. A storefront that just starts checkouts should hold a key that can do nothing else, so a leak there can't read orders or move money.</p>
        <ul className="list">
          {(p.restrictedKeys ?? []).filter((k) => !k.revoked).map((k) => (
            <li key={k.keyId} className="list-row static">
              <span className="grow">
                <span className="strong">{k.label}</span>
                <span className="muted small block">
                  <span className="mono">{k.keyId}</span> · {k.scopes.join(", ")}
                </span>
              </span>
              <Button
                className="btn-sm"
                onClick={() =>
                  stepUp({
                    title: `Revoke "${k.label}"`,
                    detail: <p>It stops working at once.</p>,
                    confirm: "Revoke",
                    danger: true,
                    run: async (proof) => {
                      await api.revokeRestrictedKey(p.id, k.keyId, proof);
                      reload();
                    },
                  })
                }
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
        <Field label="Label">
          {(id, d) => <input id={id} aria-describedby={d} value={keyLabel} maxLength={60} onChange={(e) => setKeyLabel(e.target.value)} placeholder="Storefront" />}
        </Field>
        <div className="row wrap">
          {[
            ["sessions:write", "Start checkouts"],
            ["sessions:read", "Read checkouts"],
            ["payouts:read", "See payouts and balance"],
            ["payouts:write", "Create payouts"],
          ].map(([scope, text]) => (
            <label key={scope} className="row small">
              <input type="checkbox" checked={keyScopes.includes(scope!)} onChange={(e) => setKeyScopes((x) => (e.target.checked ? [...x, scope!] : x.filter((y) => y !== scope)))} />
              {text}
            </label>
          ))}
        </div>
        <div className="row end">
          <Button
            disabled={!keyLabel.trim() || keyScopes.length === 0}
            onClick={() =>
              stepUp({
                title: "Make a restricted key",
                detail: <p>{keyScopes.join(", ")}</p>,
                confirm: "Make key",
                run: async (proof) => {
                  const r = await api.restrictedKey(p.id, keyLabel.trim(), keyScopes, proof);
                  setReveal({ title: "Restricted key", intro: "Shown once. It can only do what you ticked.", label: keyLabel.trim(), value: r.key, where: "The system that needs it, in place of the main API key." });
                  setKeyLabel("");
                  reload();
                },
              })
            }
          >
            Make key
          </Button>
        </div>
      </section>

      <section className="panel stack">
        <h2 className="h2">Referrals</h2>
        {referrals.data ? (
          <>
            <p className="muted small">
              Code <span className="mono strong">{referrals.data.code}</span>. Shops that sign up with it earn this project {referrals.data.shareBps / 100}% of the fee on their settled payments for a year. Checkout footers link to the site with this code.
            </p>
            <p>
              Earned so far: <span className="strong">{money(referrals.data.earnedCents)}</span> from {referrals.data.projects.length} {referrals.data.projects.length === 1 ? "shop" : "shops"}
            </p>
          </>
        ) : (
          <p className="muted small">Loading…</p>
        )}
        <div className="row between">
          <p className="muted small">
            {p.receiptInvite ? "Receipts show a quiet line after payment: Paid with Recieve. Take crypto payments on your own site." : "Receipts don't show the invitation line."}
          </p>
          <Button
            kind="soft"
            onClick={() =>
              stepUp({
                title: p.receiptInvite ? "Hide the receipt line" : "Show the receipt line",
                confirm: p.receiptInvite ? "Hide" : "Show",
                run: async (proof) => {
                  await api.update(p.id, { receiptInvite: !p.receiptInvite }, proof);
                  toast(p.receiptInvite ? "Receipts won't show the line." : "Receipts will show the line.");
                  reload();
                },
              })
            }
          >
            {p.receiptInvite ? "Hide on receipts" : "Show on receipts"}
          </Button>
        </div>
      </section>

      <section className="panel stack danger-zone">
        <h2 className="h2">{p.paused ? "Resume project" : "Pause project"}</h2>
        <p className="muted">{p.paused ? "New checkouts will be accepted again." : "Refuses new checkouts at once, for example if the project's server is compromised. Payments already under way still complete."}</p>
        <div className="row end">
          <Button
            kind={p.paused ? "black" : "danger"}
            onClick={() =>
              stepUp({
                title: p.paused ? "Resume this project" : "Pause this project",
                confirm: p.paused ? "Resume" : "Pause",
                danger: !p.paused,
                run: async (proof) => {
                  await api.pause(p.id, !p.paused, proof);
                  toast(p.paused ? "Resumed." : "Paused. New checkouts are refused.");
                  reload();
                },
              })
            }
          >
            {p.paused ? "Resume project" : "Pause project"}
          </Button>
        </div>
      </section>

      {reveal ? <SecretReveal title={reveal.title} intro={reveal.intro} secrets={[{ label: reveal.label, value: reveal.value, where: reveal.where }]} onDone={() => setReveal(null)} /> : null}
    </>
  );
}

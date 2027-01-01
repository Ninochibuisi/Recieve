/** Projects: the list, and everything about one. */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, type ApiRequest, type Delivery, type OrgRef, type PaymentRow, type Project, type ProjectDetail } from "./api";
import { peek, useKept } from "./cache";
import { CardAccounts } from "./cards";
import { CoinPayout } from "./coin-payout";
import { Icon } from "./icons";
import { IncomeRecords } from "./income-records";
import { PaymentLinks } from "./links";
import { Rolling } from "./live";
import { store } from "./local";
import { NetworkPayouts } from "./network-payouts";
import { Blank, letters, Money, PayGhosts, PayList } from "./pay-list";
import { BillingPlans } from "./plans";
import { checkoutSample, LANG_NAMES, LANGS, verifySample, type Lang } from "./samples";
import { CASES, NewProjectFlow, SetupGuide } from "./setup";
import { Art, finish, short } from "./shop-card";
import { ShopProfile } from "./shop-profile";
import { live } from "./site";
import { Till } from "./till";
import { Button, CopyButton, Dialog, Field, Problem, Secret, when } from "./ui";
import { errText, may, PAID, PAYOUT_STATE, StateTag, tokens, usd } from "./words";

export function Projects({ org }: { org: OrgRef }) {
  const isLive = live();
  const locked = isLive && org.review === "declined";
  const kind = isLive ? "live" : "test";
  const { data: list, error, reload: load } = useKept<Project[]>(`projects:${org.id}`, () => api.projects(org.id), "Couldn't load projects.");
  const [adding, setAdding] = useState(() => location.hash.endsWith("?new"));
  const [shown, setShown] = useState<{ title: string; secrets: { label: string; value: string; where: string }[] } | null>(null);
  const canMake = may(org.role, "projects") && !locked;
  return (
    <section className="stack">
      <div className="page-head">
        <div>
          <h1 className="h1">Projects</h1>
          <p className="muted">{isLive ? "One per shop or app, each with its own keys." : "Test projects. No real money moves."}</p>
        </div>
        {canMake && list && list.length > 0 ? (
          <Button kind="ink" onClick={() => setAdding(true)}>
            New {kind} project
          </Button>
        ) : null}
      </div>
      <Problem error={error} />
      {list === null && !error ? <div className="shops" aria-busy="true"><span className="ghost pass shop" /><span className="ghost pass shop" /></div> : null}
      {locked ? (
        <div className="panel empty">
          <p className="h2">Live payments are paused</p>
          <p className="muted">Your business details need a change. See Business.</p>
          <a className="btn btn-ink" href="#/business">
            Open Business
          </a>
        </div>
      ) : list && list.length === 0 ? (
        <div className="panel">
          <Blank title={`Your first ${kind} project`} text={isLive ? "Name it and add your wallet." : "Name it and add a wallet. No real money moves."}>
          {canMake ? (
            <Button kind="ink" onClick={() => setAdding(true)}>
              Create a {kind} project
            </Button>
          ) : (
            <p className="muted small">Ask an owner, admin or developer to create one.</p>
          )}
          </Blank>
        </div>
      ) : null}
      {list && list.length > 0 ? (
        <ul className="shops">
          {list.map((p) => {
            const f = finish(p);
            return (
              <li key={p.id}>
                <a {...f} className={`${f.className} shop`} href={`#/projects/${p.id}`} data-thing={p.id}>
                  <Art id={p.id} />
                  <span className="shop-top">
                    <span className="shop-name">{p.name}</span>
                    <span className="shop-state">{p.paused ? "Paused" : isLive ? "Live" : "Test"}</span>
                  </span>
                  <span className="shop-foot">
                    <span className="shop-site">{p.domain || (p.useCase ? CASES[p.useCase].title : "")}</span>
                    <span className="shop-to">
                      <span>
                        {p.settlement.symbol} on {p.settlement.chainName}
                      </span>
                      <span className="mono">{short(p.settlement.address)}</span>
                    </span>
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      ) : null}
      {adding ? (
        <NewProjectFlow
          org={org.id}
          onClose={() => setAdding(false)}
          onMade={(r) => {
            setAdding(false);
            // Selling from links uses no keys, so there is nothing to copy: straight to the project.
            if (r.project.useCase === "sales") return void (location.hash = `#/projects/${r.project.id}/payments`);
            setShown({
              title: `${r.project.name} is ready`,
              secrets: [
                { label: "Secret key", value: r.apiKey, where: "For your server only." },
                { label: "Webhook signing secret", value: r.webhookSecret, where: "Proves an update came from Recievr." },
              ],
            });
            load();
          }}
        />
      ) : null}
      {shown ? <ShownOnce shown={shown} onDone={() => setShown(null)} /> : null}
    </section>
  );
}

function ShownOnce({ shown, onDone }: { shown: { title: string; secrets: { label: string; value: string; where: string }[] }; onDone: () => void }) {
  return (
    <Dialog title={shown.title}>
      <p className="muted">Shown once. Copy them now.</p>
      {shown.secrets.map((s) => (
        <Secret key={s.label} {...s} />
      ))}
      <div className="row end">
        <Button kind="ink" onClick={onDone}>
          I've saved them
        </Button>
      </div>
    </Dialog>
  );
}

function RotateKey({ org, project, onKey }: { org: string; project: Project; onKey: (k: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="row">
      <Button
        kind="soft"
        className="btn-sm"
        busy={busy}
        onClick={async () => {
          if (!confirm(`Replace the key for ${project.name}? The current key stops working at once.`)) return;
          setBusy(true);
          setError(null);
          try {
            onKey((await api.rotateKey(org, project.id, await api.proof())).apiKey);
          } catch (e) {
            setError(errText(e, "Couldn't replace the key."));
          } finally {
            setBusy(false);
          }
        }}
      >
        Replace key
      </Button>
      <Problem error={error} />
    </div>
  );
}

function ProjectPayments({ org, project }: { org: OrgRef; project: Project }) {
  const [rows, setRows] = useState<(PaymentRow & { project: Project })[] | null>(null);
  useEffect(() => {
    const load = () => void api.payments(org.id, project.id).then((r) => setRows(r.payments.map((x) => ({ ...x, project }))), () => {});
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [org.id, project]);
  if (!rows) return <PayGhosts />;
  return rows.length ? <PayList rows={rows} side={(r) => (r.coin ? `${r.coin.symbol} on ${r.coin.chainName}` : null)} /> : <Blank title="No payments yet" />;
}

/** The shop's card again, now with its money on it. */
function ShopMoney({ project, cents, sales }: { project: Project; cents: number | null; sales: number | null }) {
  const f = finish(project);
  const wait = <span className="ghost on-card" style={{ width: 120, height: 30 }} />;
  return (
    <div {...f} className={`${f.className} shop-money`} data-thing={project.id}>
      <Art id={project.id} />
      <p className="hero-k">Paid, recent</p>
      <p className="hero-v num">{cents === null ? wait : <Rolling value={cents} show={(v) => <Money cents={v} />} />}</p>
      <dl className="hero-facts two">
        <div>
          <dt>Sales</dt>
          <dd>{sales === null ? "" : <Rolling value={sales} />}</dd>
        </div>
        <div>
          <dt>Pays out to</dt>
          <dd className="mono" title={project.settlement.address}>
            {short(project.settlement.address)}
          </dd>
        </div>
      </dl>
    </div>
  );
}

const PROJECT_TABS = [
  { id: "payments", label: "Payments" },
  { id: "links", label: "Payment links" },
  { id: "till", label: "Point of sale" },
  { id: "payouts", label: "Payouts" },
  { id: "developers", label: "Developers" },
  { id: "settings", label: "Settings" },
] as const;

export function ProjectScreen({ org, id, tab }: { org: OrgRef; id: string; tab: string }) {
  const [project, setProject] = useState<Project | null>(
    () => peek<Project[]>(`projects:${org.id}`)?.find((p) => p.id === id) ?? peek<{ project: Project }[]>(`home:${org.id}`)?.find((r) => r.project.id === id)?.project ?? null,
  );
  const [d, setD] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [apiBase, setApiBase] = useState<string>("");
  const [networks, setNetworks] = useState<{ id: string; name: string }[]>([]);
  const [shown, setShown] = useState<{ title: string; secrets: { label: string; value: string; where: string }[] } | null>(null);
  const load = useCallback(() => {
    api.project(org.id, id).then((r) => (setD(r), setProject(r.project)), (e) => setError(errText(e, "Couldn't load this project.")));
  }, [org.id, id]);
  useEffect(() => {
    load();
    api.options().then((o) => (setApiBase(o.publicUrl ?? ""), setNetworks(o.networks ?? [])), () => {});
    // Payments change while the page is open; a quiet refresh every 15 seconds keeps it current.
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);
  const paid = d ? d.sessions.filter((s) => PAID.includes(s.state)) : [];
  const kind = live() ? "live" : "test";
  const canDevelop = may(org.role, "projects");
  const canTake = ["owner", "admin", "finance", "cashier"].includes(org.role);
  const tabs = PROJECT_TABS.filter((t) => (t.id !== "settings" || canDevelop) && (t.id !== "till" || canTake));
  const on = tabs.find((t) => t.id === tab)?.id ?? "payments";
  return (
    <section className="stack">
      <div>
        <a className="link back" href="#/projects">
          ‹ Projects
        </a>
        <div className="title-row">
          <h1 className="h1">{project?.name ?? " "}</h1>
          {project ? project.paused ? <span className="badge tone-warn">Paused</span> : <span className="badge tone-ok">{live() ? "Live" : "Test"}</span> : null}
        </div>
        {project ? (
          <p className="muted">
            {project.domain ? `${project.domain}, paid` : "Paid"} in {project.settlement.symbol} on {project.settlement.chainName}
          </p>
        ) : null}
      </div>
      <nav className="subtabs" aria-label="Project">
        {tabs.map((t) => (
          <a key={t.id} href={`#/projects/${id}/${t.id}`} className={on === t.id ? "on" : undefined} aria-current={on === t.id ? "page" : undefined}>
            {t.label}
          </a>
        ))}
      </nav>
      <Problem error={error} />
      {project && on === "payments" ? <ShopMoney project={project} cents={d ? paid.reduce((t, s) => t + s.amountCents, 0) : null} sales={d ? paid.length : null} /> : null}
      {d === null && !error ? <div className="panel"><PayGhosts n={4} /></div> : null}
      {d && project ? (
        on === "payments" ? (
          <>
            {paid.length === 0 ? <SetupGuide org={org.id} project={project} paidCount={paid.length} canDevelop={canDevelop} canKeys={may(org.role, "keys")} apiBase={apiBase} onProject={setProject} /> : null}
            <div className="panel">
              <h2 className="h2">Payments</h2>
              <ProjectPayments org={org} project={project} />
            </div>
          </>
        ) : on === "till" ? (
          <Till org={org.id} project={project} />
        ) : on === "links" ? (
          <>
            <PaymentLinks org={org.id} project={project} canMake={canDevelop} />
            <BillingPlans org={org.id} project={project} canMake={canDevelop} />
          </>
        ) : on === "payouts" ? (
          <>
            <CardAccounts org={org.id} project={project.id} canManage={may(org.role, "addresses")} />
            <NetworkPayouts org={org.id} project={project} canManage={may(org.role, "addresses")} onProject={setProject} />
            {["owner", "admin", "finance"].includes(org.role) ? <IncomeRecords org={org.id} project={project} /> : null}
            <CoinPayout org={org.id} project={project} canManage={may(org.role, "addresses")} onProject={setProject} />
            <div className="panel">
              <h2 className="h2">Held for payouts</h2>
              {d.balances.length === 0 ? (
                <p className="empty-line">Nothing waiting.</p>
              ) : (
                <ul className="rows">
                  {d.balances.map((b) => (
                    <li key={`${b.chain}:${b.symbol}`} className="row between">
                      <span>
                        {b.symbol} on {b.chainName}
                      </span>
                      <span className="num">
                        {tokens(b.available, b.decimals)} available
                        {b.reserved !== "0" ? <span className="muted"> · {tokens(b.reserved, b.decimals)} on the way out</span> : null}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="panel">
              <h2 className="h2">Payouts</h2>
              {d.payouts.length === 0 ? (
                <p className="empty-line">No payouts yet.</p>
              ) : (
                <table className="table lean">
                  <thead>
                    <tr>
                      <th scope="col">Reference</th>
                      <th scope="col" className="num">
                        Amount
                      </th>
                      <th scope="col">To</th>
                      <th scope="col">Status</th>
                      <th scope="col">When</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.payouts.map((p) => (
                      <tr key={p.id}>
                        <td className="mono break">{p.reference}</td>
                        <td className="num">{p.amountCents === null ? `${p.symbol}` : usd(p.amountCents)}</td>
                        <td className="mono extra">{p.to.length > 16 ? `${p.to.slice(0, 8)}…${p.to.slice(-6)}` : p.to}</td>
                        <td>
                          <StateTag map={PAYOUT_STATE} state={p.status} />
                        </td>
                        <td className="muted">{when(p.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </>
        ) : on === "developers" ? (
          <>
            <SetupGuide org={org.id} project={project} paidCount={paid.length} canDevelop={canDevelop} canKeys={may(org.role, "keys")} apiBase={apiBase} onProject={setProject} />
            <div className="panel">
              <div className="panel-head">
                <div>
                  <h2 className="h2">Secret key</h2>
                  <p className="mono small">
                    rcsk_{kind}_{project.keyId}…
                  </p>
                </div>
                {may(org.role, "keys") ? (
                  <RotateKey
                    org={org.id}
                    project={project}
                    onKey={(apiKey) => (setShown({ title: `Your new ${kind} key`, secrets: [{ label: "Secret key", value: apiKey, where: "The old key has stopped working." }] }), load())}
                  />
                ) : null}
              </div>
            </div>
            <CodeSamples project={project} kind={kind} apiBase={apiBase} />
            {may(org.role, "keys") ? (
              <RestrictedKeys
                org={org.id}
                project={project}
                kind={kind}
                onKey={(key) => (setShown({ title: "Your new limited key", secrets: [{ label: "Limited key", value: key, where: "Can only do what you ticked." }] }), load())}
                onChanged={load}
              />
            ) : null}
            {canDevelop ? (
              <WebhookSettings
                org={org.id}
                project={project}
                testing={kind === "test"}
                canChange={may(org.role, "keys")}
                onProject={setProject}
                onSecret={(secret) => setShown({ title: "Your new webhook signing secret", secrets: [{ label: "Signing secret", value: secret, where: "Both secrets work for the next 24 hours." }] })}
              />
            ) : null}
            {canDevelop ? <RequestLog org={org.id} project={project} /> : null}
            {canDevelop ? <WebhookLog org={org.id} project={project} /> : null}
          </>
        ) : networks.length ? (
          <>
            <ShopProfile org={org.id} project={project} onProject={setProject} />
            <CheckoutSettings org={org.id} project={project} networks={networks} onProject={setProject} />
          </>
        ) : (
          <div className="panel"><PayGhosts n={4} /></div>
        )
      ) : null}
      {shown ? <ShownOnce shown={shown} onDone={() => setShown(null)} /> : null}
    </section>
  );
}

const MINUTES = [15, 30, 60, 120, 360, 1440];
const minutesWords = (m: number) => (m < 60 ? `${m} minutes` : m === 60 ? "1 hour" : m === 1440 ? "1 day" : `${m / 60} hours`);

/** What customers see and can pay with at this project's checkout. */
function CheckoutSettings({ org, project, networks, onProject }: { org: string; project: Project; networks: { id: string; name: string }[]; onProject: (p: Project) => void }) {
  const cur = project.settings;
  const [picked, setPicked] = useState<string[]>(cur.networks ?? networks.map((n) => n.id));
  const [minutes, setMinutes] = useState(cur.checkoutMinutes ?? 60);
  const [color, setColor] = useState(cur.color ?? "#111111");
  const [customerFee, setCustomerFee] = useState(cur.customerPaysFee);
  const [protect, setProtect] = useState(cur.protect);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const toggle = (id: string) => (setSaved(false), setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id])));
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const all = picked.length === networks.length;
      const r = await api.saveSettings(org, project.id, { ...(all ? {} : { networks: picked }), checkoutMinutes: minutes, color, customerPaysFee: customerFee, ...(protect ? { protect } : {}) });
      onProject(r.project);
      setSaved(true);
    } catch (e) {
      setError(errText(e, "Couldn't save the settings."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="panel stack"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2 className="h2">Checkout</h2>
      <fieldset className="stack-sm">
        <legend className="muted small">Networks customers can pay on</legend>
        <p className="small muted">Each needs a payout address, in Payouts.</p>
        <div className="checks-inline">
          {networks.map((n) => (
            <label key={n.id} className="check">
              <input type="checkbox" checked={picked.includes(n.id)} onChange={() => toggle(n.id)} />
              <span>{n.name}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="row">
        <Field label="Open for">
          {(id, d) => (
            <select id={id} aria-describedby={d} className="input" value={minutes} onChange={(e) => (setSaved(false), setMinutes(Number(e.target.value)))}>
              {MINUTES.map((m) => (
                <option key={m} value={m}>
                  {minutesWords(m)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Accent colour">{(id, d) => <input id={id} aria-describedby={d} type="color" className="input color" value={color} onChange={(e) => (setSaved(false), setColor(e.target.value))} />}</Field>
      </div>
      <fieldset className="stack-sm">
        <legend className="muted small">Service fee</legend>
        <label className="check">
          <input type="radio" name="fee" checked={!customerFee} onChange={() => (setSaved(false), setCustomerFee(false))} />
          <span>You pay it</span>
        </label>
        <label className="check">
          <input type="radio" name="fee" checked={customerFee} onChange={() => (setSaved(false), setCustomerFee(true))} />
          <span>Your customer pays it, added to the price</span>
        </label>
      </fieldset>
      {project.canProtect ? (
        <fieldset className="stack-sm">
          <legend className="muted small">Protected payments</legend>
          <label className="check">
            <input type="checkbox" checked={!!protect} onChange={(e) => (setSaved(false), setProtect(e.target.checked ? { sendDays: 5, checkDays: 3 } : null))} />
            <span>Let buyers' money wait until the order arrives</span>
          </label>
          {protect ? (
            <div className="row">
              {([["sendDays", "Days you have to send", 1], ["checkDays", "Days they have to check", 2]] as const).map(([k, label, min]) => (
                <Field key={k} label={label}>
                  {(id, d) => <input id={id} aria-describedby={d} type="number" inputMode="numeric" className="input" min={min} max={30} required value={protect[k] || ""} onChange={(e) => (setSaved(false), setProtect({ ...protect, [k]: Number(e.target.value) }))} />}
                </Field>
              ))}
            </div>
          ) : null}
        </fieldset>
      ) : null}
      <Problem error={error} />
      <div className="row">
        <Button kind="ink" busy={busy} type="submit" disabled={!picked.length}>
          Save
        </Button>
        {saved ? <span className="muted small" role="status">Saved</span> : null}
      </div>
    </form>
  );
}

/** Links to share for a fixed amount, and invoices for one payment. */
const DELIVERY: Record<Delivery["status"], { label: string; tone: string }> = {
  delivered: { label: "Delivered", tone: "ok" },
  pending: { label: "Retrying", tone: "wait" },
  dead: { label: "Gave up", tone: "warn" },
  skipped: { label: "Turned off", tone: "wait" },
};

/** Every update sent to this project's webhook: how it went, and a way to send one again. */
/** The same two jobs in each language: make a checkout, and check an update really came from us. */
function CodeSamples({ project, kind, apiBase }: { project: Project; kind: string; apiBase: string }) {
  const [lang, setLang] = useState<Lang>(() => (LANGS as readonly string[]).includes(store.get("recievr.lang") ?? "") ? (store.get("recievr.lang") as Lang) : "node");
  const pick = (l: Lang) => (setLang(l), store.set("recievr.lang", l));
  const make = checkoutSample(lang, { base: apiBase || "https://pay.recievr.com", keyHint: `rcsk_${kind}_${project.keyId}_…`, amount: 4900, reference: "order-1001" });
  const check = verifySample(lang);
  return (
    <div className="panel stack">
      <div>
        <h2 className="h2">Code samples</h2>
        <p className="muted small">Ready to run with your key and signing secret.</p>
      </div>
      <div className="chips" role="tablist" aria-label="Language">
        {LANGS.map((l) => (
          <button key={l} type="button" role="tab" aria-selected={lang === l} className={`chip${lang === l ? " on" : ""}`} onClick={() => pick(l)}>
            {LANG_NAMES[l]}
          </button>
        ))}
      </div>
      <SampleBlock label="Make a checkout" code={make} />
      <SampleBlock label="Check that an update came from us" code={check} />
      <p className="muted small">
        Selling through a ready-made store? Plugins and the full reference are in the{" "}
        <a className="link" href="https://recievr.com/docs/" target="_blank" rel="noreferrer noopener">
          developer docs
        </a>
        .
      </p>
    </div>
  );
}

function SampleBlock({ label, code }: { label: string; code: string }) {
  return (
    <div className="sample">
      <div className="row between">
        <span className="label">{label}</span>
        <CopyButton value={code} />
      </div>
      <pre className="code" tabIndex={0} aria-label={label}>{code}</pre>
    </div>
  );
}

const SCOPES: { id: string; label: string }[] = [
  { id: "sessions:write", label: "Create checkouts" },
  { id: "sessions:read", label: "Read checkouts" },
  { id: "payouts:read", label: "Read payouts and balance" },
  { id: "payouts:write", label: "Send payouts" },
];
const scopeWords = (s: string) => SCOPES.find((x) => x.id === s)?.label ?? s;

/** Keys that can do only some things, for a plugin, a worker or a teammate's tool. */
function RestrictedKeys({ org, project, kind, onKey, onChanged }: { org: string; project: Project; kind: string; onKey: (k: string) => void; onChanged: () => void }) {
  const [label, setLabel] = useState("");
  const [scopes, setScopes] = useState<string[]>(["sessions:write", "sessions:read"]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<string | null>(null);
  const keys = project.restrictedKeys.filter((k) => !k.revoked);
  const create = async () => {
    setBusy("new");
    setError(null);
    try {
      const r = await api.newRestrictedKey(org, project.id, label.trim(), scopes, await api.proof());
      setLabel("");
      onKey(r.key);
    } catch (e) {
      setError(errText(e, "Couldn't make the key."));
    } finally {
      setBusy("");
    }
  };
  const revoke = async (keyId: string, name: string) => {
    if (!confirm(`Turn off "${name}"? Anything using it stops working at once.`)) return;
    setBusy(keyId);
    setError(null);
    try {
      await api.revokeRestrictedKey(org, project.id, keyId, await api.proof());
      onChanged();
    } catch (e) {
      setError(errText(e, "Couldn't turn the key off."));
    } finally {
      setBusy("");
    }
  };
  return (
    <div className="panel stack">
      <div>
        <h2 className="h2">Limited keys</h2>
        <p className="muted small">For a plugin or tool that needs only some access.</p>
      </div>
      {keys.length ? (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Can</th>
              <th scope="col">
                <span className="sr-only">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.keyId}>
                <td>
                  {k.label}
                  <p className="mono small muted">
                    rcrk_{kind}_…_{k.keyId}
                  </p>
                </td>
                <td className="small">{k.scopes.map(scopeWords).join(", ")}</td>
                <td className="num">
                  <Button kind="ghost" className="btn-sm" busy={busy === k.keyId} onClick={() => void revoke(k.keyId, k.label)}>
                    Turn off
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <form
        className="stack-sm"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Field label="Name">{(id) => <input id={id} className="input" required maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Store plugin" />}</Field>
        <fieldset className="stack-sm">
          <legend className="muted small">What it can do</legend>
          <div className="checks-inline">
            {SCOPES.map((s) => (
              <label key={s.id} className="check">
                <input type="checkbox" checked={scopes.includes(s.id)} onChange={() => setScopes((x) => (x.includes(s.id) ? x.filter((y) => y !== s.id) : [...x, s.id]))} />
                <span>{s.label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <Problem error={error} />
        <div>
          <Button kind="soft" className="btn-sm" type="submit" busy={busy === "new"} disabled={!scopes.length || !label.trim()}>
            Make a limited key
          </Button>
        </div>
      </form>
    </div>
  );
}

const EVENT_GROUPS: { title: string; events: { id: string; label: string }[] }[] = [
  {
    title: "Payments",
    events: [
      { id: "checkout.session.completed", label: "Paid in full" },
      { id: "checkout.session.payment_detected", label: "Payment seen, confirming" },
      { id: "checkout.session.underpaid", label: "Paid too little" },
      { id: "checkout.session.expired", label: "Checkout ran out of time" },
      { id: "checkout.session.held", label: "Payment on hold for review" },
      { id: "checkout.session.refund_due", label: "Refund due" },
      { id: "checkout.session.refunded", label: "Refunded" },
      { id: "checkout.session.disputed", label: "Disputed" },
      { id: "checkout.session.protected", label: "Paid and protected: send it" },
      { id: "checkout.session.issue_reported", label: "Customer reported a problem" },
    ],
  },
  {
    title: "Money out",
    events: [
      { id: "payout.settled", label: "Payment sent to you" },
      { id: "payout.sent", label: "Payout sent" },
      { id: "payout.failed", label: "Payout failed" },
      { id: "balance.credited", label: "Balance topped up" },
    ],
  },
  {
    title: "Account",
    events: [
      { id: "project.payout_address_changed", label: "Payout address changed" },
      { id: "project.payout_destination_added", label: "Payout address added" },
      { id: "project.api_key_created", label: "Limited key made" },
      { id: "project.api_key_revoked", label: "Limited key turned off" },
    ],
  },
  {
    title: "Billing plans",
    events: [
      { id: "billing.invoice_sent", label: "Invoice sent" },
      { id: "billing.invoice_paid", label: "Invoice paid" },
      { id: "billing.invoice_overdue", label: "Invoice overdue" },
    ],
  },
];
const ALL_EVENTS = EVENT_GROUPS.flatMap((g) => g.events.map((e) => e.id));

/** Which updates go to the webhook, a sample of each in test mode, and the signing secret. */
function WebhookSettings({ org, project, testing, canChange, onProject, onSecret }: { org: string; project: Project; testing: boolean; canChange: boolean; onProject: (p: Project) => void; onSecret: (s: string) => void }) {
  const [picked, setPicked] = useState<string[]>(project.webhookEvents ?? ALL_EVENTS);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [sample, setSample] = useState(ALL_EVENTS[0] as string);
  const dirty = [...picked].sort().join() !== [...(project.webhookEvents ?? ALL_EVENTS)].sort().join();
  const run = async (what: string, fn: () => Promise<void>, fallback: string) => {
    setBusy(what);
    setError(null);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e, fallback));
    } finally {
      setBusy("");
    }
  };
  return (
    <div className="panel stack">
      <div className="panel-head">
        <div>
          <h2 className="h2">Webhook</h2>
          <p className="mono small break">{project.webhookUrl}</p>
        </div>
        {canChange ? (
          <Button
            kind="soft"
            className="btn-sm"
            busy={busy === "secret"}
            onClick={() =>
              confirm("Make a new signing secret? The old one keeps working for 24 hours.") &&
              void run("secret", async () => {
                const r = await api.newWebhookSecret(org, project.id, await api.proof());
                onProject(r.project);
                onSecret(r.webhookSecret);
              }, "Couldn't make a new secret.")
            }
          >
            New signing secret
          </Button>
        ) : null}
      </div>
      <fieldset className="stack-sm" disabled={!canChange}>
        <legend className="muted small">Updates to send</legend>
        <div className="event-groups">
          {EVENT_GROUPS.map((g) => (
            <div key={g.title} className="stack-sm">
              <p className="small strong">{g.title}</p>
              {g.events.map((e) => (
                <label key={e.id} className="check">
                  <input type="checkbox" checked={picked.includes(e.id)} onChange={() => setPicked((x) => (x.includes(e.id) ? x.filter((y) => y !== e.id) : [...x, e.id]))} />
                  <span className="event-label">
                    {e.label}
                    <span className="mono muted small">{e.id}</span>
                  </span>
                </label>
              ))}
            </div>
          ))}
        </div>
      </fieldset>
      {canChange ? (
        <div className="row">
          <Button
            kind="ink"
            className="btn-sm"
            busy={busy === "events"}
            disabled={!dirty || !picked.length}
            onClick={() =>
              void run("events", async () => {
                onProject((await api.setWebhookEvents(org, project.id, picked, await api.proof())).project);
                setNote("Saved");
              }, "Couldn't save.")
            }
          >
            Save updates
          </Button>
          {!picked.includes("checkout.session.completed") ? <span className="muted small">Without "Paid in full" your server won't hear when an order is paid.</span> : null}
        </div>
      ) : null}
      {testing ? (
        <div className="row">
          <select className="input fit" aria-label="Sample event" value={sample} onChange={(e) => setSample(e.target.value)}>
            {EVENT_GROUPS.flatMap((g) => g.events).map((e) => (
              <option key={e.id} value={e.id}>
                {e.label}
              </option>
            ))}
          </select>
          <Button
            kind="soft"
            className="btn-sm"
            busy={busy === "sample"}
            onClick={() =>
              void run("sample", async () => {
                const r = await api.sampleWebhook(org, project.id, sample);
                setNote(r.delivered ? `Your server took it (${r.ms} ms).` : (r.problem ?? "Your server didn't take it."));
              }, "Couldn't send the sample.")
            }
          >
            Send sample
          </Button>
        </div>
      ) : (
        <p className="muted small">Samples are sent from test mode only.</p>
      )}
      {note ? (
        <p className="small" role="status">
          {note}
        </p>
      ) : null}
      <Problem error={error} />
    </div>
  );
}

/** Every call this project's servers made to the API in the last 30 days, newest first. */
function RequestLog({ org, project }: { org: string; project: Project }) {
  const [list, setList] = useState<ApiRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failedOnly, setFailedOnly] = useState(false);
  const load = useCallback(() => void api.requests(org, project.id).then((r) => setList(r.requests), (e) => setError(errText(e, "Couldn't load the request log."))), [org, project.id]);
  useEffect(load, [load]);
  const shown = (list ?? []).filter((r) => !failedOnly || r.status >= 400);
  return (
    <div className="panel stack">
      <div className="panel-head">
        <div>
          <h2 className="h2">API requests</h2>
          <p className="muted small">Last 30 days. Bodies and keys are never stored.</p>
        </div>
        <div className="row">
          <label className="check small">
            <input type="checkbox" checked={failedOnly} onChange={(e) => setFailedOnly(e.target.checked)} />
            <span>Failed only</span>
          </label>
          <Button kind="ghost" className="btn-sm" onClick={load}>
            Refresh
          </Button>
        </div>
      </div>
      <Problem error={error} />
      {!list ? null : !shown.length ? (
        <p className="muted">{failedOnly ? "No failed calls." : "No calls yet."}</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Call</th>
              <th scope="col">Result</th>
              <th scope="col">Key</th>
              <th scope="col">When</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id}>
                <td>
                  <span className="mono">
                    {r.method} {r.path}
                  </span>
                  <p className="mono small muted">{r.requestId}</p>
                </td>
                <td>
                  <span className={`badge tone-${r.status < 400 ? "ok" : r.status < 500 ? "warn" : "bad"}`}>{r.status < 400 ? "OK" : r.status === 429 ? "Too many" : r.status < 500 ? "Refused" : "Failed"}</span>
                  <span className="muted small"> {r.status} · {r.ms} ms</span>
                </td>
                <td className="small">{r.key.kind === "secret" ? "Secret key" : `Limited ${r.key.keyId.slice(0, 4)}`}</td>
                <td className="muted">{when(r.at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function WebhookLog({ org, project }: { org: string; project: Project }) {
  const [list, setList] = useState<Delivery[] | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => void api.webhooks(org, project.id).then((r) => setList(r.deliveries), (e) => setError(errText(e, "Couldn't load the webhook log."))), [org, project.id]);
  useEffect(load, [load]);
  const resend = async (d: Delivery) => {
    setBusy(d.id);
    setError(null);
    try {
      await api.resendWebhook(org, project.id, d.id);
      load();
    } catch (e) {
      setError(errText(e, "Couldn't send it again."));
    } finally {
      setBusy("");
    }
  };
  if (!list || !list.length) return error ? <Problem error={error} /> : null;
  return (
    <div className="panel stack">
      <h2 className="h2">Webhook log</h2>
      <Problem error={error} />
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Event</th>
            <th scope="col">Status</th>
            <th scope="col">When</th>
            <th scope="col">
              <span className="sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {list.map((d) => (
            <tr key={d.id}>
              <td>
                <span className="mono">{d.type}</span>
                {d.problem ? <p className="muted small">{d.problem}</p> : null}
              </td>
              <td>
                <span className={`badge tone-${DELIVERY[d.status].tone}`}>{DELIVERY[d.status].label}</span>
                {d.attempts > 1 ? <span className="muted small"> {d.attempts} tries</span> : null}
              </td>
              <td className="muted">{when(d.createdAt)}</td>
              <td className="num">
                <Button kind="ghost" className="btn-sm" busy={busy === d.id} onClick={() => void resend(d)}>
                  Send again
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

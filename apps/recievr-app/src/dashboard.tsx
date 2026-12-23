import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, cancelled, setTesting, type Me, type Member, type Delivery, type ApiRequest, type AlertPrefs, type Limits, type OrgRef, type PaymentRow, type PayLink, type Project, type ProjectDetail, type Role } from "./api";
import { store } from "./local";
import { CASES, NewProjectFlow, SetupGuide } from "./setup";
import { GoLive } from "./golive";
import { PaymentPage, Payments, PaymentTable } from "./payments";
import { CustomerPage, Customers } from "./customers";
import { Payouts } from "./payouts";
import { checkoutSample, LANG_NAMES, LANGS, verifySample, type Lang } from "./samples";
import { AuthenticatorCard, PasswordCard } from "./auth";
import { live, site } from "./site";
import { Logo } from "./logo";
import { Button, CodeSheet, CopyButton, Dialog, Field, Problem, Secret, when } from "./ui";

const errText = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);

const ROLE_WORDS: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  developer: "Developer",
  finance: "Finance",
  viewer: "Viewer",
};
const ROLE_HELP: Record<Role, string> = {
  owner: "Everything, including other owners",
  admin: "Everything except changing owners",
  developer: "Projects and keys",
  finance: "Payouts, and approving other people's",
  viewer: "Can look, can't change anything",
};
const may = (role: Role, what: "projects" | "keys" | "members") =>
  what === "members" ? role === "owner" || role === "admin" : role === "owner" || role === "admin" || role === "developer";

/* ---------- navigation: a small hash router inside the dashboard ---------- */

function useHash(): string {
  const [h, setH] = useState(location.hash.slice(1) || "/");
  useEffect(() => {
    const on = () => {
      setH(location.hash.slice(1) || "/");
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return h;
}
const go = (path: string) => (location.hash = path);

const sv = { width: 20, height: 20, viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
const Icon = {
  home: <svg {...sv}><path d="M3.5 9 10 3.5 16.5 9v7a1 1 0 0 1-1 1h-3v-4.5h-5V17h-3a1 1 0 0 1-1-1Z" /></svg>,
  projects: <svg {...sv}><rect x="2.5" y="3.5" width="6.5" height="6.5" rx="2" /><rect x="11" y="3.5" width="6.5" height="6.5" rx="2" /><rect x="2.5" y="12" width="6.5" height="5" rx="2" /><rect x="11" y="12" width="6.5" height="5" rx="2" /></svg>,
  business: <svg {...sv}><rect x="2.5" y="6" width="15" height="10.5" rx="2" /><path d="M7 6V4.5A1.5 1.5 0 0 1 8.5 3h3A1.5 1.5 0 0 1 13 4.5V6M2.5 10.5h15" /></svg>,
  customers: <svg {...sv}><circle cx="10" cy="7" r="3" /><path d="M4 17c.7-3 3-4.5 6-4.5s5.3 1.5 6 4.5" /></svg>,
  payouts: <svg {...sv}><rect x="2.5" y="5" width="15" height="11" rx="2" /><path d="M2.5 9h15M6 13h3" /></svg>,
  team: <svg {...sv}><circle cx="7.5" cy="7" r="2.8" /><path d="M2.5 16.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4" /><circle cx="14" cy="7.5" r="2.2" /><path d="M14.5 12.2c1.6.3 2.7 1.5 3 3.3" /></svg>,
  shield: <svg {...sv}><path d="M10 2.5 16 5v4.5c0 4-2.6 6.8-6 8-3.4-1.2-6-4-6-8V5Z" /><path d="m7.5 10 1.8 1.8L13 8" /></svg>,
  out: <svg {...sv}><path d="M8 3.5H5A1.5 1.5 0 0 0 3.5 5v10A1.5 1.5 0 0 0 5 16.5h3M12.5 13.5 16 10l-3.5-3.5M16 10H8" /></svg>,
  plus: <svg {...sv}><path d="M10 4v12M4 10h12" /></svg>,
  payments: <svg {...sv}><path d="M5 2.5h10a1 1 0 0 1 1 1v14l-2.5-1.5-2 1.5-1.5-1.2-1.5 1.2-2-1.5L4 17.5v-14a1 1 0 0 1 1-1Z" /><path d="M7.5 7h5M7.5 10h5M7.5 13h3" /></svg>,
  chevron: <svg {...sv}><path d="m8 5 5 5-5 5" /></svg>,
};

export function Dashboard({ me, refresh, onOut }: { me: Me; refresh: () => void; onOut: () => void }) {
  const [orgId, setOrgId] = useState(() => {
    const saved = store.get("recievr.org");
    return me.orgs.find((o) => o.id === saved)?.id ?? me.orgs[0]?.id ?? "";
  });
  const org = me.orgs.find((o) => o.id === orgId) ?? me.orgs[0];
  const declined = live() && org?.review === "declined";
  const route = useHash();
  useEffect(() => {
    if (store.get("recievr.protect") === "security") {
      store.set("recievr.protect", "");
      go("/security");
    }
  }, []);
  // Test mode: the same account, its test projects only. Team, security and business stay on live.
  const [testOrg, setTestOrg] = useState<OrgRef | null>(null);
  const [testing, setTestingState] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const toggleTest = async (on: boolean) => {
    setTestError(null);
    if (!on) {
      setTesting(false);
      site.mode = "live";
      setTestingState(false);
      return;
    }
    setTesting(true);
    site.mode = "test";
    try {
      const tm = await api.me();
      setTestOrg(tm.orgs[0] ?? null);
      setTestingState(true);
      go("/projects");
    } catch (e) {
      setTesting(false);
      site.mode = "live";
      setTestError(errText(e, "Test mode isn't reachable right now. Try again in a minute."));
    }
  };
  const pick = (id: string) => {
    setOrgId(id);
    store.set("recievr.org", id);
    go("/");
  };
  const signOut = async () => {
    await api.signOut().catch(() => {});
    onOut();
  };

  const parts = (route.split("?")[0] ?? "").split("/").filter(Boolean);
  let section = parts[0] ?? "home";
  if (testing && section !== "projects" && section !== "payments" && section !== "customers" && section !== "payouts") section = "home";
  const current = testing ? testOrg : org;
  const nav = [
    { id: "home", label: "Home", icon: Icon.home },
    { id: "payments", label: "Payments", icon: Icon.payments },
    { id: "customers", label: "Customers", icon: Icon.customers },
    { id: "payouts", label: "Payouts", icon: Icon.payouts },
    { id: "projects", label: "Projects", icon: Icon.projects },
    ...(testing
      ? []
      : [
          { id: "business", label: "Business", icon: Icon.business },
          { id: "team", label: "Team", icon: Icon.team },
          { id: "security", label: "Security", icon: Icon.shield },
        ]),
  ];

  let page: ReactNode;
  if (!current) page = <div className="panel"><p>You're not part of a business yet. Ask for an invitation, or open one from the email you were sent.</p></div>;
  else if (section === "projects" && parts[1]) page = <ProjectScreen key={`${current.id}:${parts[1]}`} org={current} id={parts[1]} tab={parts[2] ?? "payments"} />;
  else if (section === "payments" && parts[1] && parts[2]) page = <PaymentPage key={parts[2]} org={current} project={parts[1]} id={parts[2]} />;
  else if (section === "payments") page = <Payments key={current.id} org={current} />;
  else if (section === "customers" && parts[1]) page = <CustomerPage key={parts[1]} org={current} id={decodeURIComponent(parts[1])} />;
  else if (section === "customers") page = <Customers key={current.id} org={current} />;
  else if (section === "payouts") page = <Payouts key={current.id} org={current} />;
  else if (section === "projects") page = <Projects key={current.id} org={current} />;
  else if (section === "business" && org) page = <GoLive org={org} goProjects={() => (refresh(), go("/projects"))} />;
  else if (section === "team" && org) page = <Team org={org} me={me} />;
  else if (section === "security") page = <Security me={me} org={org ?? null} refresh={refresh} onOut={onOut} />;
  else page = <Home key={current.id} org={current} testing={testing} />;

  const testSwitch = site.testMode ? (
    <label className="test-switch">
      <span>Test mode</span>
      <input type="checkbox" role="switch" checked={testing} onChange={(e) => void toggleTest(e.target.checked)} />
      <span className="switch" aria-hidden />
    </label>
  ) : null;

  return (
    <div className={`app shell ${testing ? "is-test" : ""}`}>
      <aside className="side" aria-label="Main">
        <a className="side-brand" href="#/" aria-label="Recievr home">
          <Logo height={20} />
        </a>
        {me.orgs.length > 1 ? (
          <select className="org-pick" value={org?.id} onChange={(e) => pick(e.target.value)} aria-label="Business">
            {me.orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        ) : org ? (
          <p className="side-org">{org.name}</p>
        ) : null}
        <nav className="side-nav">
          {nav.map((n) => (
            <a key={n.id} href={`#/${n.id === "home" ? "" : n.id}`} className={`side-item ${section === n.id ? "on" : ""}`} aria-current={section === n.id ? "page" : undefined}>
              {n.icon}
              <span>{n.label}</span>
            </a>
          ))}
        </nav>
        <div className="side-foot">
          {testSwitch}
          <div className="side-me">
            <span className="avatar" aria-hidden>
              {me.email.charAt(0)}
            </span>
            <span className="side-email">{me.email}</span>
          </div>
          <button type="button" className="side-item" onClick={() => void signOut()}>
            {Icon.out}
            <span>Sign out</span>
          </button>
        </div>
      </aside>

      <header className="mtop">
        <a href="#/" aria-label="Recievr home" className="side-brand">
          <Logo height={18} />
        </a>
        <span className="grow" />
        {testSwitch}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void signOut()}>
          Sign out
        </button>
      </header>

      <main className="main">
        {testing ? (
          <div className="test-strip" role="status">
            <span>
              <span className="strong">Test mode.</span> Test keys and test coins only. Your live account is untouched.
            </span>
            <button type="button" className="linkish" onClick={() => void toggleTest(false)}>
              Back to live
            </button>
          </div>
        ) : null}
        <Problem error={testError} />
        {!testing ? <Banners me={me} refresh={refresh} goSecurity={() => go("/security")} /> : null}
        {page}
      </main>

      <nav className="tabbar" aria-label="Main">
        {nav.map((n) => (
          <a key={n.id} href={`#/${n.id === "home" ? "" : n.id}`} className={section === n.id ? "on" : undefined} aria-current={section === n.id ? "page" : undefined}>
            {n.icon}
            <span>{n.label}</span>
          </a>
        ))}
      </nav>
    </div>
  );
}

function Banners({ me, refresh, goSecurity }: { me: Me; refresh: () => void; goSecurity: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (me.recovery)
    return (
      <div className="banner tone-bad" role="alert">
        <div className="grow">
          <p className="strong">Someone started recovering this account</p>
          <p>
            They can add a passkey after {when(me.recovery.readyAt)}. Until it ends, keys, addresses and payouts are locked. If this wasn't you, cancel it now.
          </p>
          <Problem error={error} />
        </div>
        <Button
          kind="ink"
          busy={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await api.cancelMyRecovery();
              refresh();
            } catch (e) {
              setError(errText(e, "Couldn't cancel it."));
            } finally {
              setBusy(false);
            }
          }}
        >
          Cancel recovery
        </Button>
      </div>
    );
  if (me.holdUntil)
    return (
      <div className="banner tone-warn" role="status">
        <div className="grow">
          <p className="strong">Money changes are paused until {when(me.holdUntil)}</p>
          <p>Keys, payout addresses and payouts unlock 24 hours after a password reset.</p>
        </div>
      </div>
    );
  if (!me.passkeys.length && !me.authenticator) {
    if (store.get("recievr.protect.later") === me.email) return null;
    return (
      <div className="banner tone-warn">
        <div className="grow">
          <p className="strong">Add extra protection (recommended)</p>
          <p>Add a passkey or an authenticator app to your sign-in.</p>
        </div>
        <div className="row wrap">
          <Button kind="ink" onClick={goSecurity}>
            Set it up
          </Button>
          <Button kind="ghost" onClick={() => (store.set("recievr.protect.later", me.email), refresh())}>
            Not now
          </Button>
        </div>
      </div>
    );
  }
  if (me.addSecondPasskey && me.passkeys.length === 1 && !me.authenticator)
    return (
      <div className="banner tone-warn">
        <div className="grow">
          <p className="strong">Add a second passkey</p>
          <p>With only one device, losing it means a 72-hour recovery. A second passkey on your phone or a security key avoids that.</p>
        </div>
        <Button kind="ink" onClick={goSecurity}>
          Add one
        </Button>
      </div>
    );
  return null;
}

/* ---------- projects ---------- */


/* ---------- home ---------- */

const PAID = ["paid", "converting", "forwarding", "settled"];
const WAITING = ["open", "awaiting_payment", "confirming"];
const DAY = 86_400_000;

type Loaded = { project: Project; detail: ProjectDetail | null };

/** Every project with its recent payments, for the home page. Refreshes quietly. */
function useEverything(org: OrgRef) {
  const [all, setAll] = useState<Loaded[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const list = await api.projects(org.id);
      const details = await Promise.all(list.slice(0, 20).map((p) => api.project(org.id, p.id).catch(() => null)));
      setAll(list.map((p, i) => ({ project: p, detail: details[i] ?? null })));
      setError(null);
    } catch (e) {
      setError(errText(e, "Couldn't load your projects."));
    }
  }, [org.id]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);
  return { all, error, reload: load };
}

function Home({ org, testing }: { org: OrgRef; testing: boolean }) {
  const locked = live() && !testing && org.review === "declined";
  const { all, error } = useEverything(org);
  const [limits, setLimits] = useState<Limits | null>(null);
  useEffect(() => {
    if (live() && !testing) api.limits(org.id).then(setLimits, () => {});
  }, [org.id, org.review, testing]);
  const since = Date.now() - 30 * DAY;
  const payments = (all ?? []).flatMap((r) => (r.detail?.sessions ?? []).map((s) => ({ ...s, project: r.project })));
  payments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const recent = payments.filter((s) => Date.parse(s.createdAt) >= since);
  const paid = recent.filter((s) => PAID.includes(s.state));
  const waiting = payments.filter((s) => WAITING.includes(s.state));
  const days = Array.from({ length: 14 }, (_, i) => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const from = start.getTime() - (13 - i) * DAY;
    const cents = paid.filter((s) => Date.parse(s.createdAt) >= from && Date.parse(s.createdAt) < from + DAY).reduce((t, s) => t + s.amountCents, 0);
    return { from, cents };
  });
  const peak = Math.max(...days.map((d) => d.cents), 1);

  return (
    <section className="stack">
      <div className="page-head">
        <div>
          <h1 className="h1">Home</h1>
          <p className="muted">{org.name}</p>
        </div>
        {!locked && may(org.role, "projects") ? (
          <a className="btn btn-ink" href="#/projects?new">
            New project
          </a>
        ) : null}
      </div>

      {locked ? (
        <div className="banner tone-warn">
          <div className="grow">
            <p className="strong">Live payments are paused</p>
            <p>We couldn't approve your business details. See why, change them and send them again.</p>
          </div>
          <a className="btn btn-ink" href="#/business">
            Open Business
          </a>
        </div>
      ) : all ? (
        <GetStarted org={org} all={all} paid={paid.length > 0} testing={testing} />
      ) : null}

      <Problem error={error} />

      <div className="stat-row">
        <div className="stat">
          <p className="stat-k">Received, 30 days</p>
          <p className="stat-v">{all ? usd(paid.reduce((t, s) => t + s.amountCents, 0)) : "…"}</p>
        </div>
        <div className="stat">
          <p className="stat-k">Paid checkouts, 30 days</p>
          <p className="stat-v">{all ? paid.length : "…"}</p>
        </div>
        <div className="stat">
          <p className="stat-k">Waiting for payment</p>
          <p className="stat-v">{all ? waiting.length : "…"}</p>
        </div>
        <div className="stat">
          {limits?.level ? (
            <>
              <p className="stat-k">Limit left, 30 days</p>
              <p className="stat-v">{usd(Math.max(0, limits.level.monthlyCents - limits.usedCents))}</p>
            </>
          ) : (
            <>
              <p className="stat-k">Projects</p>
              <p className="stat-v">{all ? all.length : "…"}</p>
            </>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h2 className="h2">Received per day</h2>
          <span className="muted small">Last 14 days</span>
        </div>
        {paid.length === 0 ? (
          <p className="empty-line">No payments in the last 14 days.</p>
        ) : (
          <ol className="bars" aria-label="Received per day, last 14 days">
            {days.map((d) => {
              const label = new Date(d.from).toLocaleDateString("en-US", { month: "short", day: "numeric" });
              return (
                <li key={d.from} title={`${label}: ${usd(d.cents)}`}>
                  <span className="bar-fill" style={{ height: `${Math.max(d.cents ? 6 : 2, (d.cents / peak) * 100)}%` }} />
                  <span className="sr-only">
                    {label}: {usd(d.cents)}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
      </div>

      <div className="panel">
        <div className="panel-head">
          <h2 className="h2">Latest payments</h2>
          <a className="link small" href="#/payments">
            All payments
          </a>
        </div>
        {all && payments.length === 0 ? (
          <p className="empty-line">Payments show up here as soon as a customer opens a checkout.</p>
        ) : (
          <table className="table rows-link">
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col" className="num">
                  Amount
                </th>
                <th scope="col">Status</th>
                <th scope="col">Project</th>
                <th scope="col">When</th>
              </tr>
            </thead>
            <tbody>
              {payments.slice(0, 8).map((s) => (
                <tr key={s.id} onClick={() => (location.hash = `/payments/${s.project.id}/${s.id}`)}>
                  <td className="mono ref">
                    <a href={`#/payments/${s.project.id}/${s.id}`}>{s.reference}</a>
                  </td>
                  <td className="num">{usd(s.amountCents)}</td>
                  <td>
                    <StateTag map={PAYMENT_STATE} state={s.state} />
                  </td>
                  <td className="muted">{s.project.name}</td>
                  <td className="muted">{when(s.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

/* ---------- projects ---------- */

/** The first steps, until they're all done: a project, a server that hears from us, a first payment, higher limits. */
function GetStarted({ org, all, paid, testing }: { org: OrgRef; all: Loaded[]; paid: boolean; testing: boolean }) {
  const first = all[0]?.project;
  const steps = [
    { done: all.length > 0, title: "Create a project", text: "Name it, choose the wallet and coin you're paid in, and get your keys.", href: "#/projects?new", action: "Create project", needs: "projects" as const },
    { done: all.some((r) => !!r.project.webhookCheckedAt), title: "Connect your server", text: "Add your secret key to your server, then send a test update to your webhook.", href: first ? `#/projects/${first.id}/developers` : "#/projects", action: "Open Developers", needs: "projects" as const },
    { done: paid, title: "Take a first payment", text: "Open a checkout from your server, or share a payment link.", href: first ? `#/projects/${first.id}/links` : "#/projects", action: "Make a payment link", needs: "projects" as const },
    ...(live() && !testing ? [{ done: org.review === "submitted" || org.review === "approved", title: "Raise your limits", text: "New businesses start at $500 a payment and $2,000 over 30 days. Send your business details for more.", href: "#/business", action: "Send details", needs: "members" as const }] : []),
  ];
  const left = steps.filter((x) => !x.done).length;
  if (left === 0) return null;
  const next = steps.findIndex((x) => !x.done);
  return (
    <div className="panel">
      <div className="panel-head">
        <h2 className="h2">Get started</h2>
        <span className="muted small">
          {steps.length - left} of {steps.length} done
        </span>
      </div>
      <ol className="start">
        {steps.map((x, i) => (
          <li key={x.title} className={x.done ? "done" : i === next ? "now" : undefined}>
            <span className="check-mark" aria-hidden>
              {x.done ? "✓" : i + 1}
            </span>
            <div className="grow">
              <p className="strong">{x.title}</p>
              <p className="muted small">{x.text}</p>
            </div>
            {!x.done && may(org.role, x.needs) && (i === 0 || all.length > 0 || x.needs === "members") ? (
              <a className={`btn btn-sm ${i === next ? "btn-ink" : "btn-soft"}`} href={x.href}>
                {x.action}
              </a>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Projects({ org }: { org: OrgRef }) {
  const isLive = live();
  const locked = isLive && org.review === "declined";
  const kind = isLive ? "live" : "test";
  const [list, setList] = useState<Project[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(() => location.hash.endsWith("?new"));
  const [shown, setShown] = useState<{ title: string; secrets: { label: string; value: string; where: string }[] } | null>(null);
  const load = useCallback(() => {
    api.projects(org.id).then(setList, (e) => setError(errText(e, "Couldn't load projects.")));
  }, [org.id]);
  useEffect(load, [load]);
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
      {list === null && !error ? <div className="panel skeleton" aria-busy="true" /> : null}
      {locked ? (
        <div className="panel empty">
          <p className="h2">Live payments are paused</p>
          <p className="muted">We couldn't approve your business details. Change them and send them again from Business.</p>
          <a className="btn btn-ink" href="#/business">
            Open Business
          </a>
        </div>
      ) : list && list.length === 0 ? (
        <div className="panel empty">
          <p className="h2">Your first {kind} project</p>
          <p className="muted">{isLive ? "Name it, set your payout wallet, get live keys." : "Name it, set a wallet, get test keys."}</p>
          {canMake ? (
            <Button kind="ink" onClick={() => setAdding(true)}>
              Create a {kind} project
            </Button>
          ) : (
            <p className="muted">Ask an owner, admin or developer to create one.</p>
          )}
        </div>
      ) : null}
      {list && list.length > 0 ? (
        <ul className="panel list">
          {list.map((p) => (
            <li key={p.id}>
              <a className="list-row" href={`#/projects/${p.id}`}>
                <span className="list-main">
                  <span className="strong">{p.name}</span>
                  <span className="muted small">
                    {p.domain}
                    {p.useCase ? ` · ${CASES[p.useCase].title}` : ""}
                  </span>
                </span>
                <span className="list-side muted small">
                  {p.settlement.symbol} on {p.settlement.chainName}
                </span>
                {p.paused ? <span className="badge tone-warn">Paused</span> : <span className="badge tone-ok">{isLive ? "Live" : "Test"}</span>}
                <span className="list-go">{Icon.chevron}</span>
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {adding ? (
        <NewProjectFlow
          org={org.id}
          onClose={() => setAdding(false)}
          onMade={(r) => {
            setAdding(false);
            setShown({
              title: `${r.project.name} is ready`,
              secrets: [
                { label: "Secret key", value: r.apiKey, where: "For your server only. Never put it in a web page or an app." },
                { label: "Webhook signing secret", value: r.webhookSecret, where: "Your server uses it to check that payment updates really come from Recievr." },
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
      <p className="muted">These are shown once. Copy them now: you can make new ones later, but you can't see these again.</p>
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

/* ---------- team ---------- */

function Team({ org, me }: { org: OrgRef; me: Me }) {
  const [data, setData] = useState<{ members: Member[]; invites: { email: string; role: Role; expiresAt: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("developer");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const load = useCallback(() => {
    api.members(org.id).then(setData, (e) => setError(errText(e, "Couldn't load the team.")));
  }, [org.id]);
  useEffect(load, [load]);
  const manage = may(org.role, "members");
  const act = async (fn: (proof: string) => Promise<unknown>, fallback: string) => {
    setError(null);
    try {
      await fn(await api.proof());
      load();
    } catch (e) {
      setError(errText(e, fallback));
    }
  };
  const roles: Role[] = org.role === "owner" ? ["owner", "admin", "developer", "finance", "viewer"] : ["admin", "developer", "finance", "viewer"];
  return (
    <section className="stack">
      <div>
        <h1 className="h1">Team</h1>
        <p className="muted">Everyone signs in with their own passkey. Large payouts need a second person to approve them.</p>
      </div>
      <Problem error={error} />
      <ul className="panel rows">
        {data?.members.map((m) => (
          <li key={m.id} className="row between">
            <div className="grow">
              <p className="strong break">
                {m.email}
                {m.email === me.email ? <span className="muted"> (you)</span> : null}
              </p>
              <p className="muted small">{ROLE_HELP[m.role]}</p>
            </div>
            {manage && m.email !== me.email && (m.role !== "owner" || org.role === "owner") ? (
              <div className="row">
                <select className="input input-sm" aria-label={`Role for ${m.email}`} value={m.role} onChange={(e) => void act((p) => api.setRole(org.id, m.id, e.target.value as Role, p), "Couldn't change the role.")}>
                  {(m.role === "owner" || org.role === "owner" ? (["owner", "admin", "developer", "finance", "viewer"] as Role[]) : roles).map((r) => (
                    <option key={r} value={r}>
                      {ROLE_WORDS[r]}
                    </option>
                  ))}
                </select>
                <Button kind="ghost" className="btn-sm" onClick={() => confirm(`Remove ${m.email} from ${org.name}?`) && void act((p) => api.removeMember(org.id, m.id, p), "Couldn't remove them.")}>
                  Remove
                </Button>
              </div>
            ) : (
              <span className="badge">{ROLE_WORDS[m.role]}</span>
            )}
          </li>
        ))}
        {data?.invites.map((i) => (
          <li key={i.email} className="row between">
            <div className="grow">
              <p className="break">{i.email}</p>
              <p className="muted small">Invited as {ROLE_WORDS[i.role]}, until {when(i.expiresAt)}</p>
            </div>
            <span className="badge tone-wait">Invited</span>
          </li>
        ))}
      </ul>
      {manage ? (
        <form
          className="panel stack"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            setSent(null);
            try {
              const r = await api.invite(org.id, email.trim(), role, await api.proof());
              setSent(r.invited);
              setEmail("");
              load();
            } catch (err) {
              setError(errText(err, "Couldn't send the invitation."));
            } finally {
              setBusy(false);
            }
          }}
        >
          <p className="h2">Invite someone</p>
          <div className="grid2">
            <Field label="Email">{(id) => <input id={id} className="input" type="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
            <Field label="Role" hint={ROLE_HELP[role]}>
              {(id, d) => (
                <select id={id} aria-describedby={d} className="input" value={role} onChange={(e) => setRole(e.target.value as Role)}>
                  {roles.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_WORDS[r]}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          {sent ? (
            <div className="notice tone-ok" role="status">
              Invitation sent to {sent}. It works for 7 days, only for that address.
            </div>
          ) : null}
          <div className="row end">
            <Button kind="ink" busy={busy} type="submit">
              Send invitation
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

/* ---------- security ---------- */

const ALERT_LINES: { id: keyof AlertPrefs; label: string; note: string }[] = [
  { id: "paid", label: "Each payment", note: "An email when an order is paid in full." },
  { id: "attention", label: "Payments that need a look", note: "Paid too little, on hold, paid twice, a customer reported a problem, or a payout failed." },
  { id: "webhooks", label: "My server stopped taking updates", note: "At most one an hour for each project." },
];

/** Which emails this person gets about the business. Their own choice; nobody else's changes. */
function AlertsCard({ org }: { org: OrgRef }) {
  const [prefs, setPrefs] = useState<AlertPrefs | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => void api.alerts(org.id).then((r) => setPrefs(r.alerts), (e) => setError(errText(e, "Couldn't load your email alerts."))), [org.id]);
  const flip = async (id: keyof AlertPrefs) => {
    if (!prefs) return;
    const next = { ...prefs, [id]: !prefs[id] };
    setPrefs(next);
    setSaved(false);
    setError(null);
    try {
      setPrefs((await api.setAlerts(org.id, next)).alerts);
      setSaved(true);
    } catch (e) {
      setPrefs(prefs);
      setError(errText(e, "Couldn't save."));
    }
  };
  return (
    <div className="panel stack">
      <div>
        <h2 className="h2">Email alerts</h2>
        <p className="muted small">Sent to {org.name ? `you about ${org.name}` : "you"}. Live payments only.</p>
      </div>
      {prefs ? (
        <div className="stack-sm">
          {ALERT_LINES.map((l) => (
            <label key={l.id} className="check">
              <input type="checkbox" checked={prefs[l.id]} onChange={() => void flip(l.id)} />
              <span className="event-label">
                {l.label}
                <span className="muted small">{l.note}</span>
              </span>
            </label>
          ))}
        </div>
      ) : null}
      {saved ? (
        <p className="muted small" role="status">
          Saved
        </p>
      ) : null}
      <Problem error={error} />
    </div>
  );
}

function Security({ me, org, refresh, onOut }: { me: Me; org: OrgRef | null; refresh: () => void; onOut: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [contact, setContact] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<void>, fallback: string) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e, fallback));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="stack">
      <div>
        <h1 className="h1">Security</h1>
        <p className="muted">Each change here asks you to confirm it's you first.</p>
      </div>
      <Problem error={error} />
      {org ? <AlertsCard org={org} /> : null}
      <PasswordCard me={me} refresh={refresh} Card={Card} />
      <AuthenticatorCard me={me} refresh={refresh} Card={Card} />
      <Card title="Passkeys" note={me.passkeys.length ? "Sign in with any of these. Keep at least two, on different devices." : "Recommended. Sign in with your face, fingerprint or device PIN."}>
        <ul className="rows">
          {me.passkeys.map((p) => (
            <li key={p.id} className="row between">
              <div className="grow">
                <p className="strong">{p.name}</p>
                <p className="muted small">
                  Added {when(p.createdAt)}, last used {when(p.lastUsedAt)}
                  {p.backedUp ? ", synced to your other devices" : ""}
                </p>
              </div>
              {me.passkeys.length > 1 || me.password ? (
                <Button kind="ghost" className="btn-sm" busy={busy === p.id} onClick={() => confirm(`Remove "${p.name}"? Sessions on other devices end.`) && void run(p.id, async () => (await api.removePasskey(p.id, await api.proof()), refresh()), "Couldn't remove it.")}>
                  Remove
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
        <Button kind="ink" busy={busy === "add"} onClick={() => void run("add", async () => (await api.addPasskey(await api.proof()), refresh()), "Couldn't add the passkey.")}>
          Add a passkey
        </Button>
      </Card>

      <Card title="Recovery codes" note={`${me.recoveryCodesLeft} of 10 left. Use one with your email if you lose your devices.`}>
        {codes ? <CodeSheet codes={codes} /> : null}
        <Button kind="soft" busy={busy === "codes"} onClick={() => confirm("Make new recovery codes? The old ones stop working.") && void run("codes", async () => (setCodes((await api.newRecoveryCodes(await api.proof())).codes), refresh()), "Couldn't make new codes.")}>
          Make new codes
        </Button>
      </Card>

      <Card title="Recovery contact" note="A second address that hears about any recovery on your account and can cancel it.">
        <p className="muted small">Now: {me.recoveryContact ?? "none"}</p>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void run("contact", async () => (await api.setRecoveryContact(contact.trim() || null, await api.proof()), setContact(""), refresh()), "Couldn't save it.");
          }}
        >
          <input className="input grow" type="email" aria-label="Recovery contact email" maxLength={254} value={contact} onChange={(e) => setContact(e.target.value)} placeholder="someone@yourshop.com" />
          <Button kind="soft" busy={busy === "contact"} type="submit">
            {contact.trim() ? "Save" : "Remove"}
          </Button>
        </form>
      </Card>

      <Card title="Sessions" note="Signed in somewhere you shouldn't be? End every session, this one included.">
        <Button kind="danger" busy={busy === "out"} onClick={() => void run("out", async () => (await api.signOutEverywhere(), onOut()), "Couldn't sign out everywhere.")}>
          Sign out everywhere
        </Button>
      </Card>
    </section>
  );
}

function Card({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  return (
    <div className="panel stack">
      <div>
        <p className="h2">{title}</p>
        <p className="muted small">{note}</p>
      </div>
      {children}
    </div>
  );
}

/* ---------- one project: payments, balances, payouts ---------- */

export const PAYMENT_STATE: Record<string, { label: string; tone: string }> = {
  open: { label: "Waiting for the customer", tone: "idle" },
  awaiting_payment: { label: "Waiting for payment", tone: "idle" },
  confirming: { label: "Confirming", tone: "wait" },
  paid: { label: "Paid", tone: "ok" },
  converting: { label: "Paid, converting", tone: "ok" },
  forwarding: { label: "Paid, sending to you", tone: "ok" },
  settled: { label: "Paid", tone: "ok" },
  underpaid: { label: "Paid too little", tone: "warn" },
  expired: { label: "Expired", tone: "idle" },
  held: { label: "Held for review", tone: "warn" },
  refunded: { label: "Refunded", tone: "idle" },
  failed: { label: "Needs a person", tone: "bad" },
};
export const PAYOUT_STATE: Record<string, { label: string; tone: string }> = {
  pending_approval: { label: "Waiting for approval", tone: "wait" },
  queued: { label: "Queued", tone: "wait" },
  sent: { label: "Sent", tone: "wait" },
  confirmed: { label: "Arrived", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "idle" },
};
export const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
/** A token amount from base units, without floating point: 1234500 with 6 decimals is 1.2345. */
export function tokens(v: string, decimals: number | null): string {
  if (decimals === null || !/^\d+$/.test(v)) return v;
  const s = v.padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac.slice(0, 6)}` : whole;
}
export function StateTag({ map, state }: { map: Record<string, { label: string; tone: string }>; state: string }) {
  const s = map[state] ?? { label: state.replace(/_/g, " "), tone: "idle" };
  return <span className={`badge tone-${s.tone}`}>{s.label}</span>;
}

function ProjectPayments({ org, project }: { org: OrgRef; project: Project }) {
  const [rows, setRows] = useState<(PaymentRow & { project: Project })[] | null>(null);
  useEffect(() => {
    const load = () => void api.payments(org.id, project.id).then((r) => setRows(r.payments.map((x) => ({ ...x, project }))), () => {});
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [org.id, project]);
  if (!rows) return null;
  return rows.length === 0 ? <p className="empty-line">No payments yet.</p> : <PaymentTable rows={rows} showProject={false} />;
}

const PROJECT_TABS = [
  { id: "payments", label: "Payments" },
  { id: "links", label: "Payment links" },
  { id: "payouts", label: "Payouts" },
  { id: "developers", label: "Developers" },
  { id: "settings", label: "Settings" },
] as const;

function ProjectScreen({ org, id, tab }: { org: OrgRef; id: string; tab: string }) {
  const [project, setProject] = useState<Project | null>(null);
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
  const tabs = PROJECT_TABS.filter((t) => t.id !== "settings" || canDevelop);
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
            {project.domain} · settles {project.settlement.symbol} on {project.settlement.chainName}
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
      {d === null && !error ? <div className="panel skeleton" aria-busy="true" /> : null}
      {d && project ? (
        on === "payments" ? (
          <>
            <div className="stat-row three">
              <div className="stat">
                <p className="stat-k">Paid, recent</p>
                <p className="stat-v">{usd(paid.reduce((t, s) => t + s.amountCents, 0))}</p>
              </div>
              <div className="stat">
                <p className="stat-k">Paid checkouts</p>
                <p className="stat-v">{paid.length}</p>
              </div>
              <div className="stat">
                <p className="stat-k">Pays out to</p>
                <p className="mono break small">{project.settlement.address}</p>
              </div>
            </div>
            {paid.length === 0 ? <SetupGuide org={org.id} project={project} paidCount={paid.length} canDevelop={canDevelop} canKeys={may(org.role, "keys")} apiBase={apiBase} onProject={setProject} /> : null}
            <div className="panel">
              <h2 className="h2">Payments</h2>
              <ProjectPayments org={org} project={project} />
            </div>
          </>
        ) : on === "links" ? (
          <PaymentLinks org={org.id} project={project} canMake={canDevelop} />
        ) : on === "payouts" ? (
          <>
            <div className="panel">
              <h2 className="h2">Held for payouts</h2>
              {d.balances.length === 0 ? (
                <p className="empty-line">Nothing waiting. Payments go straight to your payout wallet.</p>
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
                <table className="table">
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
                        <td className="mono">{p.to.length > 16 ? `${p.to.slice(0, 8)}…${p.to.slice(-6)}` : p.to}</td>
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
                    onKey={(apiKey) => (setShown({ title: `Your new ${kind} key`, secrets: [{ label: "Secret key", value: apiKey, where: "Put it in your server's settings. The old key stopped working just now." }] }), load())}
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
                onKey={(key) => (setShown({ title: "Your new limited key", secrets: [{ label: "Limited key", value: key, where: "Put it where it's needed. It can only do what you ticked." }] }), load())}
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
                onSecret={(secret) => setShown({ title: "Your new webhook signing secret", secrets: [{ label: "Signing secret", value: secret, where: "Put it in your server's settings. For the next 24 hours each update is signed with both the old and the new secret, so nothing is lost while you change it." }] })}
              />
            ) : null}
            {canDevelop ? <RequestLog org={org.id} project={project} /> : null}
            {canDevelop ? <WebhookLog org={org.id} project={project} /> : null}
          </>
        ) : networks.length ? (
          <CheckoutSettings org={org.id} project={project} networks={networks} onProject={setProject} />
        ) : (
          <div className="panel skeleton" aria-busy="true" />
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const toggle = (id: string) => (setSaved(false), setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id])));
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const all = picked.length === networks.length;
      const r = await api.saveSettings(org, project.id, { ...(all ? {} : { networks: picked }), checkoutMinutes: minutes, color, customerPaysFee: customerFee });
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
function PaymentLinks({ org, project, canMake }: { org: string; project: Project; canMake: boolean }) {
  const [links, setLinks] = useState<PayLink[] | null>(null);
  const [making, setMaking] = useState(false);
  const [once, setOnce] = useState(false);
  const [label, setLabel] = useState("");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string>("");
  const load = useCallback(() => void api.links(org, project.id).then((r) => setLinks(r.links), (e) => setError(errText(e, "Couldn't load your links."))), [org, project.id]);
  useEffect(load, [load]);
  const make = async () => {
    const dollars = Number(amount.replace(/[$,\s]/g, ""));
    if (!Number.isFinite(dollars) || dollars < 1) return setError("Enter an amount of at least $1.");
    setBusy("make");
    setError(null);
    try {
      await api.makeLink(org, project.id, { amountCents: Math.round(dollars * 100), label: label.trim(), ...(reference.trim() ? { reference: reference.trim() } : {}), once });
      setMaking(false);
      setLabel("");
      setAmount("");
      setReference("");
      load();
    } catch (e) {
      setError(errText(e, "Couldn't make the link."));
    } finally {
      setBusy("");
    }
  };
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
  const copy = (l: PayLink) => void navigator.clipboard?.writeText(l.url).then(() => (setCopied(l.id), setTimeout(() => setCopied(""), 2000)));
  if (links === null) return error ? <Problem error={error} /> : null;
  return (
    <div className="panel stack">
      <div className="row between">
        <h2 className="h2">Payment links</h2>
        {canMake && !making ? (
          <Button onClick={() => setMaking(true)}>New link</Button>
        ) : null}
      </div>
      {making ? (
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
          <p className="muted small">{once ? "Paid once. Send it to one customer." : "Share anywhere. Every visitor pays separately."}</p>
          <Field label={once ? "What it's for" : "What they're paying for"}>{(id, d) => <input id={id} aria-describedby={d} className="input" required maxLength={120} value={label} onChange={(e) => setLabel(e.target.value)} />}</Field>
          <div className="row">
            <Field label="Amount, dollars">{(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
            {once ? <Field label="Invoice number">{(id, d) => <input id={id} aria-describedby={d} className="input" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} />}</Field> : null}
          </div>
          <div className="row">
            <Button kind="ink" type="submit" busy={busy === "make"}>
              {once ? "Make invoice" : "Make link"}
            </Button>
            <Button type="button" onClick={() => setMaking(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      <Problem error={error} />
      {links.length ? (
        <ul className="rows">
          {links.map((l) => (
            <li key={l.id} className="row between">
              <div className="grow">
                <p className="strong">
                  {l.label} <span className="muted">· {usd(l.amountCents)}</span>
                </p>
                <p className="muted small">
                  {l.once ? "Invoice" : "Payment link"} · opened {l.opened} {l.opened === 1 ? "time" : "times"}
                  {l.active ? "" : " · off"}
                </p>
              </div>
              <div className="row">
                {l.active ? (
                  <Button kind="soft" className="btn-sm" onClick={() => copy(l)}>
                    {copied === l.id ? "Copied" : "Copy link"}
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
        <p className="muted small">No links yet.</p>
      ) : null}
    </div>
  );
}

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
        <p className="muted small">No library needed. Each one runs as it is with your key and signing secret in the environment.</p>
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
      <pre className="code">{code}</pre>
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
        <p className="muted small">For a plugin, a worker or a tool that only needs some access. If one leaks, it can't do more than you allowed.</p>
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
        <p className="muted small">Samples of each update are sent from test mode, so a made-up payment never reaches your live server.</p>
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
          <p className="muted small">Calls from your servers in the last 30 days. Bodies and keys are never stored.</p>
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
        <p className="muted">{failedOnly ? "No failed calls." : "No calls yet. They show up here as soon as your server uses its key."}</p>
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

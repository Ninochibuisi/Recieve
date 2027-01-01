/** The signed-in shell: where you are, what needs you, and the page itself. Each page loads the first time it's opened. */
import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { routes } from "../../../brand/move";
import { api, setTesting, type Me, type OrgRef } from "./api";
import { forget } from "./cache";
import { Home } from "./home";
import { Icon } from "./icons";
import { LiveSales } from "./live";
import { store } from "./local";
import { Logo } from "./logo";
import { Bell, needs, type Look } from "./needs";
import { Blank, PayGhosts } from "./pay-list";
import { live, site } from "./site";
import { Button, Dialog, Problem, when } from "./ui";
import { errText } from "./words";

/** Each page's code, fetched once. A page already here is drawn at once, with no empty moment first. */
const got: Record<string, unknown> = {};
const part = <M,>(name: string, get: () => Promise<M>) => () => get().then((m) => ((got[name] = m), m));
const at = {
  payments: part("payments", () => import("./payments")),
  customers: part("customers", () => import("./customers")),
  payouts: part("payouts", () => import("./payouts")),
  projects: part("projects", () => import("./projects")),
  golive: part("golive", () => import("./golive")),
  people: part("people", () => import("./people")),
};
function screen<M, P extends object>(name: string, get: () => Promise<M>, pick: (m: M) => ComponentType<P>): ComponentType<P> {
  const Later = lazy(() => get().then((m) => ({ default: pick(m) }))) as unknown as ComponentType<P>;
  return function Screen(props: P) {
    const [Now] = useState(() => (got[name] ? pick(got[name] as M) : Later));
    return <Now {...props} />;
  };
}
const Payments = screen("payments", at.payments, (m) => m.Payments);
const PaymentPage = screen("payments", at.payments, (m) => m.PaymentPage);
const Customers = screen("customers", at.customers, (m) => m.Customers);
const CustomerPage = screen("customers", at.customers, (m) => m.CustomerPage);
const Payouts = screen("payouts", at.payouts, (m) => m.Payouts);
const Projects = screen("projects", at.projects, (m) => m.Projects);
const ProjectScreen = screen("projects", at.projects, (m) => m.ProjectScreen);
const GoLive = screen("golive", at.golive, (m) => m.GoLive);
const Team = screen("people", at.people, (m) => m.Team);
const Security = screen("people", at.people, (m) => m.Security);

/* ---------- navigation: a small hash router inside the dashboard ---------- */

/** What a page is about, when it's about one thing: a payment, a customer, a project on any of its tabs. */
const thing = (path: string) => {
  const p = (path.split("?")[0] ?? "").split("/").filter(Boolean);
  return (p[0] === "payments" ? p[2] : p[0] === "projects" || p[0] === "customers" ? p[1] : undefined) ?? null;
};
const CODE: Record<string, () => Promise<unknown>> = { payments: at.payments, customers: at.customers, payouts: at.payouts, projects: at.projects, business: at.golive, team: at.people, security: at.people };

function useRoute(): string {
  const [path, setPath] = useState(location.hash.slice(1) || "/");
  useEffect(() => routes({ apply: (p) => flushSync(() => setPath(p)), thing, ready: (p) => CODE[p.split(/[/?]/)[1] ?? ""]?.() }), []);
  return path;
}
const go = (path: string) => (location.hash = path);

/** The pages a seller opens most, always one tap away on a phone. */
const DAILY = ["home", "payments", "payouts", "projects"];

export function Dashboard({ me, refresh, onOut }: { me: Me; refresh: () => void; onOut: () => void }) {
  // Once the first page is up, fetch the rest in the background, so the next tap is instant.
  useEffect(() => {
    const t = setTimeout(() => void Promise.all([at.payments(), at.projects(), at.payouts()]).catch(() => undefined), 1_500);
    return () => clearTimeout(t);
  }, []);
  const [orgId, setOrgId] = useState(() => {
    const saved = store.get("recievr.org");
    return me.orgs.find((o) => o.id === saved)?.id ?? me.orgs[0]?.id ?? "";
  });
  const org = me.orgs.find((o) => o.id === orgId) ?? me.orgs[0];
  const declined = live() && org?.review === "declined";
  const route = useRoute();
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
    forget();
    await api.signOut().catch(() => {});
    onOut();
  };

  // On a phone: the four used daily, and everything else behind More.
  const [more, setMore] = useState(false);
  useEffect(() => setMore(false), [route]);
  const [look, setLook] = useState<Look[]>([]);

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

  const list = needs({ me, org, look, live: live() && !testing, refresh });

  let page: ReactNode;
  if (!current) page = <div className="panel"><Blank title="You're not in a business yet" text="Open the invitation in your email, or ask for one." /></div>;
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
  else page = <Home key={current.id} org={current} testing={testing} list={list} />;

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
        <div className="side-top">
          <a className="side-brand" href="#/" aria-label="Recievr home">
            <Logo height={20} />
          </a>
          <Bell list={list} />
        </div>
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
        {testing ? <span className="badge tone-sun">Test</span> : null}
        <span className="grow" />
        <Bell list={list} />
      </header>

      <main className="main">
        {testing ? (
          <div className="test-strip" role="status">
            <span>
              <span className="strong">Test mode.</span> No real money.
            </span>
            <button type="button" className="linkish" onClick={() => void toggleTest(false)}>
              Back to live
            </button>
          </div>
        ) : null}
        {current ? <LiveSales key={current.id} org={current.id} onLook={setLook} /> : null}
        <Problem error={testError} />
        {!testing && me.recovery ? <Recovery readyAt={me.recovery.readyAt} refresh={refresh} /> : null}
        <Suspense fallback={<PageGhost />}>{page}</Suspense>
      </main>

      <nav className="pill-nav tabbar" aria-label="Main">
        {nav.filter((n) => DAILY.includes(n.id)).map((n) => (
          <a key={n.id} href={`#/${n.id === "home" ? "" : n.id}`} className={section === n.id ? "on" : undefined} aria-label={n.label} aria-current={section === n.id ? "page" : undefined}>
            {n.icon}
            <span>{n.label}</span>
          </a>
        ))}
        <button type="button" className={DAILY.includes(section) ? undefined : "on"} aria-label="More" aria-haspopup="dialog" onClick={() => setMore(true)}>
          {Icon.more}
          <span>{DAILY.includes(section) ? "More" : nav.find((n) => n.id === section)?.label}</span>
        </button>
      </nav>
      {more ? (
        <Dialog title={current?.name ?? "More"} onClose={() => setMore(false)}>
          <nav className="more" aria-label="More">
            {nav.filter((n) => !DAILY.includes(n.id)).map((n) => (
              <a key={n.id} className="side-item" href={`#/${n.id}`} aria-current={section === n.id ? "page" : undefined} onClick={() => setMore(false)}>
                {n.icon}
                <span>{n.label}</span>
              </a>
            ))}
            {testSwitch}
            <button type="button" className="side-item" onClick={() => void signOut()}>
              {Icon.out}
              <span>Sign out</span>
            </button>
          </nav>
        </Dialog>
      ) : null}
    </div>
  );
}

/** Someone is trying to get into this account. The only thing that interrupts every page. */
function Recovery({ readyAt, refresh }: { readyAt: string; refresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="banner tone-bad" role="alert">
      <div className="grow">
        <p className="strong">Someone started recovering this account</p>
        <p>They can add a passkey after {when(readyAt)}. Keys, addresses and payouts are locked until then. Not you? Cancel it now.</p>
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
}

/** A page on its way: its heading and its list, in outline. */
function PageGhost() {
  return (
    <section className="stack" aria-busy="true">
      <span className="ghost" style={{ width: 150, height: 30 }} />
      <div className="panel">
        <PayGhosts />
      </div>
    </section>
  );
}

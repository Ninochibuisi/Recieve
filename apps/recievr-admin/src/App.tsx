import { Logo } from "./logo";
import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { flushSync } from "react-dom";
import { routes } from "../../../brand/move";
import { api, ApiError, passkeysWork, whenSignedOut, type Me } from "./api";
import { Button, Dialog, Field, Icon, Loading, StepUpHost, Toasts } from "./ui";

// Each page loads the first time it's opened. Overview comes with the shell's own request.
const got: Record<string, unknown> = {};
const part = <M,>(name: string, get: () => Promise<M>) => () => get().then((m) => ((got[name] = m), m));
const at = {
  approvals: part("approvals", () => import("./screens/approvals")),
  businesses: part("businesses", () => import("./screens/businesses")),
  disputes: part("disputes", () => import("./screens/disputes")),
  home: part("home", () => import("./screens/home")),
  "new-project": part("new-project", () => import("./screens/new-project")),
  partners: part("partners", () => import("./screens/partners")),
  project: part("project", () => import("./screens/project")),
  projects: part("projects", () => import("./screens/projects")),
  reports: part("reports", () => import("./screens/reports")),
  security: part("security", () => import("./screens/security")),
};
/** A page already here is drawn at once, with no empty moment first. */
function screen<M, P extends object>(name: string, get: () => Promise<M>, pick: (m: M) => ComponentType<P>): ComponentType<P> {
  const Later = lazy(() => get().then((m) => ({ default: pick(m) }))) as unknown as ComponentType<P>;
  return function Screen(props: P) {
    const [Now] = useState(() => (got[name] ? pick(got[name] as M) : Later));
    return <Now {...props} />;
  };
}
const Overview = screen("home", at.home, (m) => m.Overview);
const Activity = screen("home", at.home, (m) => m.Activity);
const NewProject = screen("new-project", at["new-project"], (m) => m.NewProject);
const ProjectDetail = screen("project", at.project, (m) => m.ProjectDetail);
const Projects = screen("projects", at.projects, (m) => m.Projects);
const Approvals = screen("approvals", at.approvals, (m) => m.Approvals);
const Businesses = screen("businesses", at.businesses, (m) => m.Businesses);
const Disputes = screen("disputes", at.disputes, (m) => m.Disputes);
const Partners = screen("partners", at.partners, (m) => m.Partners);
const Reports = screen("reports", at.reports, (m) => m.Reports);
const Security = screen("security", at.security, (m) => m.Security);

/* ---------- tiny hash router ---------- */

/** What a page is about, when it's about one thing. */
const thing = (path: string) => {
  const p = (path.split("?")[0] ?? "").split("/").filter(Boolean);
  return p[1] && p[1] !== "new" && p[0] !== "setup" ? p[1] : null;
};
const ready = (path: string) => {
  const p = (path.split("?")[0] ?? "").split("/").filter(Boolean);
  const name = p[0] === "projects" ? (p[1] === "new" ? "new-project" : p[1] ? "project" : "projects") : !p[0] || p[0] === "activity" ? "home" : p[0];
  return name in at ? at[name as keyof typeof at]() : undefined;
};

export function useRoute(): string {
  const [path, setPath] = useState(location.hash.slice(1) || "/");
  useEffect(() => routes({ apply: (p) => flushSync(() => setPath(p)), thing, ready }), []);
  return path;
}
export const go = (path: string) => (location.hash = path);

/* ---------- app ---------- */

export function App() {
  const [me, setMe] = useState<Me | "checking">("checking");
  const route = useRoute();
  const refresh = () => api.me().then(setMe, () => setMe({ signedIn: false }));
  useEffect(() => {
    whenSignedOut(() => setMe({ signedIn: false }));
    void refresh();
  }, []);
  const setupToken = route.startsWith("/setup/") ? route.slice(7) : null;
  let body;
  if (me === "checking") body = <div className="boot" />;
  else if (setupToken) body = <Setup token={setupToken} onIn={refresh} />;
  else if (!me.signedIn) body = route === "/recover" ? <Recover onIn={refresh} /> : <SignIn onIn={refresh} />;
  else if (me.mode === "recovery") body = <RecoveryAddPasskey email={me.email} onDone={() => setMe({ signedIn: false })} />;
  else body = <Shell email={me.email} testServer={me.testServer === true} disputes={me.disputes === true} partners={me.partners === true} onOut={() => setMe({ signedIn: false })} />;
  return (
    <Toasts>
      <StepUpHost>{body}</StepUpHost>
    </Toasts>
  );
}

/** Nothing at zero: a mark that is always there stops being seen. */
const Count = ({ n }: { n: number | undefined }) => (n ? <span className="count" aria-label={`${n} waiting`}>{n > 99 ? "99+" : n}</span> : null);

function Brand() {
  return (
    <div className="brand">
      <Logo height={24} />
      <span className="brand-tag">Owner</span>
    </div>
  );
}

function NoPasskeys() {
  return passkeysWork() ? null : (
    <div className="notice tone-warn" role="alert">
      This browser can't use passkeys. Update it, or use another.
    </div>
  );
}

function Problem({ error }: { error: string | null }) {
  return error ? (
    <div className="notice tone-bad" role="alert">
      {error}
    </div>
  ) : null;
}

function guessDevice(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Mac/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return "Passkey";
}

/* ---------- sign in: email, then passkey ---------- */

function SignIn({ onIn }: { onIn: () => void }) {
  const [email, setEmail] = useState(() => {
    try {
      return localStorage.getItem("recievr.owner") ?? "";
    } catch {
      return "";
    }
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="signin">
      <form
        className="signin-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.signIn(email.trim());
            try {
              localStorage.setItem("recievr.owner", email.trim());
            } catch {
              /* private mode: fine */
            }
            onIn();
          } catch (err) {
            setError(err instanceof ApiError ? err.message : "Couldn't sign in.");
          } finally {
            setBusy(false);
          }
        }}
      >
        <Brand />
        <div>
          <h1 className="h1">Sign in</h1>
          <p className="muted" style={{ marginTop: 8 }}>
            Owners only. Every sign-in is recorded.
          </p>
        </div>
        <NoPasskeys />
        <Problem error={error} />
        <Field label="Email">{(id) => <input id={id} className="input" type="email" autoComplete="username webauthn" inputMode="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />}</Field>
        <Button kind="black" className="btn-lg btn-block" busy={busy} disabled={!email.includes("@")}>
          Continue with passkey
        </Button>
        <p className="signin-foot">
          Lost your device?{" "}
          <a className="link" href="#/recover">
            Recover access
          </a>
        </p>
      </form>
    </main>
  );
}

/* ---------- first passkey, from the link the server printed ---------- */

function Setup({ token, onIn }: { token: string; onIn: () => void }) {
  const [info, setInfo] = useState<Awaited<ReturnType<typeof api.setupInfo>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(guessDevice());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.setupInfo(token).then(setInfo, (e) => setError(e instanceof ApiError ? e.message : "This setup link doesn't work."));
  }, [token]);
  return (
    <main className="signin">
      <form
        className="signin-card"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!info) return;
          setBusy(true);
          setError(null);
          try {
            await api.setup(info, name);
            location.replace(`${location.pathname}#/`); // the link is spent; keep it out of history
            onIn();
          } catch (err) {
            setError(err instanceof ApiError ? err.message : "That passkey couldn't be saved.");
            // each challenge works once: fetch a fresh one for the next try
            api.setupInfo(token).then(setInfo, () => setInfo(null));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Brand />
        <span className="key-art">{Icon.key}</span>
        <div>
          <h1 className="h1">Add your passkey</h1>
          <p className="muted" style={{ marginTop: 8 }}>
            {info ? (
              <>
                For <span className="strong">{info.email}</span>. Your phone, laptop or security key will ask for your face, fingerprint or PIN. There is no password.
              </>
            ) : error ? null : (
              "Checking your setup link."
            )}
          </p>
        </div>
        <NoPasskeys />
        <Problem error={error} />
        {info ? (
          <>
            <Field label="Name this passkey" hint="So you can tell your devices apart later.">
              {(id, d) => <input id={id} aria-describedby={d} className="input" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />}
            </Field>
            <Button kind="black" className="btn-lg btn-block" busy={busy}>
              Create passkey
            </Button>
          </>
        ) : null}
        <p className="signin-foot">Works once, for 30 minutes.</p>
      </form>
    </main>
  );
}

/* ---------- lost every device ---------- */

function Recover({ onIn }: { onIn: () => void }) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [rc, setRc] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="signin">
      <form
        className="signin-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.recover(email.trim(), code, rc);
            onIn();
          } catch (err) {
            setError(err instanceof ApiError ? err.message : "Couldn't recover.");
            setCode("");
          } finally {
            setBusy(false);
          }
        }}
      >
        <Brand />
        <div>
          <h1 className="h1">Recover access</h1>
          <p className="muted" style={{ marginTop: 8 }}>
            You need your authenticator code and a recovery code. Every owner is told.
          </p>
        </div>
        <Problem error={error} />
        <Field label="Email">{(id) => <input id={id} className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />}</Field>
        <Field label="Code from your authenticator app">
          {(id) => <input id={id} className="input code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} required />}
        </Field>
        <Field label="Recovery code" hint="One of your ten. Each works once.">
          {(id, d) => <input id={id} aria-describedby={d} className="input mono" style={{ fontSize: 16 }} autoComplete="off" spellCheck={false} placeholder="xxxx-xxxx-xxxx-xxxx" value={rc} onChange={(e) => setRc(e.target.value)} required />}
        </Field>
        <Button kind="black" className="btn-lg btn-block" busy={busy} disabled={!email.includes("@") || code.length !== 6 || rc.replace(/[^a-z2-7]/gi, "").length !== 16}>
          Continue
        </Button>
        <p className="signin-foot">
          <a className="link" href="#/">
            Back to sign in
          </a>
        </p>
      </form>
    </main>
  );
}

function RecoveryAddPasskey({ email, onDone }: { email: string; onDone: () => void }) {
  const [name, setName] = useState(guessDevice());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="signin">
      <form
        className="signin-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.addPasskey(name);
            location.hash = "/";
            onDone();
          } catch (err) {
            setError(err instanceof ApiError ? err.message : "That passkey couldn't be saved.");
          } finally {
            setBusy(false);
          }
        }}
      >
        <Brand />
        <span className="key-art">{Icon.key}</span>
        <div>
          <h1 className="h1">Add a new passkey</h1>
          <p className="muted" style={{ marginTop: 8 }}>
            Recovery worked for <span className="strong">{email}</span>. Add a passkey on this device within 15 minutes, then sign in with it. Nothing else is open until you do.
          </p>
        </div>
        <Problem error={error} />
        <Field label="Name this passkey">{(id) => <input id={id} className="input" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />}</Field>
        <Button kind="black" className="btn-lg btn-block" busy={busy}>
          Create passkey
        </Button>
      </form>
    </main>
  );
}

/* ---------- signed in ---------- */

function Shell({ email, testServer, disputes, partners, onOut }: { email: string; testServer: boolean; disputes: boolean; partners: boolean; onOut: () => void }) {
  const route = useRoute();
  const parts = route.split("/").filter(Boolean);
  const section = parts[0] ?? "";
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    const on = (e: FocusEvent) => setTyping(!!(e.target as HTMLElement)?.matches?.("input,textarea,select"));
    const off = () => setTyping(false);
    document.addEventListener("focusin", on);
    document.addEventListener("focusout", off);
    return () => {
      document.removeEventListener("focusin", on);
      document.removeEventListener("focusout", off);
    };
  }, []);
  // How many of each wait for an owner, beside its name in the menu.
  const [waits, setWaits] = useState<Record<string, number>>({});
  useEffect(() => {
    const look = () => {
      if (document.visibilityState !== "visible") return;
      api.overview().then((o) => setWaits({ "/approvals": o.checks.payoutsWaiting, "/reports": o.checks.reports, "/disputes": o.checks.disputes ?? 0, "/businesses": o.people?.reviewsWaiting ?? 0 }), () => {});
    };
    look();
    const t = setInterval(look, 30_000);
    return () => clearInterval(t);
  }, [route]);
  const [more, setMore] = useState(false);
  useEffect(() => setMore(false), [route]);
  const nav = [
    { path: "/", label: "Overview", icon: Icon.home, on: section === "" },
    { path: "/projects", label: "Projects", icon: Icon.projects, on: section === "projects" || section === "new" },
    { path: "/businesses", label: "Businesses", icon: Icon.business, on: section === "businesses" },
    { path: "/approvals", label: "Approvals", icon: Icon.check, on: section === "approvals" },
    { path: "/reports", label: "Customer reports", icon: Icon.flag, on: section === "reports" },
    ...(disputes ? [{ path: "/disputes", label: "Disputes", icon: Icon.scales, on: section === "disputes" }] : []),
    ...(partners ? [{ path: "/partners", label: "Partners", icon: Icon.people, on: section === "partners" }] : []),
    { path: "/activity", label: "Activity", icon: Icon.activity, on: section === "activity" },
    { path: "/security", label: "Security", icon: Icon.shield, on: section === "security" },
  ];
  const DAILY = ["/", "/projects", "/businesses", "/approvals"];
  const daily = nav.filter((n) => DAILY.includes(n.path));
  const rest = nav.filter((n) => !DAILY.includes(n.path));
  const elsewhere = rest.find((n) => n.on);
  let page;
  if (section === "projects" && parts[1]) page = <ProjectDetail id={parts[1]} tab={parts[2] ?? "payments"} />;
  else if (section === "projects") page = <Projects />;
  else if (section === "new") page = <NewProject />;
  else if (section === "activity") page = <Activity />;
  else if (section === "security") page = <Security />;
  else if (section === "approvals") page = <Approvals />;
  else if (section === "businesses") page = <Businesses />;
  else if (section === "reports") page = <Reports />;
  else if (section === "partners" && partners) page = <Partners />;
  else if (section === "disputes" && disputes) page = <Disputes />;
  else page = <Overview />;
  const signOut = async () => {
    await api.logout().catch(() => {});
    onOut();
  };
  return (
    <div className="app">
      <aside className="side" aria-label="Main">
        <div className="side-top">
          <a className="brand" href="#/" aria-label="Recievr overview">
            <Logo height={20} />
          </a>
          <span className="brand-tag">Owner</span>
        </div>
        <nav className="side-nav">
          {nav.map((n) => (
            <a key={n.path} href={`#${n.path}`} className={`side-item ${n.on ? "on" : ""}`} aria-current={n.on ? "page" : undefined}>
              {n.icon}
              <span>{n.label}</span>
              <Count n={waits[n.path]} />
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <Button kind="sun" onClick={() => go("/new")}>
            Add project
          </Button>
          <p className="side-me">{email}</p>
          <button className="side-item" onClick={() => void signOut()}>
            {Icon.out}
            <span>Sign out</span>
          </button>
        </div>
      </aside>

      <header className="topbar">
        <a className="brand" href="#/" aria-label="Recievr overview">
          <Logo height={18} />
        </a>
        <span className="brand-tag">Owner</span>
        <span className="grow" />
        <a className="round" href="#/new" aria-label="Add project">
          {Icon.plus}
        </a>
      </header>

      <main className="main" id="main">
        {testServer && (
          <div className="notice tone-warn test-server" role="status">
            <strong>Test server.</strong> Test mode. No real money moves.
          </div>
        )}
        <Suspense fallback={<Loading />}>{page}</Suspense>
      </main>

      <nav className={`pill-nav ${typing ? "typing" : ""}`} aria-label="Main">
        {daily.map((n) => (
          <a key={n.path} href={`#${n.path}`} className={n.on ? "on" : undefined} aria-label={n.label} aria-current={n.on ? "page" : undefined}>
            {n.icon}
            <span>{n.label}</span>
            {n.on ? null : <Count n={waits[n.path]} />}
          </a>
        ))}
        <button type="button" className={elsewhere ? "on" : undefined} aria-label="More" aria-haspopup="dialog" onClick={() => setMore(true)}>
          {Icon.more}
          <span>{elsewhere?.label ?? "More"}</span>
          {elsewhere ? null : <Count n={rest.reduce((t, n) => t + (waits[n.path] ?? 0), 0)} />}
        </button>
      </nav>
      {more ? (
        <Dialog title="More" onClose={() => setMore(false)}>
          <nav className="more" aria-label="More">
            {rest.map((n) => (
              <a key={n.path} className="side-item" href={`#${n.path}`} onClick={() => setMore(false)}>
                {n.icon}
                <span>{n.label}</span>
                <Count n={waits[n.path]} />
              </a>
            ))}
            <button className="side-item" onClick={() => void signOut()}>
              {Icon.out}
              <span>Sign out</span>
            </button>
          </nav>
        </Dialog>
      ) : null}
    </div>
  );
}

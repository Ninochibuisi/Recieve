import { Logo, LogoIcon } from "./logo";
import { useEffect, useState } from "react";
import { api, ApiError, passkeysWork, whenSignedOut, type Me } from "./api";
import { Activity, Overview } from "./screens/home";
import { NewProject } from "./screens/new-project";
import { ProjectDetail } from "./screens/project";
import { Projects } from "./screens/projects";
import { Approvals } from "./screens/approvals";
import { Businesses } from "./screens/businesses";
import { Disputes } from "./screens/disputes";
import { Partners } from "./screens/partners";
import { Reports } from "./screens/reports";
import { Security } from "./screens/security";
import { Button, Field, Icon, StepUpHost, Toasts } from "./ui";

/* ---------- tiny hash router ---------- */

export function useRoute(): string {
  const [r, setR] = useState(location.hash.slice(1) || "/");
  useEffect(() => {
    const on = () => {
      setR(location.hash.slice(1) || "/");
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return r;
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
      This browser can't use passkeys. Open the dashboard in an up-to-date Safari, Chrome, Edge or Firefox.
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
            Only the owners of this Recievr can open it, with their passkey. Every sign-in is recorded.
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
        <p className="signin-foot">This link works once and expires 30 minutes after it was made.</p>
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
            You need both the code from your authenticator app and one of the recovery codes you saved. Then you can add a new passkey. Every owner is told.
          </p>
        </div>
        <Problem error={error} />
        <Field label="Email">{(id) => <input id={id} className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />}</Field>
        <Field label="Code from your authenticator app">
          {(id) => <input id={id} className="input code-input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} required />}
        </Field>
        <Field label="Recovery code" hint="One of the ten codes shown when you were added. Each works once.">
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
      <aside className="rail" aria-label="Main">
        <a className="brand" href="#/" aria-label="Recievr overview">
          <LogoIcon size={40} />
        </a>
        <nav>
          {nav.map((n) => (
            <a key={n.path} href={`#${n.path}`} className={`rail-item ${n.on ? "on" : ""}`} aria-current={n.on ? "page" : undefined} aria-label={n.label}>
              {n.icon}
              <span className="rail-tip">{n.label}</span>
            </a>
          ))}
        </nav>
        <div className="rail-foot">
          <a className="rail-item add" href="#/new" aria-label="Add project">
            {Icon.plus}
            <span className="rail-tip">Add project</span>
          </a>
          <button className="rail-item" onClick={() => void signOut()} aria-label="Sign out">
            {Icon.out}
            <span className="rail-tip">Sign out</span>
          </button>
        </div>
      </aside>

      <header className="topbar">
        <div className="topbar-in">
          <a className="brand" href="#/">
            <Logo height={22} />
          </a>
          <span />
          <div className="topbar-tools">
            <Button kind="black" className="btn-sm add-top" onClick={() => go("/new")}>
              Add project
            </Button>
            <span className="who">
              <span className="avatar" aria-hidden>
                {email.charAt(0)}
              </span>
              <span>{email}</span>
            </span>
            <a className="btn btn-sun btn-sm only-phone" href="#/new" aria-label="Add project">
              {Icon.plus}
            </a>
            <button className="btn btn-soft btn-sm only-phone" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main className="main" id="main">
        {testServer && (
          <div className="notice tone-warn test-server" role="status">
            <strong>Test server.</strong> Every project and payment here is test mode. No real money moves.
          </div>
        )}
        {page}
      </main>

      <nav className={`tabbar-wrap ${typing ? "typing" : ""}`} aria-label="Main">
        <ul className="tabbar">
          {nav.map((n) => (
            <li key={n.path}>
              <a href={`#${n.path}`} className={n.on ? "on" : undefined} aria-current={n.on ? "page" : undefined}>
                {n.icon}
                <span>{n.label}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}

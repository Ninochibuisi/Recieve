import { useEffect, useState } from "react";
import { api, ApiError, whenSignedOut } from "./api";
import { Activity, Overview } from "./screens/home";
import { NewProject } from "./screens/new-project";
import { ProjectDetail } from "./screens/project";
import { Projects } from "./screens/projects";
import { Button, Field, StepUpHost, Toasts } from "./ui";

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
  const [state, setState] = useState<"checking" | "in" | "out">("checking");
  useEffect(() => {
    whenSignedOut(() => setState("out"));
    api.me().then(
      (r) => setState(r.signedIn ? "in" : "out"),
      () => setState("out"),
    );
  }, []);
  return (
    <Toasts>
      <StepUpHost>{state === "checking" ? <div className="boot" /> : state === "out" ? <SignIn onIn={() => setState("in")} /> : <Shell onOut={() => setState("out")} />}</StepUpHost>
    </Toasts>
  );
}

function Mark() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden>
      <rect x="1" y="1" width="22" height="22" rx="7" fill="currentColor" />
      <path d="M15.5 8.6a4.4 4.4 0 1 0 0 6.8" stroke="var(--surface)" strokeWidth="2.2" fill="none" strokeLinecap="round" />
    </svg>
  );
}

function SignIn({ onIn }: { onIn: () => void }) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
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
            await api.login(password, code);
            setPassword("");
            onIn();
          } catch (err) {
            setError(err instanceof ApiError ? err.message : "Couldn't sign in.");
            setCode("");
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="brand">
          <Mark />
          <span>Covanto</span>
          <span className="brand-tag">Owner</span>
        </div>
        <div>
          <h1 className="h1">Sign in</h1>
          <p className="muted">Only you can open this. Every sign-in and change is recorded.</p>
        </div>
        {error ? (
          <div className="notice tone-bad" role="alert">
            {error}
          </div>
        ) : null}
        <Field label="Password">{(id) => <input id={id} className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />}</Field>
        <Field label="Code from your authenticator app">
          {(id) => <input id={id} className="input code-input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} required />}
        </Field>
        <Button kind="black" className="btn-lg btn-block" busy={busy} disabled={!password || code.length !== 6}>
          Sign in
        </Button>
        <p className="muted small">No sign-in yet? On the server, run <code className="mono">pnpm covanto owner setup</code>.</p>
      </form>
    </main>
  );
}

function Shell({ onOut }: { onOut: () => void }) {
  const route = useRoute();
  const parts = route.split("/").filter(Boolean);
  const section = parts[0] ?? "";
  const nav = [
    { path: "/", label: "Overview", on: section === "" },
    { path: "/projects", label: "Projects", on: section === "projects" || section === "new" },
    { path: "/activity", label: "Activity", on: section === "activity" },
  ];
  let page;
  if (section === "projects" && parts[1]) page = <ProjectDetail id={parts[1]} tab={parts[2] ?? "payments"} />;
  else if (section === "projects") page = <Projects />;
  else if (section === "new") page = <NewProject />;
  else if (section === "activity") page = <Activity />;
  else page = <Overview />;
  return (
    <div className="app">
      <aside className="side">
        <a className="brand" href="#/">
          <Mark />
          <span>Covanto</span>
          <span className="brand-tag">Owner</span>
        </a>
        <nav className="nav" aria-label="Main">
          {nav.map((n) => (
            <a key={n.path} href={`#${n.path}`} className={n.on ? "on" : undefined} aria-current={n.on ? "page" : undefined}>
              {n.label}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <Button kind="black" className="btn-block" onClick={() => go("/new")}>
            Add project
          </Button>
          <button
            className="link"
            onClick={async () => {
              await api.logout().catch(() => {});
              onOut();
            }}
          >
            Sign out
          </button>
        </div>
      </aside>
      <main className="main" id="main">
        {page}
      </main>
    </div>
  );
}

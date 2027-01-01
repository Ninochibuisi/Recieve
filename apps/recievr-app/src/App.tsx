import { store } from "./local";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, cancelled, passkeysWork, whenSignedOut, type Me, type SignInStep } from "./api";
import { ConfirmHost, ResetPassword, SignInSecondStep, useEmailLink } from "./auth";
import { live, site } from "./site";
import { forget } from "./cache";
import { Logo } from "./logo";
import { Button, CodeSheet, Field, Problem } from "./ui";

// Someone signing in doesn't download the dashboard, and someone signed in starts on it at once.
const Dashboard = lazy(() => import("./dashboard").then((m) => ({ default: m.Dashboard })));

/* ---------- a small path router ---------- */

export function usePath(): string {
  const [p, setP] = useState(location.pathname);
  useEffect(() => {
    const on = () => setP(location.pathname);
    window.addEventListener("popstate", on);
    window.addEventListener("recievr:nav", on);
    return () => {
      window.removeEventListener("popstate", on);
      window.removeEventListener("recievr:nav", on);
    };
  }, []);
  return p;
}
export function nav(path: string, replace = false) {
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  window.scrollTo(0, 0);
  window.dispatchEvent(new Event("recievr:nav"));
}
export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  return (
    <a
      href={to}
      className={className}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        nav(to);
      }}
    >
      {children}
    </a>
  );
}


const message = (e: unknown, fallback: string) => (cancelled(e) ? null : e instanceof ApiError ? e.message : fallback);

/* ---------- app ---------- */

export function App() {
  return (
    <>
      <Routes />
      <ConfirmHost />
    </>
  );
}

/** The first look at who is signed in, started before anything is drawn. */
let first: Promise<Me> | null = null;
export function startUp(): void {
  first = api.me();
  first.catch(() => undefined);
  // Signed in here before: very likely still.
  if (store.get("recievr.here") === "1") void import("./dashboard").catch(() => undefined);
}

function Routes() {
  const [me, setMe] = useState<Me | null | "checking">("checking");
  const path = usePath();
  const refresh = () => {
    const ask = first ?? api.me();
    first = null;
    return ask.then(
      (m) => (store.set("recievr.here", "1"), setMe(m)),
      () => (store.set("recievr.here", null), setMe(null)),
    );
  };
  useEffect(() => {
    whenSignedOut(() => setMe(null));
    void refresh();
  }, []);

  if (me === "checking") return <div className="boot" />;
  if (path === "/recover/cancel") return <RecoverCancel />;
  if (me?.session === "recovery") return <RecoveryAddPasskey onDone={() => setMe(null)} />;
  if (me) {
    if (path === "/invite" || store.get("recievr.invite", sessionStorage)) return <JoinInvite onDone={refresh} />;
    if (path !== "/") {
      nav("/", true);
      return null;
    }
    return (
      <Suspense fallback={<div className="boot" />}>
        <Dashboard me={me} refresh={refresh} onOut={() => (forget(), setMe(null))} />
      </Suspense>
    );
  }
  if (path === "/signup") return <SignUp onIn={refresh} />;
  if (path === "/recover") return <Recover onIn={refresh} />;
  if (path === "/reset")
    return (
      <AuthFrame title="Reset your password">
        <ResetPassword email={store.get("recievr.email") ?? ""} onDone={() => nav("/signin")} />
      </AuthFrame>
    );
  if (path === "/invite") return <InviteGate />;
  if (path !== "/signin") {
    nav("/signin", true);
    return null;
  }
  return <SignIn onIn={refresh} />;
}

/* ---------- the frame every signed-out page shares ---------- */


function AuthFrame({ title, lede, steps, at, children, aside }: { title: string; lede?: ReactNode; steps?: string[]; at?: number; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="auth">
      <header className="auth-top">
        <a className="auth-brand" href="https://recievr.com" aria-label="Recievr home">
          <Logo height={22} />
        </a>
        {live() ? null : <span className="mode-tag">Test mode</span>}
      </header>
      <main className="auth-main">
        <section className="auth-col">
          <h1 className="auth-title">{title}</h1>
          {lede ? <p className="auth-lede">{lede}</p> : null}
          {children}
        </section>
        {steps ? (
          <aside className="auth-side" aria-label="Steps">
            <ol className="steps">
              {steps.map((s, i) => (
                <li key={s} className={i < (at ?? 0) ? "done" : i === at ? "now" : ""} aria-current={i === at ? "step" : undefined}>
                  <span className="step-n num">{String(i + 1).padStart(2, "0")}</span>
                  <span>{s}</span>
                </li>
              ))}
            </ol>
            {aside}
          </aside>
        ) : aside ? (
          <aside className="auth-side">{aside}</aside>
        ) : null}
      </main>
    </div>
  );
}

/* ---------- sign-up ---------- */

type SignUpStep = { at: "details" } | { at: "code"; email: string } | { at: "codes"; codes: string[] } | { at: "protect" };

function SignUp({ onIn }: { onIn: () => void }) {
  const [step, setStep] = useState<SignUpStep>({ at: "details" });
  const [email, setEmail] = useState(() => new URLSearchParams(location.search).get("email") ?? "");
  const [password, setPassword] = useState("");
  const [business, setBusiness] = useState("");
  const [code, setCode] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e, fallback));
    } finally {
      setBusy(false);
    }
  };

  if (step.at === "details")
    return (
      <AuthFrame title="Create your Recievr account">
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const r = await api.signupStart(email.trim());
              setNote(r.sent);
              setCode("");
              setStep({ at: "code", email: email.trim().toLowerCase() });
            }, "Couldn't send the code. Try again.");
          }}
        >
          <Field label="Work email">{(id) => <input id={id} className="input" type="email" inputMode="email" autoComplete="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@yourshop.com" autoFocus />}</Field>
          <Field label="Password" hint="At least 10 characters.">
            {(id, d) => <input id={id} aria-describedby={d} className="input" type="password" autoComplete="new-password" required minLength={10} maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} />}
          </Field>
          <Field label="Business name">
            {(id) => <input id={id} className="input" autoComplete="organization" maxLength={60} value={business} onChange={(e) => setBusiness(e.target.value)} placeholder="Northwind Audio" />}
          </Field>
          <Problem error={error} />
          <Button kind="light" busy={busy} type="submit">
            Create account
          </Button>
          <p className="aside-line">
            Have an account? <Link to="/signin">Sign in</Link>
          </p>
        </form>
      </AuthFrame>
    );

  if (step.at === "code")
    return (
      <AuthFrame title="Check your inbox" lede={<>Enter the code sent to <strong>{step.email}</strong>.</>}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const v = await api.signupVerify(step.email, code.replace(/\D/g, ""));
              const r = await api.signupPassword(v.ticket, password, business.trim());
              store.set("recievr.email", r.email);
              setStep({ at: "codes", codes: r.recoveryCodes });
            }, "Couldn't check the code. Try again.");
          }}
        >
          <Field label="Code">{(id) => <input id={id} className="input code-input num" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" autoFocus />}</Field>
          {note && !error ? <p className="aside-line">{note}</p> : null}
          <Problem error={error} />
          <Button kind="light" busy={busy} type="submit">
            Continue
          </Button>
          <p className="aside-line">
            No email?{" "}
            <button type="button" className="linkish" onClick={() => void run(async () => setNote((await api.signupStart(step.email)).sent), "Couldn't send the code.")}>
              Send a new code
            </button>{" "}
            or{" "}
            <button type="button" className="linkish" onClick={() => (setError(null), setStep({ at: "details" }))}>
              go back
            </button>
          </p>
        </form>
      </AuthFrame>
    );

  if (step.at === "codes")
    return (
      <AuthFrame title="Save your recovery codes" lede="For if you lose access. Each works once.">
        <div className="stack">
          <CodeSheet codes={step.codes} />
          <label className="check">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
            <span>I've saved these somewhere safe</span>
          </label>
          <Button kind="light" disabled={!saved} onClick={() => setStep({ at: "protect" })}>
            Continue
          </Button>
        </div>
      </AuthFrame>
    );

  return (
    <AuthFrame title="Add a passkey" lede="Sign in with your fingerprint, face or device PIN.">
      <div className="stack">
        <Problem error={error} />
        {passkeysWork() ? (
          <Button
            kind="light"
            busy={busy}
            onClick={() =>
              void run(async () => {
                await api.addPasskey(await api.proof());
                onIn();
              }, "Couldn't add it. Try again later in Security.")
            }
          >
            Add a passkey
          </Button>
        ) : null}
        <Button kind="ghost-ink" onClick={onIn}>
          Skip for now
        </Button>
      </div>
    </AuthFrame>
  );
}

/* ---------- sign-in ---------- */

function SignIn({ onIn }: { onIn: () => void }) {
  const [email, setEmail] = useState(() => store.get("recievr.email") ?? "");
  const [password, setPassword] = useState("");
  const [step, setStep] = useState<SignInStep | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const link = useEmailLink();
  const done = new URLSearchParams(location.search).get("recovered") === "1";
  useEffect(() => {
    if (link.done) onIn();
  }, [link.done]);
  const run = async (fn: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e, fallback));
    } finally {
      setBusy(false);
    }
  };
  if (link.state === "checking") return <AuthFrame title="Signing you in">{null}</AuthFrame>;
  if (step?.next === "passkey")
    return (
      <AuthFrame title="Confirm it's you">
        <div className="stack">
          <Problem error={error} />
          <Button kind="light" busy={busy} onClick={() => void run(async () => (await api.signInPasskeyStep(step), onIn()), "That passkey wasn't accepted.")}>
            Use my passkey
          </Button>
          <Button kind="ghost-ink" onClick={() => void run(async () => setStep(await api.signInEmailInstead(step.flow)), "Couldn't send the email.")}>
            Email me a sign-in link instead
          </Button>
        </div>
      </AuthFrame>
    );
  if (step)
    return (
      <AuthFrame title={step.next === "authenticator" ? "One more step" : "Check your inbox"}>
        <SignInSecondStep first={step} email={email.trim()} onIn={onIn} onBack={() => (setStep(null), setPassword(""))} />
      </AuthFrame>
    );
  return (
    <AuthFrame title="Sign in">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            store.set("recievr.email", email.trim());
            const r = await api.signInPassword(email.trim(), password);
            setStep(r);
            if (r.next === "passkey" && passkeysWork()) {
              // Ask for the passkey straight away; the button stays for a second try.
              try {
                await api.signInPasskeyStep(r);
                onIn();
              } catch (e) {
                if (!cancelled(e)) setError(message(e, "That passkey wasn't accepted."));
              }
            }
          }, "Couldn't sign in.");
        }}
      >
        {done ? (
          <div className="notice tone-ok" role="status">
            Your new passkey is saved. Sign in with it.
          </div>
        ) : null}
        {link.error ? (
          <div className="notice tone-warn" role="alert">
            {link.error}
          </div>
        ) : null}
        <Field label="Email">{(id) => <input id={id} className="input" type="email" inputMode="email" autoComplete="email webauthn" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}</Field>
        <Field label="Password">{(id) => <input id={id} className="input" type="password" autoComplete="current-password" required maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} />}</Field>
        <Problem error={error} />
        <Button kind="light" busy={busy} type="submit">
          Sign in
        </Button>
        {passkeysWork() ? (
          <Button
            kind="ghost-ink"
            onClick={() =>
              void run(async () => {
                await api.signIn(email.trim());
                store.set("recievr.email", email.trim());
                onIn();
              }, "Couldn't sign in with a passkey.")
            }
          >
            Sign in with a passkey instead
          </Button>
        ) : null}
        <p className="aside-line">
          <Link to="/reset">Forgot password</Link> · <Link to="/recover">Lost access</Link>
        </p>
        <p className="aside-line">
          No account? <Link to="/signup">Create one</Link>
        </p>
      </form>
    </AuthFrame>
  );
}

/* ---------- recovery ---------- */

type Pending = { email: string; resume: string; readyAt: string };
const pending = (): Pending | null => {
  try {
    return JSON.parse(store.get("recievr.recovery") ?? "null") as Pending | null;
  } catch {
    return null;
  }
};

function Recover({ onIn }: { onIn: () => void }) {
  const [waiting, setWaiting] = useState<Pending | null>(pending);
  const [email, setEmail] = useState(() => store.get("recievr.email") ?? "");
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState("");
  const [rc, setRc] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  const run = async (fn: () => Promise<void>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e, fallback));
    } finally {
      setBusy(false);
    }
  };

  if (waiting) {
    const ready = Date.parse(waiting.readyAt) <= Date.now();
    return (
      <AuthFrame
        title={ready ? "Your recovery is ready" : "Recovery has started"}
        lede={
          ready ? (
            <>Add a passkey on this device to finish.</>
          ) : (
            <>
              Recovery takes 72 hours. Come back to this browser after <strong>{new Date(waiting.readyAt).toLocaleString()}</strong>. We've emailed {waiting.email} with a link to cancel if this wasn't you.
            </>
          )
        }
      >
        <div className="stack">
          <p className="aside-line">Keys and payouts stay locked until then.</p>
          <Problem error={error} />
          {ready ? (
            <Button
              kind="light"
              busy={busy}
              onClick={() =>
                void run(async () => {
                  await api.recoverFinish(waiting.resume);
                  onIn();
                }, "Couldn't continue the recovery.")
              }
            >
              Continue
            </Button>
          ) : null}
          <Button
            kind="ghost-ink"
            onClick={() => {
              store.set("recievr.recovery", null);
              setWaiting(null);
            }}
          >
            Forget this recovery on this browser
          </Button>
        </div>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame title="Recover your account" lede="You'll need your email and a recovery code.">
      {!sent ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api.recoverCode(email.trim());
              setSent(true);
            }, "Couldn't send the code.");
          }}
        >
          <Field label="Email">{(id) => <input id={id} className="input" type="email" autoComplete="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}</Field>
          <Problem error={error} />
          <Button kind="light" busy={busy} type="submit">
            Email me a code
          </Button>
          <p className="aside-line">
            Still have your passkey? <Link to="/signin">Sign in</Link>
          </p>
        </form>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const r = await api.recoverStart(email.trim(), code.replace(/\D/g, ""), rc.trim());
              const p = { email: email.trim(), resume: r.resume, readyAt: r.readyAt };
              store.set("recievr.recovery", JSON.stringify(p));
              setWaiting(p);
            }, "Couldn't start the recovery.");
          }}
        >
          <p className="aside-line">If {email.trim()} has an account, a code is on its way. It works for 10 minutes.</p>
          <Field label="Code from the email">{(id) => <input id={id} className="input code-input num" inputMode="numeric" autoComplete="one-time-code" maxLength={7} required value={code} onChange={(e) => setCode(e.target.value)} autoFocus />}</Field>
          <Field label="One of your recovery codes" hint="Like abcd-efgh-ijkl-mnop">
            {(id, d) => <input id={id} aria-describedby={d} className="input mono" autoComplete="off" spellCheck={false} maxLength={40} required value={rc} onChange={(e) => setRc(e.target.value)} />}
          </Field>
          <Problem error={error} />
          <Button kind="light" busy={busy} type="submit">
            Start recovery
          </Button>
        </form>
      )}
    </AuthFrame>
  );
}

function RecoveryAddPasskey({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AuthFrame title="Add a passkey to finish" lede="Other sessions end once it's saved.">
      <div className="stack">
        <Problem error={error} />
        <Button
          kind="light"
          busy={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await api.addPasskey();
              store.set("recievr.recovery", null);
              nav("/signin?recovered=1", true);
              onDone();
            } catch (e) {
              setError(message(e, "That passkey couldn't be saved. Try again."));
            } finally {
              setBusy(false);
            }
          }}
        >
          Add a passkey on this device
        </Button>
      </div>
    </AuthFrame>
  );
}

function RecoverCancel() {
  const [token] = useState(() => {
    const t = location.hash.slice(1);
    if (t) history.replaceState(null, "", "/recover/cancel");
    return t;
  });
  const [state, setState] = useState<"ask" | "done">("ask");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(token ? null : "This link is missing its code. Open it again from the email.");
  if (state === "done")
    return (
      <AuthFrame title="Recovery cancelled" lede="Sign in and make new recovery codes in Security.">
        <Link to="/signin" className="btn btn-light">
          Sign in
        </Link>
      </AuthFrame>
    );
  return (
    <AuthFrame title="Cancel this recovery?" lede="Someone started recovering your account. Cancel it if it wasn't you.">
      <div className="stack">
        <Problem error={error} />
        <Button
          kind="light"
          busy={busy}
          disabled={!token}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await api.recoverCancel(token);
              setState("done");
            } catch (e) {
              setError(message(e, "Couldn't cancel it. Sign in and cancel it from Security."));
            } finally {
              setBusy(false);
            }
          }}
        >
          Cancel the recovery
        </Button>
      </div>
    </AuthFrame>
  );
}

/* ---------- invitations ---------- */

function InviteGate() {
  return (
    <AuthFrame title="You're invited" lede="Sign in or create an account with the invited address.">
      <div className="stack">
        <Link to="/signin" className="btn btn-light">
          Sign in
        </Link>
        <Link to="/signup" className="btn btn-ghost-ink">
          Create an account
        </Link>
      </div>
    </AuthFrame>
  );
}

function JoinInvite({ onDone }: { onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const t = store.get("recievr.invite", sessionStorage);
    store.set("recievr.invite", null, sessionStorage);
    if (!t) {
      nav("/", true);
      return;
    }
    api.acceptInvite(t).then(
      (r) => {
        store.set("recievr.org", r.org.id);
        nav("/", true);
        onDone();
      },
      (e) => setError(message(e, "Couldn't join the team.")),
    );
  }, []);
  return (
    <AuthFrame title="Joining the team">
      <div className="stack">
        <Problem error={error} />
        {error ? (
          <Link to="/" className="btn btn-light">
            Go to your dashboard
          </Link>
        ) : (
          <p className="aside-line">One moment.</p>
        )}
      </div>
    </AuthFrame>
  );
}


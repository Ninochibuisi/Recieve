import { store } from "./local";
import { useEffect, useState, type ReactNode } from "react";
import { api, ApiError, cancelled, passkeysWork, whenSignedOut, type Me, type SignInStep } from "./api";
import { ConfirmHost, ResetPassword, SignInSecondStep, useEmailLink } from "./auth";
import { Dashboard } from "./dashboard";
import { live } from "./site";
import { Logo } from "./logo";
import { Button, CodeSheet, Field, Problem } from "./ui";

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

function Routes() {
  const [me, setMe] = useState<Me | null | "checking">("checking");
  const path = usePath();
  const refresh = () => api.me().then(setMe, () => setMe(null));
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
    return <Dashboard me={me} refresh={refresh} onOut={() => setMe(null)} />;
  }
  if (path === "/signup") return <SignUp onIn={refresh} />;
  if (path === "/recover") return <Recover onIn={refresh} />;
  if (path === "/reset")
    return (
      <AuthFrame title="Reset your password" lede="We'll email you a code. If you added an authenticator app, you'll need it too.">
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

const SIGNUP_STEPS = ["Your email", "The code we send", "How you'll sign in", "Recovery codes"];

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

const WHY = (
  <div className="why">
    <p className="why-h">Sign in your way</p>
    <p>Use a passkey (your face, fingerprint or device PIN), a password with a code, or a link we email you. You can add an authenticator app any time for extra protection.</p>
  </div>
);

/* ---------- sign-up ---------- */

type SignUpStep = { at: "email" } | { at: "code"; email: string } | { at: "business"; email: string; ticket: string } | { at: "codes"; codes: string[]; passkey: boolean } | { at: "second" } | { at: "protect" };
type Way = "passkey" | "password" | "email";

function SignUp({ onIn }: { onIn: () => void }) {
  const [step, setStep] = useState<SignUpStep>({ at: "email" });
  const [email, setEmail] = useState(() => new URLSearchParams(location.search).get("email") ?? "");
  const [code, setCode] = useState("");
  const [business, setBusiness] = useState("");
  const [way, setWay] = useState<Way>(() => (passkeysWork() ? "passkey" : "password"));
  const [password, setPassword] = useState("");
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

  if (step.at === "email")
    return (
      <AuthFrame
        title="Create your Recievr account"
        lede="Accept crypto payments from customers anywhere, paid out straight to your own wallet. It takes about two minutes."
        steps={SIGNUP_STEPS}
        at={0}
        aside={WHY}
      >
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
          <Problem error={error} />
          <Button kind="light" busy={busy} type="submit">
            Email me a code
          </Button>
          <p className="aside-line">
            Have an account? <Link to="/signin">Sign in</Link>
          </p>
        </form>
      </AuthFrame>
    );

  if (step.at === "code")
    return (
      <AuthFrame title="Check your inbox" lede={<>We sent a 6-digit code to <strong>{step.email}</strong>. It works for 10 minutes.</>} steps={SIGNUP_STEPS} at={1} aside={WHY}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const r = await api.signupVerify(step.email, code.replace(/\D/g, ""));
              setStep({ at: "business", email: step.email, ticket: r.ticket });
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
            <button
              type="button"
              className="linkish"
              onClick={() =>
                void run(async () => {
                  setNote((await api.signupStart(step.email)).sent);
                }, "Couldn't send the code.")
              }
            >
              Send a new code
            </button>{" "}
            or{" "}
            <button type="button" className="linkish" onClick={() => setStep({ at: "email" })}>
              use a different email
            </button>
          </p>
        </form>
      </AuthFrame>
    );

  if (step.at === "business")
    return (
      <AuthFrame title="How you'll sign in" lede="Pick what suits you. You can add more ways later in Security." steps={SIGNUP_STEPS} at={2} aside={WHY}>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const r = way === "passkey" ? await api.signupPasskey(step.ticket, business.trim()) : await api.signupPassword(step.ticket, way === "password" ? password : null, business.trim());
              store.set("recievr.email", r.email);
              store.set("recievr.way", way);
              setStep({ at: "codes", codes: r.recoveryCodes, passkey: way === "passkey" });
            }, way === "passkey" ? "That passkey couldn't be saved. Try again, or pick another way." : "Couldn't create the account. Try again.");
          }}
        >
          <Field label="Business name" hint="Shown to your team and in invitations. Letters and numbers, no web address.">
            {(id, d) => <input id={id} aria-describedby={d} className="input" autoComplete="organization" maxLength={60} value={business} onChange={(e) => setBusiness(e.target.value)} placeholder="Northwind Audio" autoFocus />}
          </Field>
          <fieldset className="choices">
            <legend className="label">Sign in with</legend>
            {passkeysWork() ? (
              <label className="choice">
                <input type="radio" name="way" checked={way === "passkey"} onChange={() => setWay("passkey")} />
                <span>
                  <strong>A passkey</strong> <span className="badge tone-ok">Recommended</span>
                  <br />
                  <span className="muted small">Your face, fingerprint or device PIN. Nothing to remember.</span>
                </span>
              </label>
            ) : null}
            <label className="choice">
              <input type="radio" name="way" checked={way === "password"} onChange={() => setWay("password")} />
              <span>
                <strong>A password</strong>
                <br />
                <span className="muted small">Then a code from your email, or from an authenticator app if you add one.</span>
              </span>
            </label>
            <label className="choice">
              <input type="radio" name="way" checked={way === "email"} onChange={() => setWay("email")} />
              <span>
                <strong>A link we email you</strong>
                <br />
                <span className="muted small">Nothing to remember. Each sign-in sends a code and a link to your inbox.</span>
              </span>
            </label>
          </fieldset>
          {way === "password" ? (
            <Field label="Password" hint="At least 10 characters. A few unrelated words together work well.">
              {(id, d) => <input id={id} aria-describedby={d} className="input" type="password" autoComplete="new-password" required minLength={10} maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} />}
            </Field>
          ) : null}
          <Problem error={error} />
          <Button kind="light" busy={busy} type="submit">
            {way === "passkey" ? "Create passkey" : "Create account"}
          </Button>
        </form>
      </AuthFrame>
    );

  if (step.at === "codes")
    return (
      <AuthFrame title="Save your recovery codes" lede="If you ever lose access, one of these codes and your email get you back in. Each code works once." steps={SIGNUP_STEPS} at={3}>
        <div className="stack">
          <CodeSheet codes={step.codes} />
          <label className="check">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
            <span>I've saved these somewhere safe, away from this device</span>
          </label>
          <Button kind="light" disabled={!saved} onClick={() => setStep(step.passkey ? { at: "second" } : { at: "protect" })}>
            Continue
          </Button>
        </div>
      </AuthFrame>
    );

  if (step.at === "protect")
    return (
      <AuthFrame title="Add extra protection" lede="Recommended, not required. A passkey or an authenticator app keeps your account safe even if someone gets into your email or learns your password.">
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
                }, "That passkey couldn't be added. You can add one later in Security.")
              }
            >
              Add a passkey
            </Button>
          ) : null}
          <Button kind="ghost-ink" onClick={() => (store.set("recievr.protect", "security"), onIn())}>
            Set up an authenticator app
          </Button>
          <Button kind="ghost-ink" onClick={onIn}>
            Skip for now
          </Button>
          <p className="aside-line">You can do this any time from Security.</p>
        </div>
      </AuthFrame>
    );

  return (
    <AuthFrame title="Add a second passkey" lede="A passkey on a second device, like your phone or a security key, means losing one device never locks you out.">
      <div className="stack">
        <Problem error={error} />
        <Button
          kind="light"
          busy={busy}
          onClick={() =>
            void run(async () => {
              await api.addPasskey(await api.proof());
              onIn();
            }, "That passkey couldn't be added. You can add one later in Security.")
          }
        >
          Add another passkey
        </Button>
        <Button kind="ghost-ink" onClick={onIn}>
          Later
        </Button>
        <p className="aside-line">To use your phone, pick the option to use another device when your browser asks.</p>
      </div>
    </AuthFrame>
  );
}

/* ---------- sign-in ---------- */

function SignIn({ onIn }: { onIn: () => void }) {
  const [email, setEmail] = useState(() => store.get("recievr.email") ?? "");
  const [way, setWay] = useState<Way>(() => {
    const w = store.get("recievr.way");
    return w === "password" || w === "email" || (w === "passkey" && passkeysWork()) ? w : passkeysWork() ? "passkey" : "password";
  });
  const [password, setPassword] = useState("");
  const [second, setSecond] = useState<SignInStep | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const link = useEmailLink();
  const done = new URLSearchParams(location.search).get("recovered") === "1";
  useEffect(() => {
    if (link.done) onIn();
  }, [link.done]);
  const step = second ?? link.step;
  if (link.state === "checking") return <AuthFrame title="Signing you in">{null}</AuthFrame>;
  if (step)
    return (
      <AuthFrame title={step.next === "authenticator" ? "One more step" : "Check your inbox"}>
        <SignInSecondStep first={step} email={email.trim()} onIn={onIn} onBack={() => (setSecond(null), location.reload())} />
      </AuthFrame>
    );
  const ways: { id: Way; label: string }[] = [...(passkeysWork() ? [{ id: "passkey" as const, label: "Passkey" }] : []), { id: "password", label: "Password" }, { id: "email", label: "Email link" }];
  return (
    <AuthFrame title="Sign in" aside={WHY}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            store.set("recievr.email", email.trim());
            if (way === "passkey") {
              await api.signIn(email.trim());
              store.set("recievr.way", "passkey");
              onIn();
            } else {
              const r = way === "password" ? await api.signInPassword(email.trim(), password) : await api.signInEmail(email.trim());
              store.set("recievr.way", way);
              setSecond(r);
            }
          } catch (err) {
            setError(message(err, "Couldn't sign in."));
          } finally {
            setBusy(false);
          }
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
        <div className="seg" role="tablist" aria-label="Sign in with">
          {ways.map((w) => (
            <button key={w.id} type="button" role="tab" aria-selected={way === w.id} className={`seg-b ${way === w.id ? "on" : ""}`} onClick={() => (setWay(w.id), setError(null))}>
              {w.label}
            </button>
          ))}
        </div>
        <Field label="Email">{(id) => <input id={id} className="input" type="email" inputMode="email" autoComplete={way === "passkey" ? "email webauthn" : "email"} required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />}</Field>
        {way === "password" ? <Field label="Password">{(id) => <input id={id} className="input" type="password" autoComplete="current-password" required maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} />}</Field> : null}
        <Problem error={error} />
        <Button kind="light" busy={busy} type="submit">
          {way === "passkey" ? "Sign in with passkey" : way === "password" ? "Continue" : "Email me a sign-in link"}
        </Button>
        <p className="aside-line">
          New to Recievr? <Link to="/signup">Create an account</Link>
        </p>
        <p className="aside-line">
          {way === "password" ? (
            <>
              Forgot your password? <Link to="/reset">Reset it</Link>
            </>
          ) : (
            <>
              Lost access? <Link to="/recover">Recover your account</Link>
            </>
          )}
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
            <>Add a passkey on this device to finish. Then you'll sign in with it.</>
          ) : (
            <>
              For your safety, recovery takes 72 hours. You can continue from this browser after <strong>{new Date(waiting.readyAt).toLocaleString()}</strong>. We've emailed {waiting.email} with a link to cancel if this wasn't you.
            </>
          )
        }
      >
        <div className="stack">
          <p className="aside-line">Until then, keys, addresses and payouts on the account are locked.</p>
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
    <AuthFrame title="Recover your account" lede="For when you've lost every device with your passkey. You'll need one of your recovery codes and your email.">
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
    <AuthFrame title="Add a passkey to finish" lede="This is the only thing recovery can do. Once it's saved, every other session ends and you sign in with the new passkey.">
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
      <AuthFrame title="Recovery cancelled" lede="Nobody can use it now. Sign in with your passkey and make new recovery codes in Security, because the one used is gone.">
        <Link to="/signin" className="btn btn-light">
          Sign in
        </Link>
      </AuthFrame>
    );
  return (
    <AuthFrame title="Cancel this recovery?" lede="Someone started recovering your Recievr account. If it wasn't you, cancel it. Your passkeys keep working either way.">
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
    <AuthFrame title="You're invited" lede="Sign in, or start an account, with the address the invitation was sent to. You'll join the team right after.">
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


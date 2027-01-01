import { useState } from "react";
import { api, type Account, type Partner } from "../api";
import { Address, Button, Dialog, Empty, Field, money, SecretReveal, units, useLoad, useStepUp, useToast } from "../ui";

const METHOD: Record<string, string> = { pix: "Pix", spei: "SPEI", sepa_instant: "Instant transfer", faster_payments: "Faster Payments", upi: "UPI", imps: "IMPS", bi_fast: "BI-FAST", instapay: "InstaPay", promptpay: "PromptPay", paynow: "PayNow", pesalink: "PesaLink", nip: "Instant transfer", gip: "Instant transfer", payshap: "PayShap" };
const place = (code: string) => new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;

/** The people who take local money. Added by us, after checking who they are. */
export function Partners() {
  const { data, error, reload } = useLoad(() => api.partners());
  const stepUp = useStepUp();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [key, setKey] = useState<{ name: string; value: string } | null>(null);
  const [limiting, setLimiting] = useState<Partner | null>(null);
  if (error) return <div className="notice tone-bad">{error}</div>;
  if (!data) return <div className="loading" aria-busy="true" />;
  const shown = data.partners.filter((p) => p.status !== "removed");
  const change = (p: Partner, status: Partner["status"], title: string, detail: string, confirm: string) =>
    stepUp({ title, detail, confirm, danger: status === "removed", run: async (proof) => (await api.changePartner(p.id, { status }, proof), await reload()) });
  return (
    <div className="page narrow">
      <header className="page-head">
        <div>
          <p className="eyebrow">Local payments</p>
          <h1 className="h1">Partners</h1>
        </div>
        <Button kind="black" onClick={() => setAdding(true)}>
          Add partner
        </Button>
      </header>
      {!shown.length ? <Empty title="No partners yet" /> : null}
      {shown.map((p) => (
        <section className="panel" key={p.id} aria-label={p.name}>
          <div className="panel-head">
            <h2 className="h2">{p.name}</h2>
            <span className={`badge tone-${p.status === "paused" ? "warn" : p.online ? "ok" : "idle"}`}>{p.status === "paused" ? "Paused" : p.online ? "Online" : "Offline"}</span>
          </div>
          <div className="trio">
            <div>
              <span className="label">Ready</span>
              <p className="side-value num">{p.funds ? `$${units(p.funds.free)}` : "…"}</p>
            </div>
            <div>
              <span className="label">In use</span>
              <p className="side-value num">{p.funds ? `$${units(p.funds.held)}` : "…"}</p>
            </div>
            <div>
              <span className="label">Completed</span>
              <p className="side-value num">{p.done.toLocaleString("en-US")}</p>
            </div>
          </div>
          <dl className="facts gap-top">
            <dt>Where</dt>
            <dd>{place(p.country)}</dd>
            <dt>Limit</dt>
            <dd>{p.limitCents ? `${money(p.limitCents)} an order` : "By record"}</dd>
            {p.missed + p.lost ? (
              <>
                <dt>Record</dt>
                <dd>
                  {p.missed} slow, {p.lost} decided against
                </dd>
              </>
            ) : null}
            <dt>Wallet</dt>
            <dd>
              <Address value={p.wallet} short />
            </dd>
          </dl>
          <div className="row end gap-top">
            <Button onClick={() => setLimiting(p)}>Limit</Button>
            <Button onClick={() => stepUp({ title: `New key for ${p.name}?`, detail: "The old one stops working now.", confirm: "Make key", run: async (proof) => setKey({ name: p.name, value: (await api.partnerKey(p.id, proof)).key }) })}>New key</Button>
            {p.status === "paused" ? (
              <>
                <Button kind="danger" disabled={p.open > 0} onClick={() => change(p, "removed", `Remove ${p.name}?`, "They can't come back. Their dollars stay in their wallet's control.", "Remove")}>
                  Remove
                </Button>
                <Button kind="black" onClick={() => change(p, "active", `Resume ${p.name}?`, "", "Resume")}>
                  Resume
                </Button>
              </>
            ) : (
              <Button onClick={() => change(p, "paused", `Pause ${p.name}?`, "No new orders. Open ones still finish.", "Pause")}>Pause</Button>
            )}
          </div>
        </section>
      ))}
      {adding ? (
        <Add
          countries={data.countries}
          onClose={() => setAdding(false)}
          onAdd={(p) => {
            setAdding(false);
            stepUp({ title: `Add ${p.name}?`, confirm: "Add partner", run: async (proof) => (setKey({ name: p.name, value: (await api.addPartner(p, proof)).key }), await reload()) });
          }}
        />
      ) : null}
      {limiting ? (
        <Limit
          p={limiting}
          onClose={() => setLimiting(null)}
          onSet={(limitCents) => {
            const p = limiting;
            setLimiting(null);
            stepUp({ title: `Change ${p.name}'s limit?`, confirm: "Save", run: async (proof) => (await api.changePartner(p.id, { limitCents }, proof), toast("Saved."), await reload()) });
          }}
        />
      ) : null}
      {key ? <SecretReveal title={`${key.name}'s key`} intro="Shown once. Give it to them in person or by secure message." secrets={[{ label: "App key", value: key.value, where: "They paste it into the partner app." }]} onDone={() => setKey(null)} /> : null}
    </div>
  );
}

function Limit({ p, onClose, onSet }: { p: Partner; onClose: () => void; onSet: (cents: number | null) => void }) {
  const [v, setV] = useState(p.limitCents ? String(p.limitCents / 100) : "");
  const cents = Math.round(Number(v) * 100);
  return (
    <Dialog title="Most per order" onClose={onClose}>
      <form className="stack" onSubmit={(e) => (e.preventDefault(), onSet(v.trim() ? cents : null))}>
        <Field label="Dollars" hint="Empty: set by their record.">
          {(id, d) => <input id={id} aria-describedby={d} className="input" inputMode="decimal" value={v} onChange={(e) => setV(e.target.value)} />}
        </Field>
        <div className="row end">
          <Button kind="black" disabled={!!v.trim() && !(cents >= 100)}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Add({ countries, onClose, onAdd }: { countries: { code: string; currency: string; methods: string[] }[]; onClose: () => void; onAdd: (p: { name: string; country: string; wallet: string; accounts: Account[] }) => void }) {
  const [f, setF] = useState({ name: "", country: countries[0]?.code ?? "", wallet: "", bank: "", number: "", holder: "", method: "" });
  const [met, setMet] = useState(false);
  const c = countries.find((x) => x.code === f.country);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const method = c?.methods.includes(f.method) ? f.method : (c?.methods[0] ?? "");
  const text = (k: "name" | "wallet" | "bank" | "number" | "holder", label: string, mono = false) => <Field label={label}>{(id) => <input id={id} className={`input ${mono ? "mono" : ""}`} required maxLength={100} value={f[k]} onChange={set(k)} />}</Field>;
  return (
    <Dialog title="Add partner" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          onAdd({ name: f.name.trim(), country: f.country, wallet: f.wallet.trim(), accounts: [{ method, bank: f.bank.trim(), number: f.number.trim(), holder: f.holder.trim() }] });
        }}
      >
        {text("name", "Full name")}
        <Field label="Country">
          {(id) => (
            <select id={id} className="input" value={f.country} onChange={set("country")}>
              {countries.map((x) => (
                <option key={x.code} value={x.code}>
                  {place(x.code)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Paid by">
          {(id) => (
            <select id={id} className="input" value={method} onChange={set("method")}>
              {c?.methods.map((x) => (
                <option key={x} value={x}>
                  {METHOD[x] ?? x}
                </option>
              ))}
            </select>
          )}
        </Field>
        {text("bank", "Bank")}
        {text("number", "Account number or ID")}
        {text("holder", "Name on the account")}
        {text("wallet", "Their wallet", true)}
        <label className="check">
          <input type="checkbox" checked={met} onChange={(e) => setMet(e.target.checked)} />
          <span>I've checked their ID</span>
        </label>
        <div className="row end">
          <Button kind="black" disabled={!met}>
            Continue
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

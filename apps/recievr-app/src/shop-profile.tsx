/** How the business looks on its sale pages and checkout: logo, a few words, social accounts. */
import { useState } from "react";
import { api, ApiError, cancelled, type Project } from "./api";
import { Pictures } from "./pictures";
import { Button, Field, Problem } from "./ui";

const SOCIAL = [["instagram", "Instagram"], ["tiktok", "TikTok"], ["x", "X"]] as const;

export function ShopProfile({ org, project, onProject }: { org: string; project: Project; onProject: (p: Project) => void }) {
  const [f, setF] = useState(project.profile);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<Project["profile"]>) => (setSaved(false), setError(null), setF((x) => ({ ...x, ...patch })));
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const clean = Object.fromEntries(Object.entries(f).filter(([, v]) => typeof v === "string" && v.trim())) as Project["profile"];
      const r = await api.setProfile(org, project.id, clean);
      onProject(r.project);
      setF(r.project.profile);
      setSaved(true);
    } catch (e) {
      if (!cancelled(e)) setError(e instanceof ApiError ? e.message : "Couldn't save your shop profile.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="panel stack"
      data-testid="shop-profile"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div>
        <h2 className="h2">Shop profile</h2>
        <p className="muted small">Shown on your sale pages. Your logo also shows at checkout.</p>
      </div>
      <Pictures org={org} project={project.id} label="Logo" hint="Shown in a circle, so a square picture works best." ids={f.logo ? [f.logo] : []} max={1} side={400} round onChange={(ids) => setF((x) => { setSaved(false); const { logo: _was, ...rest } = x; return ids[0] ? { ...rest, logo: ids[0] } : rest; })} />
      <Field label="About your shop" hint="Optional. Up to 300 characters.">{(id, d) => <textarea id={id} aria-describedby={d} className="input area" maxLength={300} value={f.about ?? ""} onChange={(e) => set({ about: e.target.value })} />}</Field>
      <div className="row">
        {SOCIAL.map(([k, name]) => (
          <Field key={k} label={name}>{(id, d) => <input id={id} aria-describedby={d} className="input" maxLength={40} placeholder="@yourshop" autoComplete="off" autoCapitalize="off" spellCheck={false} value={f[k] ?? ""} onChange={(e) => set({ [k]: e.target.value })} />}</Field>
        ))}
      </div>
      <Problem error={error} />
      <div className="row">
        <Button kind="ink" type="submit" busy={busy}>
          Save shop profile
        </Button>
        {saved ? <span className="muted small" role="status">Saved</span> : null}
      </div>
    </form>
  );
}

/** Photos and logos: made small and turned into JPEG here, before anything leaves the person's device. */
import { useEffect, useId, useState } from "react";
import { api, ApiError, cancelled } from "./api";
import { Button, Problem } from "./ui";

const MAX_BYTES = 280_000;

/** A file as a small JPEG, in base64. See-through parts turn white. */
async function shrink(file: File, side: number): Promise<string> {
  const pic = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => null);
  if (!pic) throw new Error("That file isn't a picture this browser can open. Try a JPEG or PNG.");
  for (let max = side; max >= 200; max = Math.round(max * 0.8)) {
    const k = Math.min(1, max / Math.max(pic.width, pic.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(pic.width * k));
    c.height = Math.max(1, Math.round(pic.height * k));
    const g = c.getContext("2d");
    if (!g) break;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(pic, 0, 0, c.width, c.height);
    for (const q of [0.86, 0.72]) {
      const data = c.toDataURL("image/jpeg", q).split(",")[1] ?? "";
      if (data.length * 0.75 <= MAX_BYTES) return data;
    }
  }
  throw new Error("That picture couldn't be made small enough. Try another one.");
}

/** Pictures already shown once, so moving around the dashboard doesn't fetch them again. */
const seen = new Map<string, string>();

export function Picture({ org, project, id, alt, className }: { org: string; project: string; id: string; alt: string; className?: string }) {
  const [data, setData] = useState(seen.get(id));
  useEffect(() => {
    let on = true;
    setData(seen.get(id));
    if (!seen.has(id)) void api.image(org, project, id).then((r) => (seen.set(id, r.data), on && setData(r.data)), () => undefined);
    return () => void (on = false);
  }, [org, project, id]);
  return data ? <img className={className} src={`data:image/jpeg;base64,${data}`} alt={alt} /> : <span className={`${className ?? ""} pic-wait`} role="img" aria-label={alt} />;
}

export function Pictures({ org, project, label, hint, ids, max, side, round, onChange }: { org: string; project: string; label: string; hint: string; ids: string[]; max: number; side: number; round?: boolean; onChange: (ids: string[]) => void }) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async (files: File[]) => {
    setBusy(true);
    setError(null);
    let now = ids;
    try {
      for (const f of files.slice(0, max === 1 ? 1 : max - ids.length)) {
        const data = await shrink(f, side);
        const r = await api.addImage(org, project, data);
        seen.set(r.id, data);
        now = max === 1 ? [r.id] : [...now, r.id];
        onChange(now);
      }
    } catch (e) {
      if (!cancelled(e)) setError(e instanceof ApiError || e instanceof Error ? e.message : "Couldn't add the picture.");
    } finally {
      setBusy(false);
    }
  };
  const full = max > 1 && ids.length >= max;
  return (
    <div className="stack-sm">
      <span className="strong small" id={`${id}-l`}>{label}</span>
      {ids.length ? (
        <ul className="pics" aria-labelledby={`${id}-l`}>
          {ids.map((p, i) => (
            <li key={p}>
              <Picture org={org} project={project} id={p} alt={max === 1 ? label : `Photo ${i + 1}`} className={round ? "pic pic-round" : "pic"} />
              <Button type="button" kind="ghost" className="btn-sm" aria-label={max === 1 ? `Remove ${label.toLowerCase()}` : `Remove photo ${i + 1}`} onClick={() => onChange(ids.filter((x) => x !== p))}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {full ? null : (
        <div className="row">
          <label className={`btn btn-soft btn-sm pic-add${busy ? " is-busy" : ""}`}>
            {busy ? "Adding…" : max === 1 ? (ids.length ? "Change" : "Choose a picture") : ids.length ? "Add another photo" : "Add photos"}
            <input type="file" accept="image/*" multiple={max > 1} disabled={busy} aria-label={label} aria-describedby={`${id}-h`} onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ""; if (f.length) void add(f); }} />
          </label>
        </div>
      )}
      <span className="muted small" id={`${id}-h`}>{hint}</span>
      <Problem error={error} />
    </div>
  );
}

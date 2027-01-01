/** A shop's card in this app: see brand/pass.ts. */
import { ART_BOX, art, finish as finishOf } from "../../../brand/pass";
import type { Project } from "./api";

export const finish = (p: Project) => finishOf(p.id, p.settings?.color);

export const Art = ({ id }: { id: string }) => (
  <svg className="pass-art" viewBox={ART_BOX} preserveAspectRatio="xMaxYMid slice" fill="currentColor" aria-hidden="true">
    {art(id).map((b) => (
      <rect key={`${b.x}.${b.y}`} {...b} width="20" height="20" rx="5" />
    ))}
  </svg>
);

export const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

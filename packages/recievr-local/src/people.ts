/**
 * Who is paying. An outside identity service checks the document and the face; we keep only the name, a stable id and
 * that it was checked. Nothing typed into a checkout is ever a name we trust.
 *
 * The service's own message that a check finished is only a hint. What counts is its answer when we ask.
 */
import { randomBytes } from "node:crypto";
import { LocalError } from "./desk.js";
import type { LocalStore } from "./store.js";

export type IdAnswer =
  | { state: "waiting" }
  /** Not clear, refused, under age, or on a sanctions list. We don't say which to the person checking out. */
  | { state: "no" }
  /** `person`: the same for the same human at every shop, so limits hold. `clear`: screened against sanctions lists. */
  | { state: "yes"; person: string; name: string; clear: boolean };

export interface IdentityService {
  /** Starts a check under our reference and returns the page to send the person to. */
  start(ref: string, returnTo: string): Promise<{ url: string }>;
  read(ref: string): Promise<IdAnswer>;
}

export type IdCheck = { checkoutId: string; ref: string; tries: number; startedAt: Date; result?: { state: "no" } | { state: "yes"; person: string; name: string } };
export type Person = { id: string; name: string };

const TRIES = 3;
const LAST = 24 * 60 * 60_000;

export class People {
  constructor(private readonly p: { store: LocalStore; service: IdentityService; now(): Date }) {}

  /** The page where they prove who they are. A few tries for each checkout. */
  async start(checkoutId: string, returnTo: string): Promise<{ url: string }> {
    const was = await this.p.store.idCheck(checkoutId);
    if (was?.result?.state === "yes") throw new LocalError("BUSY", "You've already confirmed who you are.");
    if (was && was.tries >= TRIES) throw new LocalError("WAIT", "We couldn't confirm who you are. Pay another way.");
    const ref = `id_${randomBytes(18).toString("base64url")}`;
    await this.p.store.putIdCheck({ checkoutId, ref, tries: (was?.tries ?? 0) + 1, startedAt: this.p.now() });
    const { url } = await this.p.service.start(ref, returnTo);
    if (!/^https:\/\//.test(url)) throw new Error("the identity service gave a page that isn't https");
    return { url };
  }

  async state(checkoutId: string): Promise<"needed" | "waiting" | "no" | "yes"> {
    const c = await this.look(checkoutId);
    return !c ? "needed" : (c.result?.state ?? "waiting");
  }

  async find(checkoutId: string): Promise<Person | null> {
    const r = (await this.look(checkoutId))?.result;
    return r?.state === "yes" ? { id: r.person, name: r.name } : null;
  }

  private async look(checkoutId: string): Promise<IdCheck | null> {
    const c = await this.p.store.idCheck(checkoutId);
    if (!c || this.p.now().getTime() - c.startedAt.getTime() > LAST) return null;
    if (c.result) return c;
    const a = await this.p.service.read(c.ref).catch(() => ({ state: "waiting" }) as const);
    if (a.state === "waiting") return c;
    const name = a.state === "yes" ? a.name.trim().replace(/\s+/g, " ") : "";
    const ok = a.state === "yes" && a.clear === true && name.length > 1 && name.length <= 200 && a.person.length > 0 && a.person.length <= 200;
    const next: IdCheck = { ...c, result: ok ? { state: "yes", person: (a as { person: string }).person, name } : { state: "no" } };
    await this.p.store.putIdCheck(next);
    return next;
  }
}

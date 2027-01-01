/** What needs this person, in one place: behind the bell, with the first one shown on Home. */
import { useState } from "react";
import type { Me, OrgRef, Sale } from "./api";
import { Icon } from "./icons";
import { store } from "./local";
import { Dialog, when } from "./ui";
import { PAYMENT_STATE, usd } from "./words";

export type Look = Omit<Sale, "at"> & { state: string };
export type Need = { id: string; title: string; text: string; href?: string; tone: "bad" | "warn" | "idle"; later?: () => void };

export function needs({ me, org, look, live, refresh }: { me: Me; org: OrgRef | undefined; look: Look[]; live: boolean; refresh: () => void }): Need[] {
  const out: Need[] = [];
  if (live && org?.review === "declined") out.push({ id: "review", title: "Live payments are paused", text: "Your business details need a change.", href: "#/business", tone: "bad" });
  for (const p of look) out.push({ id: p.id, title: `${PAYMENT_STATE[p.state]?.label ?? "Needs a look"}, ${usd(p.amountCents)}`, text: p.reference, href: `#/payments/${p.project}/${p.id}`, tone: p.state === "failed" ? "bad" : "warn" });
  if (me.holdUntil) out.push({ id: "hold", title: `Money changes are paused until ${when(me.holdUntil)}`, text: "A safety wait after your password reset.", tone: "warn" });
  if (!me.passkeys.length && !me.authenticator) {
    if (store.get("recievr.protect.later") !== me.email) out.push({ id: "protect", title: "Add extra protection (recommended)", text: "Takes a minute.", href: "#/security", tone: "idle", later: () => (store.set("recievr.protect.later", me.email), refresh()) });
  } else if (me.addSecondPasskey && me.passkeys.length === 1 && !me.authenticator) out.push({ id: "second", title: "Add a second passkey", text: "Lose your only device and recovery takes 72 hours.", href: "#/security", tone: "idle" });
  return out;
}

function Row({ n, onGo }: { n: Need; onGo?: () => void }) {
  const inner = (
    <>
      <span className={`need-mark tone-${n.tone}`} aria-hidden />
      <span className="grow">
        <span className="need-title">{n.title}</span>
        <span className="need-text">{n.text}</span>
      </span>
    </>
  );
  return (
    <div className="need">
      {n.href ? (
        <a className="need-go" href={n.href} onClick={onGo}>
          {inner}
          <span className="list-go">{Icon.chevron}</span>
        </a>
      ) : (
        <div className="need-go">{inner}</div>
      )}
      {n.later ? (
        <button type="button" className="need-later" onClick={n.later}>
          Not now
        </button>
      ) : null}
    </div>
  );
}

export function Bell({ list }: { list: Need[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="round" aria-haspopup="dialog" aria-label={list.length ? `Needs you: ${list.length}` : "Nothing needs you"} onClick={() => setOpen(true)}>
        {Icon.bell}
        {list.length ? <span className="count">{list.length > 9 ? "9+" : list.length}</span> : null}
      </button>
      {open ? (
        <Dialog title="Needs you" onClose={() => setOpen(false)}>
          {list.length ? list.map((n) => <Row key={n.id} n={n} onGo={() => setOpen(false)} />) : <p className="muted">All clear.</p>}
        </Dialog>
      ) : null}
    </>
  );
}

/** Home shows the most important one. The rest wait behind the bell. */
export function FirstNeed({ list }: { list: Need[] }) {
  const n = list[0];
  return n ? (
    <div className="tray">
      <Row n={n} />
    </div>
  ) : null;
}

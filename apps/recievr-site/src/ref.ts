/**
 * A shop's referral code arrives as ?ref=CODE on any page. It is kept for
 * this visit and added to sign-up and sign-in, so the referring shop is
 * credited. Only the exact code shape is accepted; anything else is dropped.
 */
export const REF_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

type Store = Pick<Storage, "getItem" | "setItem">;
type Doc = Pick<Document, "querySelectorAll">;

export function readRef(search: string, store: Store): string | null {
  let fromUrl: string | null = null;
  try {
    fromUrl = new URLSearchParams(search).get("ref");
  } catch {
    fromUrl = null;
  }
  const code = fromUrl?.trim().toUpperCase() ?? null;
  if (code && REF_RE.test(code)) {
    try {
      store.setItem("recievr.ref", code);
    } catch {
      /* private mode: the code still goes into this page's links */
    }
    return code;
  }
  let saved: string | null = null;
  try {
    saved = store.getItem("recievr.ref");
  } catch {
    saved = null;
  }
  return saved && REF_RE.test(saved) ? saved : null;
}

export function keepRef(search: string, store: Store, doc: Doc): string | null {
  const code = readRef(search, store);
  if (!code) return null;
  doc.querySelectorAll<HTMLInputElement>("input[data-ref]").forEach((i) => {
    i.value = code;
    i.disabled = false;
  });
  doc.querySelectorAll<HTMLAnchorElement>("a[data-keep-ref]").forEach((a) => {
    const u = new URL(a.href);
    u.searchParams.set("ref", code);
    a.href = u.toString();
  });
  return code;
}

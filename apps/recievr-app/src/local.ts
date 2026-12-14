/** Small things kept in the browser: the referral code, a pending invitation, a recovery in progress. */

export const store = {
  get(k: string, where: Storage = localStorage): string | null {
    try {
      return where.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string | null, where: Storage = localStorage) {
    try {
      if (v === null) where.removeItem(k);
      else where.setItem(k, v);
    } catch {
      /* private mode: fine */
    }
  },
};
// The referral code from the landing page travels through sign-up to the first project.
const params = new URLSearchParams(location.search);
if (params.get("ref") && /^[A-Za-z0-9_-]{3,40}$/.test(params.get("ref") as string)) store.set("recievr.ref", params.get("ref"));
export const referral = () => store.get("recievr.ref");
// Joining from an invitation: keep the link while the person signs in or up, and take it out of the address bar.
if (location.pathname === "/invite" && location.hash.length > 1) {
  store.set("recievr.invite", location.hash.slice(1), sessionStorage);
  history.replaceState(null, "", "/invite");
}


/**
 * The checkout talking to the real Covanto API.
 *
 * The checkout token arrives in the URL fragment (#cs_...), which browsers
 * never send to servers. It is moved to session storage and removed from the
 * address bar at once, so it doesn't sit in history, bookmarks or
 * screenshots. Every request sends it in a header; nothing else identifies
 * the session.
 */
import type { CheckoutApi, Mode, Progress, QuoteView, SessionView } from "./api";

const TOKEN_RE = /^cs_[A-Za-z0-9_-]{43}$/;

export function takeCheckoutToken(): string | null {
  const fromHash = location.hash.slice(1);
  const key = `covanto:token:${new URLSearchParams(location.search).get("session") ?? ""}`;
  if (TOKEN_RE.test(fromHash)) {
    try {
      sessionStorage.setItem(key, fromHash);
    } catch {
      /* storage unavailable: keep it in memory only */
    }
    history.replaceState(null, "", location.pathname + location.search);
    return fromHash;
  }
  try {
    const saved = sessionStorage.getItem(key);
    return saved && TOKEN_RE.test(saved) ? saved : null;
  } catch {
    return null;
  }
}

class ApiError extends Error {}

export function httpApi(token: string, base = ""): CheckoutApi {
  const call = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { "content-type": "application/json", "x-checkout-token": token, ...(init.headers ?? {}) },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    if (!res.ok) throw new ApiError(body?.error?.message ?? "Something went wrong. Try again.");
    return body as T;
  };

  return {
    session: () => call<SessionView>("/v1/checkout"),
    quote: (optionId: string, mode: Mode) => call<QuoteView>("/v1/checkout/quote", { method: "POST", body: JSON.stringify({ option_id: optionId, mode }) }),
    async payFromWallet() {
      throw Object.assign(new Error("Paying from a connected wallet isn't available yet. Send to an address instead."), { code: -1 });
    },
    watch(_quoteId: string, onProgress: (p: Progress) => void) {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = async () => {
        if (stopped) return;
        try {
          const r = await call<{ state: string; progress: Progress }>("/v1/checkout/status");
          if (stopped) return;
          onProgress(r.progress);
          // A short payment keeps being watched: a top-up finishes the order.
          if (["completed", "expired"].includes(r.progress.step)) return;
        } catch {
          /* offline or busy: try again next tick */
        }
        timer = setTimeout(tick, 3_000);
      };
      void tick();
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    },
    async checkToken() {
      return { ok: false as const, message: "Only listed tokens can be used right now." };
    },
  };
}

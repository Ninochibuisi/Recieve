/**
 * The checkout talking to the real Recievr API.
 *
 * The checkout token arrives in the URL fragment (#cs_...), which browsers
 * never send to servers. It is moved to session storage and removed from the
 * address bar at once, so it doesn't sit in history, bookmarks or
 * screenshots. Every request sends it in a header; nothing else identifies
 * the session.
 */
import { currentLang, say, t } from "./i18n";
import type { CheckoutApi, LocalView, Mode, Progress, QuoteView, ReceiptStatus, ReportAnswer, SessionView } from "./api";

const TOKEN_RE = /^cs_[A-Za-z0-9_-]{43}$/;

export function takeCheckoutToken(): string | null {
  const fromHash = location.hash.slice(1);
  const key = `recievr:token:${new URLSearchParams(location.search).get("session") ?? ""}`;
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
/** Nothing wrong with the checkout: this phone couldn't reach it. Worth trying again. */
export class NoConnection extends ApiError {}

type WalletTx = { chainId: number; approvals: { token: string; spender: string; amount: string; data: string }[]; to: string; data: string; value: string };

export function httpApi(token: string, base = ""): CheckoutApi {
  const call = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { "content-type": "application/json", "x-checkout-token": token, ...(init.headers ?? {}) },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    }).catch(() => {
      throw new NoConnection(t("Can't reach us right now. Check your connection and try again."));
    });
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    if (!res.ok) throw new ApiError(body?.error?.message ? say(body.error.message) : t("Something went wrong. Try again."));
    return body as T;
  };

  return {
    session: () => call<SessionView>("/v1/checkout"),
    report: (r) =>
      call<ReportAnswer>("/v1/checkout/report", {
        method: "POST",
        body: JSON.stringify({
          category: r.category,
          ...(r.txHash ? { tx_hash: r.txHash } : {}),
          ...(r.chain ? { chain: r.chain } : {}),
          ...(r.message ? { message: r.message } : {}),
          ...(r.contact ? { contact: r.contact } : {}),
          ...(r.askPerson ? { ask_person: true } : {}),
        }),
      }),
    emailReceipt: async (email, consent) => {
      const r = await call<{ receipt: ReceiptStatus | null }>("/v1/checkout/receipt", { method: "POST", body: JSON.stringify({ email, consent, lang: currentLang() }) });
      if (!r.receipt) throw new ApiError(t("Something went wrong. Try again."));
      return r.receipt;
    },
    setPayer: async (name, country) => {
      await call("/v1/checkout/payer", { method: "POST", body: JSON.stringify({ name, country }) });
    },
    proof: () => call<{ url: string }>("/v1/checkout/proof", { method: "POST", body: "{}" }),
    feedback: async (rating, comment) => {
      await call("/v1/checkout/feedback", { method: "POST", body: JSON.stringify({ rating, ...(comment ? { comment } : {}) }) });
    },
    card: {
      start: () => call<{ url: string }>("/v1/checkout/card", { method: "POST", body: "{}" }),
      status: async () => (await call<{ state: "none" | "open" | "paid" }>("/v1/checkout/card")).state,
      leave: async () => (await call<{ state: "free" | "paid" }>("/v1/checkout/card/leave", { method: "POST", body: "{}" })).state,
      finished: async () => {
        const { progress: p } = await call<{ progress: Progress }>("/v1/checkout/status");
        return p.step === "completed" ? { paidAt: p.paidAt } : null;
      },
    },
    local: {
      price: async (country) => (await call<{ price: { currency: string; amount: string } | null }>(`/v1/checkout/local/price?country=${country}`)).price,
      person: async () => (await call<{ person: "needed" | "waiting" | "no" | "yes" }>("/v1/checkout/local/person")).person,
      prove: () => call<{ url: string }>("/v1/checkout/local/person", { method: "POST", body: "{}" }),
      start: (country, agreed) => call<LocalView>("/v1/checkout/local", { method: "POST", body: JSON.stringify({ country, agreed }) }),
      status: () => call<LocalView>("/v1/checkout/local"),
      sent: () => call<LocalView>("/v1/checkout/local/sent", { method: "POST", body: "{}" }),
      finished: async () => {
        const { progress: p } = await call<{ progress: Progress }>("/v1/checkout/status");
        return p.step === "completed" ? { txHash: p.txHash, paidAt: p.paidAt } : null;
      },
    },
    quote: (optionId: string, mode: Mode) => call<QuoteView>("/v1/checkout/quote", { method: "POST", body: JSON.stringify({ option_id: optionId, mode }) }),
    async payFromWallet(_quoteId, wallet, onStage) {
      // The server builds the exact router call for this checkout's live quote.
      const tx = await call<WalletTx>("/v1/checkout/pay-tx", { method: "POST", body: "{}" });
      const hex = (n: string) => "0x" + BigInt(n).toString(16);
      const chainId = (await wallet.provider.request({ method: "eth_chainId" })) as string;
      if (BigInt(chainId) !== BigInt(tx.chainId)) throw Object.assign(new Error(t("Switch your wallet to the right network and try again.")), { code: -1 });
      if (tx.approvals.length) onStage("approving");
      for (const a of tx.approvals) {
        // Approve exactly this payment's amount, and only for the payment contract.
        await wallet.provider.request({ method: "eth_sendTransaction", params: [{ from: wallet.account, to: a.token, data: a.data }] });
      }
      const hash = await wallet.provider.request({
        method: "eth_sendTransaction",
        params: [{ from: wallet.account, to: tx.to, data: tx.data, ...(tx.value !== "0" ? { value: hex(tx.value) } : {}) }],
      });
      onStage("sent");
      return String(hash);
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
      return { ok: false as const, message: t("Only listed tokens can be used right now.") };
    },
  };
}

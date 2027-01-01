import type { Ask } from "@recievr/local/ask";
import type { Account } from "@recievr/local/match";

export type Config = { api: string; chain: string; contract: string; /** The dollar coin the contract takes. */ dollar: string };
export type Me = { name: string; country: string; currency: string; wallet: string; accounts: Account[]; status: string; rate: number; done: number; market: number | null; decimals: number; funds: { signer: string; free: string; held: string; maxOrder: string; maxDay: string } | null };
export type Order = { id: string; step: string; from: string; currency: string; amount: string; code: string; pay_by: string };
export type Question = { id: string; ask: Ask };
export type Arrival = "matched" | "send_back" | "being_checked" | "no_match" | "already_used";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Amounts come as text so none loses a digit. */
const revive = (a: Record<string, unknown>): Ask => {
  const t = a.terms as Record<string, unknown>;
  return { ...a, localAmount: BigInt(a.localAmount as string), terms: { ...t, amount: BigInt(t.amount as string) } } as unknown as Ask;
};

export function client(base: string, key: string) {
  const call = async <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${base}/v1/partner/${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, credentials: "omit", cache: "no-store", ...(body ? { body: JSON.stringify(body) } : {}) }).catch(() => {
      throw new ApiError(0, "No connection.");
    });
    const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    if (!res.ok) throw new ApiError(res.status, res.status === 401 ? "This key no longer works. Ask us for a new one." : (data?.error?.message ?? "Something went wrong."));
    return data as T;
  };
  return {
    me: () => call<Me>("GET", "me"),
    /** They accept that a bank may take a transfer back, and that the loss is theirs. No orders come before this. */
    agree: () => call("POST", "agree"),
    asks: async (): Promise<Question[]> => (await call<{ data: (Record<string, unknown> & { id: string })[] }>("GET", "asks")).data.map((x) => ({ id: x.id, ask: revive(x) })),
    answer: (id: string, signature: string) => call("POST", `asks/${id}`, { signature }),
    rate: (rate: number) => call("POST", "rate", { rate }),
    orders: async () => (await call<{ data: Order[] }>("GET", "orders")).data,
    arrived: async (x: { amount: string; currency: string; sender: string; code: string }) => (await call<{ result: Arrival }>("POST", "arrivals", { id: crypto.randomUUID(), amount: x.amount, currency: x.currency, sender: x.sender, text: x.code, at: new Date().toISOString() })).result,
  };
}
export type Client = ReturnType<typeof client>;

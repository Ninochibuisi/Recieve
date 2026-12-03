/**
 * Messages between the hosted checkout (inside an iframe) and the merchant's
 * page. Browser-safe: no Node imports.
 *
 * These messages drive the UI only. A merchant must fulfil an order from a
 * signed webhook or a server-side session lookup, never from a browser
 * message, which the customer's own browser could forge.
 */

export const EMBED_SOURCE = "recieve-checkout" as const;

export type EmbedMessage =
  | { source: typeof EMBED_SOURCE; type: "ready"; sessionId: string }
  | { source: typeof EMBED_SOURCE; type: "resize"; sessionId: string; height: number }
  | { source: typeof EMBED_SOURCE; type: "completed"; sessionId: string }
  | { source: typeof EMBED_SOURCE; type: "closed"; sessionId: string };

const TYPES = new Set(["ready", "resize", "completed", "closed"]);

/** Strict parse of an untrusted postMessage payload. */
export function parseEmbedMessage(data: unknown): EmbedMessage | null {
  if (!data || typeof data !== "object") return null;
  const m = data as Record<string, unknown>;
  if (m.source !== EMBED_SOURCE || typeof m.type !== "string" || !TYPES.has(m.type)) return null;
  if (typeof m.sessionId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(m.sessionId)) return null;
  if (m.type === "resize") {
    if (typeof m.height !== "number" || !Number.isFinite(m.height) || m.height < 0 || m.height > 4000) return null;
    return { source: EMBED_SOURCE, type: "resize", sessionId: m.sessionId, height: Math.round(m.height) };
  }
  return { source: EMBED_SOURCE, type: m.type as "ready" | "completed" | "closed", sessionId: m.sessionId };
}

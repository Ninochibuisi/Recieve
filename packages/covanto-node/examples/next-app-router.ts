/**
 * Next.js (app router) or any Web-standard runtime (Bun, Deno, Cloudflare,
 * Hono). Two routes: start a checkout, receive the result.
 *
 *   app/api/checkout/route.ts   -> export { startCheckout as POST }
 *   app/api/covanto/route.ts    -> export { covantoWebhook as POST }
 */
import { Covanto, CovantoError } from "../src/index.js";

const covanto = new Covanto({ apiKey: process.env.COVANTO_API_KEY as string, baseUrl: process.env.COVANTO_URL as string });

// Your own order store. Replace with your database.
declare const orders: {
  get(id: string): Promise<{ id: string; totalCents: number; status: "unpaid" | "paid"; covantoSessionId?: string } | null>;
  attachSession(id: string, sessionId: string): Promise<void>;
  markPaid(id: string, eventId: string): Promise<boolean>; // false if this event was already handled
};

export async function startCheckout(req: Request): Promise<Response> {
  const { orderId } = (await req.json()) as { orderId: string };
  const order = await orders.get(orderId);
  if (!order || order.status === "paid") return Response.json({ error: "nothing to pay" }, { status: 400 });
  // The price comes from your database, never from the browser.
  const checkout = await covanto.sessions.create({ amountCents: order.totalCents, reference: order.id, idempotencyKey: `checkout-${order.id}-${order.covantoSessionId ?? "first"}` });
  await orders.attachSession(order.id, checkout.id);
  return Response.json({ url: checkout.checkoutUrl });
}

export async function covantoWebhook(req: Request): Promise<Response> {
  const raw = await req.text(); // the raw body: verify before parsing
  try {
    const event = await covanto.webhooks.verify(raw, req.headers.get("covanto-signature"), process.env.COVANTO_WEBHOOK_SECRET as string);
    if (event.type === "checkout.session.completed") {
      // Don't trust the event alone for money: read the session back.
      const session = await covanto.sessions.retrieve(String(event.data.session_id));
      if (session.state === "settled" || session.state === "paid") await orders.markPaid(session.reference, event.id);
    }
    return new Response(null, { status: 204 });
  } catch (err) {
    if (err instanceof CovantoError && err.code.startsWith("WEBHOOK_")) return new Response(null, { status: 400 });
    return new Response(null, { status: 500 }); // Covanto retries later
  }
}

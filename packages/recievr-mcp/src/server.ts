/**
 * Recievr for AI assistants. A developer adds this server to their assistant
 * and says "add Recievr to my app"; the assistant gets the guide, code for the
 * developer's framework, a webhook checker and test-mode checkouts.
 *
 * It never touches money: live keys are refused, keys are read from the
 * environment the developer configured (never passed through the chat), and
 * live webhook events are not shown.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Recievr, RecievrError, verifyWebhook } from "@recievr/node";
import { z } from "zod";
import { GUIDE_SECTION_NAMES, guide, type GuideSection } from "./guide.js";
import { FRAMEWORKS, FRAMEWORK_NAMES, type Framework } from "./snippets.js";

export type Env = { RECIEVR_URL?: string; RECIEVR_API_KEY?: string; RECIEVR_WEBHOOK_SECRET?: string };

const TEST_KEY = /^rcsk_test_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}$/;
const LIVE_KEY = /^rc[sr]k_live_/;

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const refuse = (t: string) => ({ content: [{ type: "text" as const, text: t }], isError: true });

const SETUP = `Add these to this assistant's configuration for the Recievr server (not to the chat):
  RECIEVR_URL      optional: your own Recievr server (default https://pay.recievr.com)
  RECIEVR_API_KEY  a TEST secret key, rcsk_test_...`;

/** A client for test mode only, or the reason there isn't one. */
function testClient(env: Env, f?: typeof fetch): Recievr | string {
  const key = env.RECIEVR_API_KEY?.trim();
  if (!key) return `Test checkouts need a test key.\n${SETUP}`;
  if (LIVE_KEY.test(key)) return "This tool only works with test keys. A live key moves real money, so it stays on your server and never with an assistant. Set RECIEVR_API_KEY to an rcsk_test_ key here.";
  if (!TEST_KEY.test(key)) return `RECIEVR_API_KEY isn't a Recievr test secret key (rcsk_test_...).\n${SETUP}`;
  try {
    return new Recievr({ apiKey: key, ...(env.RECIEVR_URL ? { baseUrl: env.RECIEVR_URL } : {}), maxRetries: 1, ...(f ? { fetch: f } : {}) });
  } catch (err) {
    return `Can't use those settings: ${(err as Error).message}`;
  }
}

const why = (err: unknown) => (err instanceof RecievrError ? `${err.message} (${err.code})` : (err as Error).message);

/** Why a webhook signature didn't match, in the order the usual mistakes happen. */
async function diagnose(raw: string, header: string, secret: string, nowMs: number): Promise<string[]> {
  const hints: string[] = [];
  const t = /(?:^|,)\s*t=(\d{1,12})/.exec(header)?.[1];
  if (!t) return ["The header has no t= timestamp. Pass the recievr-signature header exactly as received."];
  if (!/v1=[0-9a-f]{64}/.test(header)) return ["The header has no v1= signature. Pass the recievr-signature header exactly as received."];
  const age = Math.round(nowMs / 1000 - Number(t));
  if (Math.abs(age) > 300) hints.push(`The delivery is ${age} seconds old; deliveries older than 5 minutes are refused as replays. Check the server clock, or test with a fresh delivery.`);
  const tryBody = async (b: string) => {
    try {
      await verifyWebhook(b, header, secret, 1e12, nowMs);
      return true;
    } catch {
      return false;
    }
  };
  if (await tryBody(raw.trim()) && raw.trim() !== raw) hints.push("The body matches once surrounding whitespace is removed: something added whitespace. Verify the exact bytes received.");
  try {
    const reserialised = JSON.stringify(JSON.parse(raw));
    if (reserialised !== raw) hints.push("The body you passed isn't byte for byte what a JSON encoder would produce. If your code parses the body and re-encodes it before verifying, verify the raw body instead.");
  } catch {
    hints.push("The body isn't valid JSON, so it isn't the raw delivery body.");
  }
  if (hints.length === 0) hints.push("The body and timestamp look right, so the secret is probably wrong: use the webhook signing secret of this project (not the API key), and during a secret change accept both the old and the new one.");
  return hints;
}

export function createServer(env: Env = process.env as Env, f?: typeof fetch, clock: () => number = Date.now): McpServer {
  const server = new McpServer({ name: "recievr", version: "0.1.0" }, { instructions: "Use recievr_guide before writing code. Fulfil orders from verified webhooks plus a read-back of the checkout, never from the browser. Keep keys in server environment variables. Test with recievr_create_test_checkout; live keys are refused." });

  server.registerTool(
    "recievr_guide",
    {
      title: "Recievr integration guide",
      description: `How to add Recievr crypto payments to an app: starting a checkout on the server, showing it, verifying webhooks, checkout states, testing and the go-live checklist. Optional section: ${GUIDE_SECTION_NAMES.join(", ")}.`,
      inputSchema: { section: z.enum(GUIDE_SECTION_NAMES as [GuideSection, ...GuideSection[]]).optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ section }) => text(guide(section)),
  );

  server.registerTool(
    "recievr_code",
    {
      title: "Recievr code for a framework",
      description: `Working server code for a framework: a route that starts a checkout and a webhook route that verifies the signature, de-duplicates and reads the checkout back. Frameworks: ${FRAMEWORK_NAMES.map((n) => `${n} (${FRAMEWORKS[n].label})`).join(", ")}. Adapt names to the project's own order store.`,
      inputSchema: { framework: z.enum(FRAMEWORK_NAMES as [Framework, ...Framework[]]) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ framework }) => {
      const fw = FRAMEWORKS[framework];
      return text(`${fw.label}\n\n\`\`\`${fw.lang}\n${fw.code}\`\`\``);
    },
  );

  server.registerTool(
    "recievr_node_sdk",
    {
      title: "Recievr server SDK for Node",
      description: "The full source of the Node server SDK: one TypeScript file with no dependencies. Save it in the project (for example lib/recievr.ts) when the framework snippets import it.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => text(await readFile(fileURLToPath(import.meta.resolve("@recievr/node")), "utf8")),
  );

  server.registerTool(
    "recievr_check_webhook",
    {
      title: "Check a Recievr webhook delivery",
      description: "Checks a webhook delivery against the project's signing secret (RECIEVR_WEBHOOK_SECRET in this assistant's configuration) and explains why it fails if it does. Pass the raw body exactly as received and the recievr-signature header. Test deliveries only.",
      inputSchema: { raw_body: z.string().max(256_000), signature_header: z.string().max(2_000) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ raw_body, signature_header }) => {
      const secret = env.RECIEVR_WEBHOOK_SECRET;
      if (!secret) return refuse("Set RECIEVR_WEBHOOK_SECRET in this assistant's configuration (the project's webhook signing secret), not in the chat.");
      try {
        const event = await verifyWebhook(raw_body, signature_header, secret, 300, clock());
        if (event.livemode) return refuse("The signature is good, but this is a live event. Live payment details stay on your server; check it there.");
        return text(`Signature good. Event ${event.id}, ${event.type}.\n\n${JSON.stringify(event.data, null, 2)}\n\nNext: de-duplicate on the event id, and for checkout.session.completed read the checkout back before fulfilling.`);
      } catch (err) {
        const hints = await diagnose(raw_body, signature_header, secret, clock());
        return refuse(`Not accepted: ${why(err)}.\n\n${hints.map((h) => `- ${h}`).join("\n")}`);
      }
    },
  );

  server.registerTool(
    "recievr_create_test_checkout",
    {
      title: "Create a test checkout",
      description: "Creates a test-mode checkout (no real money) with the test key in this assistant's configuration and returns its link, to try the payment flow end to end. Refuses live keys.",
      inputSchema: {
        amount_cents: z.number().int().min(100).max(1_000_000).describe("Whole US cents; 12900 is $129.00"),
        reference: z.string().min(1).max(120).describe("The order id this checkout is for"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ amount_cents, reference }) => {
      const client = testClient(env, f);
      if (typeof client === "string") return refuse(client);
      try {
        const c = await client.sessions.create({ amountCents: amount_cents, reference });
        return text(`Test checkout ${c.id} for $${(amount_cents / 100).toFixed(2)}, open until ${c.expiresAt}.\n\nOpen to pay with test coins: ${c.checkoutUrl}\n\nCheck its state with recievr_get_test_checkout.`);
      } catch (err) {
        return refuse(`Recievr refused: ${why(err)}`);
      }
    },
  );

  server.registerTool(
    "recievr_get_test_checkout",
    {
      title: "Read a test checkout",
      description: "Reads a test-mode checkout's state (open, confirming, paid, settled, expired and so on). Refuses live keys.",
      inputSchema: { session_id: z.string().regex(/^sess_[A-Za-z0-9_]{1,64}$/) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ session_id }) => {
      const client = testClient(env, f);
      if (typeof client === "string") return refuse(client);
      try {
        const s = await client.sessions.retrieve(session_id);
        return text(JSON.stringify({ id: s.id, state: s.state, amount_cents: s.amountCents, reference: s.reference, expires_at: s.expiresAt, paid_with: s.paidWith }, null, 2));
      } catch (err) {
        return refuse(`Recievr refused: ${why(err)}`);
      }
    },
  );

  return server;
}

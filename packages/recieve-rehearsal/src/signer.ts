/**
 * Stand-in for the signer service, for the rehearsal only. It does what the
 * real signer must: checks each request's signature and age, never acts on
 * the same request twice, and runs checkRelay before the relayer key pays
 * for a push. It holds no customer money; the relayer only pays network fees.
 *
 * Conversions and payouts from Recieve's own wallets are recorded and
 * refused: the rehearsal covers the tunnel, where nothing is held.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { checkRelay } from "@recieve/chain";
import type { Fork } from "./fork.js";

export type SignerLog = { path: string; body: Record<string, unknown>; outcome: string };

export function startSigner(opts: { port: number; key: string; cert: string; keyFile: string; fork: Fork; factory: string; relayer: string }) {
  const log: SignerLog[] = [];
  const done = new Map<string, string>();
  const server = createServer({ cert: readFileSync(opts.cert), key: readFileSync(opts.keyFile) }, (req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const reply = (code: number, body: unknown) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const path = req.url ?? "";
      const ts = String(req.headers["x-recieve-timestamp"] ?? "");
      const sig = String(req.headers["x-recieve-signature"] ?? "");
      const want = createHmac("sha256", opts.key).update(`${ts}.${path}.${raw}`).digest("hex");
      const fresh = Math.abs(Date.now() / 1000 - Number(ts)) <= 60;
      if (!fresh || sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) {
        log.push({ path, body: {}, outcome: "refused: bad signature or too old" });
        return reply(401, { error: "bad signature" });
      }
      const body = JSON.parse(raw) as Record<string, unknown>;
      const key = `${path}:${String(body.idempotencyKey)}`;
      const seen = done.get(key);
      if (seen) {
        log.push({ path, body, outcome: "repeat: same transaction" });
        return reply(200, { txHash: seen });
      }
      if (path !== "/v1/relay") {
        log.push({ path, body, outcome: "refused: rehearsal signer only relays tunnel pushes" });
        return reply(501, { error: "the rehearsal signer only relays tunnel pushes" });
      }
      log.push({ path, body, outcome: "received" });
      try {
      const tx = body.tx as { to: string; data: string; value: string };
      const check = checkRelay(opts.factory, { intent: body.intent as never, tokenIn: String(body.tokenIn), minOut: BigInt(String(body.minOut)), tx });
      if (!check.ok) {
        log.push({ path, body, outcome: `refused: ${check.reason}` });
        return reply(400, { error: check.reason });
      }
      try {
        const r = await Promise.race([opts.fork.send(opts.relayer, tx.to, tx.data), new Promise<never>((_, bad) => setTimeout(() => bad(new Error("no receipt after 60s")), 60_000))]);
        done.set(key, r.hash);
        log.push({ path, body, outcome: `${check.kind} sent${r.ok ? "" : " but reverted"}` });
        reply(200, { txHash: r.hash });
      } catch (err) {
        log.push({ path, body, outcome: `send failed: ${(err as Error).message}` });
        reply(502, { error: "send failed" });
      }
      } catch (err) {
        log.push({ path, body, outcome: `crashed: ${(err as Error).stack?.slice(0, 400)}` });
        reply(500, { error: "signer crashed" });
      }
    });
  });
  server.listen(opts.port, "127.0.0.1");
  return { log, close: () => server.close() };
}

/**
 * One public address in front of two separate servers: live and sandbox.
 * Each request goes to exactly one of them, picked from the credential it
 * carries. Anything it can't place is refused here, so an unknown or
 * malformed credential never reaches either server.
 *
 *   rcsk_live_ / rcrk_live_ key      -> live
 *   rcsk_test_ / rcrk_test_ key      -> sandbox
 *   x-checkout-token cs_test_...     -> sandbox
 *   x-checkout-token cs_...          -> live
 *   /v1/... with no credential       -> refused
 *   /l/plinkt_... (a test link)      -> sandbox; any other /l/ -> live
 *   /r/<id>.rfdt_... (a test refund) -> sandbox; any other /r/ -> live
 *   /p/<id>.prft_... (test proof)    -> sandbox; any other /p/ -> live
 *   /i/<id>.inct_... (test income)   -> sandbox; any other /i/ -> live
 *   page, assets, preflight          -> live, or the sandbox while live is down
 *
 * The checkout page, its assets and CORS preflights are the same on both
 * servers and carry no credential, so when live can't answer them (refused,
 * timed out, or a 502/503/504) the gateway asks the sandbox instead and keeps
 * doing so for a short while. Nothing that carries a key or a checkout token,
 * and nothing under /v1 other than a preflight, ever crosses over.
 *
 * The two servers share nothing else: own database, own keys, own process.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type Stack = "live" | "sandbox";
export type Route = { to: Stack; shared?: true } | { refuse: 401 | 404; code: string; message: string };

const LIVE_KEY = /^Bearer rc(?:sk|rk)_live_\S+$/;
const TEST_KEY = /^Bearer rc(?:sk|rk)_test_\S+$/;
const TOKEN = /^cs_[A-Za-z0-9_-]{43}$/;

/** Pure: which stack a request belongs to, from its method, path and headers alone. */
export function routeFor(method: string, path: string, headers: { authorization?: string | string[]; "x-checkout-token"?: string | string[] }): Route {
  const auth = headers.authorization;
  const tok = headers["x-checkout-token"];
  if (Array.isArray(auth) || Array.isArray(tok)) return { refuse: 401, code: "UNAUTHORIZED", message: "send one credential" };
  if (auth !== undefined && tok !== undefined) return { refuse: 401, code: "UNAUTHORIZED", message: "send one credential" };
  if (auth !== undefined) {
    if (LIVE_KEY.test(auth)) return { to: "live" };
    if (TEST_KEY.test(auth)) return { to: "sandbox" };
    return { refuse: 401, code: "UNAUTHORIZED", message: "invalid API key" };
  }
  if (tok !== undefined) {
    if (!TOKEN.test(tok)) return { refuse: 404, code: "NOT_FOUND", message: "checkout not found" };
    return { to: tok.startsWith("cs_test_") ? "sandbox" : "live" };
  }
  const p = path.split("?")[0] ?? "";
  if (method === "OPTIONS") return { to: "live", shared: true };
  if (p === "/v1" || p.startsWith("/v1/")) return { refuse: 401, code: "UNAUTHORIZED", message: "missing API key" };
  // Health checks describe live itself; answering them from the sandbox would hide an outage.
  if (p === "/healthz" || p === "/readyz") return { to: "live" };
  // Payment links name their stack, and never fall back: a live link must never open a test checkout.
  if (p.startsWith("/l/")) return { to: p.startsWith("/l/plinkt_") ? "sandbox" : "live" };
  // Refund links too: the other server would only say the link isn't active.
  if (p.startsWith("/r/")) return { to: /^\/r\/[^./]+\.rfdt_/.test(p) ? "sandbox" : "live" };
  // Proof of payment most of all: a live one is only ever answered by live.
  if (p.startsWith("/p/")) return { to: /^\/p\/[^./]+\.prft_/.test(p) ? "sandbox" : "live" };
  if (p.startsWith("/i/")) return { to: /^\/i\/[^./]+\.inct_/.test(p) ? "sandbox" : "live" };
  // Pictures on sale pages, like the pages themselves.
  if (p.startsWith("/img/")) return { to: p.startsWith("/img/imgt_") ? "sandbox" : "live" };
  if (method === "GET" || method === "HEAD") return { to: "live", shared: true };
  return { to: "live" };
}

export type GatewayOptions = {
  live: string;
  sandbox: string;
  /** Upper bound on a request body; both servers enforce their own too. */
  maxBodyBytes?: number;
  timeoutMs?: number;
  /** How long to send shared requests straight to the sandbox after live failed one. */
  liveDownMs?: number;
  /** How long live gets to answer a shared request before the sandbox is asked. */
  sharedTimeoutMs?: number;
};

const RETRY_ON = new Set([502, 503, 504]);

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]);

export function createGateway(opts: GatewayOptions): Server {
  const targets: Record<Stack, URL> = { live: new URL(opts.live), sandbox: new URL(opts.sandbox) };
  for (const t of Object.values(targets)) if (t.protocol !== "http:") throw new TypeError("upstreams are plain http on a private network; TLS ends in front of the gateway");
  if (targets.live.origin === targets.sandbox.origin) throw new TypeError("live and sandbox must be different servers");
  const maxBody = opts.maxBodyBytes ?? 1_000_000;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const liveDownMs = opts.liveDownMs ?? 15_000;
  const sharedTimeoutMs = opts.sharedTimeoutMs ?? 5_000;
  let liveDownUntil = 0;

  const refuse = (res: ServerResponse, status: number, code: string, message: string) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify({ error: { code, message } }));
  };

  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const r = routeFor(req.method ?? "GET", req.url ?? "/", req.headers as never);
    if ("refuse" in r) {
      req.resume();
      return refuse(res, r.refuse, r.code, r.message);
    }
    if (Number(req.headers["content-length"] ?? 0) > maxBody) {
      req.resume();
      return refuse(res, 413, "TOO_LARGE", "request too large");
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v;
    // Keep the visitor's address for rate limits: append the peer, as any proxy does.
    const peer = req.socket.remoteAddress ?? "";
    const prior = req.headers["x-forwarded-for"];
    headers["x-forwarded-for"] = prior ? `${Array.isArray(prior) ? prior.join(", ") : prior}, ${peer}` : peer;

    // A shared request (no body, no credential) may go to the sandbox when live can't answer it.
    const cl = req.headers["content-length"];
    const shared = r.shared === true && (cl === undefined || cl === "0") && req.headers["transfer-encoding"] === undefined;
    const first: Stack = shared && Date.now() < liveDownUntil ? "sandbox" : r.to;
    const send = (to: Stack, canRetry: boolean) => {
      const target = targets[to];
      const retry = () => {
        if (to === "live") liveDownUntil = Date.now() + liveDownMs;
        send("sandbox", false).end();
      };
      // A shared request that can still fall back gives live less time: a page should not hang on an outage.
      const up = httpRequest({ protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers, timeout: canRetry ? Math.min(timeoutMs, sharedTimeoutMs) : timeoutMs }, (ur) => {
        if (canRetry && RETRY_ON.has(ur.statusCode ?? 502)) {
          ur.resume();
          return retry();
        }
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !HOP.has(k)) out[k] = v;
        res.writeHead(ur.statusCode ?? 502, out);
        ur.pipe(res);
      });
      up.on("timeout", () => up.destroy(new Error("upstream timeout")));
      up.on("error", () => {
        if (canRetry && !res.headersSent) return retry();
        if (!res.headersSent) refuse(res, 502, "UNAVAILABLE", "try again shortly");
        else res.destroy();
      });
      return up;
    };
    if (shared) {
      // No body to forward: GET, HEAD and preflights only.
      req.resume();
      send(first, first === "live").end();
      return;
    }
    const up = send(r.to, false);
    let seen = 0;
    req.on("data", (c: Buffer) => {
      seen += c.length;
      if (seen > maxBody) {
        up.destroy();
        if (!res.headersSent) refuse(res, 413, "TOO_LARGE", "request too large");
        req.destroy();
      }
    });
    req.pipe(up);
  });
}

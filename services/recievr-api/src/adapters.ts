/** The engine's ports, wired to the real world. */
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFileSync, statSync } from "node:fs";
import { request } from "node:https";
import { SignerPending, type AddressScreeningPort, type ChainId, type ForwardPlan, type SignerPort, type Token, type TunnelIntent } from "@recievr/core";
import { isSolanaTxId, type AttestedAddress } from "@recievr/chain";
import type { Resolver, SqlClient, WebhookTransport } from "@recievr/engine";

/* ---------- signer ---------- */

/**
 * Client for the signer service: the only thing that moves funds. Requests
 * are HMAC-signed with a timestamp; the signer checks them against its own
 * policy and may refuse. On a private network, over mutual TLS (signerFetch).
 */
export type PreparedSwap = { to: string; data: string; value: bigint; approvals: { token: string; spender: string; amount: bigint; data: string }[]; minOut: bigint; deadline: number };

export type SignerApprovals = {
  approvals: { id: string; reason: string; summary: Record<string, string>; createdAt: string; expiresAt: string; challenge: string }[];
  credentials: string[];
  rpId: string;
};
export type SignerAssertion = { credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string };

/**
 * A fetch for the signer over mutual TLS: presents this server's client
 * certificate, trusts only the signer's own authority, TLS 1.3 only, never
 * follows a redirect, reads at most 1 MB of the reply.
 */
export function signerFetch(files: { cert: string; key: string; ca: string }): typeof fetch {
  const cert = readFileSync(files.cert);
  const key = readFileSync(files.key);
  const ca = readFileSync(files.ca);
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.protocol !== "https:") throw new Error("signer URL must be https");
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    return new Promise<Response>((resolve, reject) => {
      const req = request(
        {
          host: url.hostname,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: init?.method ?? "GET",
          headers: { ...headers, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) },
          cert,
          key,
          ca,
          minVersion: "TLSv1.3",
          rejectUnauthorized: true,
          agent: false,
          timeout: 15_000,
          ...(init?.signal ? { signal: init.signal } : {}),
        },
        (res) => {
          const parts: Buffer[] = [];
          let seen = 0;
          res.on("data", (c: Buffer) => {
            seen += c.length;
            if (seen > 1_048_576) return res.destroy(new Error("signer reply too large"));
            parts.push(c);
          });
          res.on("end", () => resolve(new Response(Buffer.concat(parts), { status: res.statusCode ?? 502 })));
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new Error("signer timed out")));
      req.on("error", reject);
      req.end(body || undefined);
    });
  }) as typeof fetch;
}

export class HttpSigner implements SignerPort {
  constructor(
    private readonly url: string,
    private readonly key: string,
    private readonly fetchImpl: typeof fetch = fetch,
    /** Builds the exact swap from a fresh live quote. The signer re-checks it (verifySwap) before signing. */
    private readonly prepare?: (r: { chain: ChainId; from: Token; to: Token; amountIn: bigint; minOut: bigint; recipient: string }) => Promise<PreparedSwap>,
    /** Builds the relayer's push for a tunnel forwarder. The signer decodes it before paying the network fee. */
    private readonly prepareFlush?: (r: { chain: ChainId; intent: TunnelIntent; tokenIn: Token; amountIn: bigint; minOut: bigint }) => Promise<{ to: string; data: string; value: bigint }>,
  ) {
    if (!/^https:\/\//.test(url)) throw new Error("signer URL must be https");
    if (key.length < 32) throw new Error("signer key too short");
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> | null }> {
    const text = body === undefined ? "" : JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const ts = Math.floor(Date.now() / 1000).toString();
    const sig = createHmac("sha256", this.key).update(`${ts}.${path}.${text}`).digest("hex");
    const res = await this.fetchImpl(`${this.url}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "x-recievr-timestamp": ts, "x-recievr-signature": sig },
      ...(body === undefined ? {} : { body: text }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  }

  private async post(path: string, body: unknown): Promise<{ txHash: string }> {
    const { status, json } = await this.request("POST", path, body);
    // "Not yet": held for a person's approval, a fee top-up in flight, fees above the cap. Ask again later.
    if (status === 202) throw new SignerPending(String(json?.reason ?? "waiting").slice(0, 200), String(json?.pending ?? "working"), typeof json?.approvalId === "string" ? json.approvalId : undefined);
    if (status < 200 || status >= 300) throw new Error(`signer refused: ${String(json?.error ?? status).slice(0, 200)}`);
    if (typeof json?.txHash !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(json.txHash)) throw new Error("signer returned no valid transaction hash");
    return { txHash: json.txHash };
  }

  convert(r: { idempotencyKey: string; chain: ChainId; from: Token; to: Token; amountIn: bigint; minOut: bigint; recipient: string; vault?: number; source?: { address: string; index: number } }) {
    // The signer derives the company wallet at `vault` itself and refuses a swap paying anywhere else. It signs
    // from `source`, the deposit address that holds the payment, after deriving it from `index` and checking it matches.
    const intent = { idempotencyKey: r.idempotencyKey, chain: r.chain, from: r.from.address, to: r.to.address, amountIn: r.amountIn, minOut: r.minOut, recipient: r.recipient, vault: r.vault ?? null, source: r.source ?? null };
    if (!this.prepare) return this.post("/v1/convert", intent);
    return this.prepare(r).then((tx) => this.post("/v1/convert", { ...intent, tx }));
  }
  collect(r: { idempotencyKey: string; chain: ChainId; token: Token; amount: bigint; source: { address: string; index: number }; recipient: string; vault?: number }) {
    // The signer derives `source` from its index and the company wallet from `vault`, and refuses anything else.
    return this.post("/v1/collect", { idempotencyKey: r.idempotencyKey, chain: r.chain, token: r.token.address, amount: r.amount, source: r.source, recipient: r.recipient, vault: r.vault ?? null });
  }
  forward(plan: ForwardPlan) {
    return this.post("/v1/forward", plan);
  }
  /**
   * A Bitcoin payout: the signer checks every output on its own two data services, derives the address from its
   * index, and pays only the business's address and its own configured fee address.
   */
  async sweep(r: Parameters<NonNullable<SignerPort["sweep"]>>[0]) {
    const body = { idempotencyKey: r.idempotencyKey, chain: r.chain, inputs: r.inputs, to: r.to, feeTo: r.feeTo, feeAmount: r.feeAmount, maxNetworkFee: r.maxNetworkFee };
    const { status, json } = await this.request("POST", "/v1/sweep", body);
    if (status === 202) throw new SignerPending(String(json?.reason ?? "waiting").slice(0, 200), String(json?.pending ?? "working"), typeof json?.approvalId === "string" ? json.approvalId : undefined);
    if (status < 200 || status >= 300) throw new Error(`signer refused: ${String(json?.error ?? status).slice(0, 200)}`);
    const hash = json?.txHash, merchant = json?.merchantAmount, fee = json?.networkFee;
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new Error("signer returned no valid transaction id");
    if (typeof merchant !== "string" || typeof fee !== "string" || !/^\d{1,16}$/.test(merchant) || !/^\d{1,16}$/.test(fee)) throw new Error("signer returned malformed amounts");
    return { txHash: hash, merchantAmount: BigInt(merchant), networkFee: BigInt(fee) };
  }
  /** The signer's deposit address at this index, with its two proofs. Checked by SignerAddresses before anyone sees it. */
  async solanaAddress(index: number): Promise<AttestedAddress> {
    const { status, json } = await this.request("POST", "/v1/solana/address", { index });
    if (status < 200 || status >= 300 || !json) throw new Error(`signer refused: ${String(json?.error ?? status).slice(0, 200)}`);
    return { address: String(json.address ?? ""), attestation: String(json.attestation ?? ""), possession: String(json.possession ?? "") };
  }
  /** Pays a checkout from its own Solana address: business and fee in one transaction. See SignerPort.payDirect. */
  async payDirect(r: Parameters<NonNullable<SignerPort["payDirect"]>>[0]) {
    if (r.chain !== "solana") throw new Error("only Solana is paid this way");
    const body = { idempotencyKey: r.idempotencyKey, chain: r.chain, token: r.token.address, source: r.source, to: r.to, toAmount: r.toAmount, feeTo: r.feeTo, feeAmount: r.feeAmount };
    const { status, json } = await this.request("POST", "/v1/solana/pay", body);
    if (status === 202) throw new SignerPending(String(json?.reason ?? "waiting").slice(0, 200), String(json?.pending ?? "working"), typeof json?.approvalId === "string" ? json.approvalId : undefined);
    if (status < 200 || status >= 300) throw new Error(`signer refused: ${String(json?.error ?? status).slice(0, 200)}`);
    if (!isSolanaTxId(json?.txHash)) throw new Error("signer returned no valid transaction id");
    return { txHash: json.txHash };
  }
  /** Payouts the signer is holding for a person's passkey approval. */
  async approvals(): Promise<SignerApprovals> {
    const { status, json } = await this.request("GET", "/v1/approvals");
    if (status !== 200 || !json) throw new Error(`signer refused: ${String(json?.error ?? status)}`);
    return json as unknown as SignerApprovals;
  }
  /** Passes the owner's passkey answer to the signer, which checks it itself. */
  async decide(id: string, action: "approve" | "reject", assertion?: SignerAssertion): Promise<void> {
    if (!/^apr_[0-9a-f]{18}$/.test(id)) throw new Error("not an approval id");
    const { status, json } = await this.request("POST", `/v1/approvals/${id}/${action}`, assertion ?? {});
    if (status !== 200) throw new Error(String(json?.error ?? `signer answered ${status}`));
  }

  /**
   * The relayer key pays only the network fee. The signer checks the call is
   * the factory's flush or flushSwap for exactly this intent and minimum:
   * the contract itself can only pay the merchant and Recievr's fixed fee.
   */
  async flush(r: { idempotencyKey: string; chain: ChainId; intent: TunnelIntent; tokenIn: Token; amountIn: bigint; minOut: bigint }) {
    if (!this.prepareFlush) throw new Error("tunnel payments aren't set up on this server");
    const tx = await this.prepareFlush(r);
    return this.post("/v1/relay", { idempotencyKey: r.idempotencyKey, chain: r.chain, intent: r.intent, tokenIn: r.tokenIn.address, amountIn: r.amountIn, minOut: r.minOut, tx });
  }
}

/** Development stand-in: refuses every request, so nothing ever moves. */
export class RefusingSigner implements SignerPort {
  async convert(): Promise<{ txHash: string }> {
    throw new Error("no signer configured (development)");
  }
  async forward(): Promise<{ txHash: string }> {
    throw new Error("no signer configured (development)");
  }
}

/* ---------- webhooks ---------- */

export const dnsResolver: Resolver = {
  async resolve(host: string) {
    const r = await lookup(host, { all: true, verbatim: true });
    return r.map((x) => x.address);
  },
};

/**
 * POSTs to the merchant, connecting to the exact IP that was checked (so a
 * DNS change can't redirect it), verifying TLS for the real host name, never
 * following redirects, reading at most 64 KB of the reply.
 */
export const httpsWebhooks: WebhookTransport = {
  post(url, pinnedIp, headers, body) {
    return new Promise((resolve) => {
      const req = request(
        {
          host: pinnedIp,
          servername: url.hostname,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers: { ...headers, host: url.host, "content-length": Buffer.byteLength(body) },
          timeout: 10_000,
        },
        (res) => {
          let seen = 0;
          res.on("data", (c: Buffer) => {
            seen += c.length;
            if (seen > 65_536) res.destroy();
          });
          res.on("end", () => resolve(res.statusCode ?? 0));
          res.on("error", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(0));
      req.end(body);
    });
  },
};

/* ---------- screening ---------- */

/**
 * Sanctions screening from a list the operator supplies (for example the
 * crypto addresses in the OFAC SDN list). A commercial screening provider
 * plugs in behind the same port.
 */
export class BlocklistScreening implements AddressScreeningPort {
  private set = new Set<string>();
  private loadedAt = 0;
  constructor(
    private readonly file: string | null,
    /** Re-read the file this often, so a list refreshed on disk takes effect without a restart. */
    private readonly refreshMs = 3_600_000,
    /** Told when a refreshed list is refused (unreadable, or shrank by more than half). */
    private readonly onRefreshFailed: (reason: string) => void = () => {},
  ) {
    this.load();
  }
  private load(): void {
    this.loadedAt = Date.now();
    if (!this.file) return;
    const list = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
    if (!Array.isArray(list)) throw new Error("blocklist must be a JSON array");
    const next = new Set<string>();
    for (const a of list) if (typeof a === "string") next.add(a.toLowerCase());
    // A list that suddenly lost most of its entries is more likely broken than cleaned: keep the old one.
    if (this.set.size > 0 && next.size < this.set.size / 2) throw new Error(`blocklist shrank from ${this.set.size} to ${next.size}; kept the previous list`);
    this.set = next;
  }
  get size() {
    return this.set.size;
  }
  /** Hours since the list file on disk last changed, or null without a file. */
  ageHours(now = Date.now()): number | null {
    if (!this.file) return null;
    try {
      return (now - statSync(this.file).mtimeMs) / 3_600_000;
    } catch {
      return Infinity;
    }
  }
  async isFlagged(_chain: ChainId, address: string) {
    if (this.file && Date.now() - this.loadedAt > this.refreshMs) {
      try {
        this.load();
      } catch (err) {
        console.error(`[recievr] sanctions list not refreshed: ${(err as Error).message}`);
        this.onRefreshFailed((err as Error).message);
      }
    }
    return this.set.has(address.toLowerCase());
  }
}

/* ---------- address index counter ---------- */

/** Next derivation index per chain, from an atomic counter: an address is never handed out twice. */
export function sqlCounter(db: SqlClient) {
  return {
    async migrate() {
      await db.query(`create table if not exists recievr_counters (name text primary key, value bigint not null)`);
    },
    async next(counter: string): Promise<number> {
      const r = await db.query<{ value: string }>(
        `insert into recievr_counters (name, value) values ($1, 0) on conflict (name) do update set value = recievr_counters.value + 1 returning value::text as value`,
        [counter],
      );
      return Number(r.rows[0]?.value ?? 0);
    },
  };
}

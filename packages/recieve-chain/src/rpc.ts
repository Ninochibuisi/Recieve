/**
 * A deliberately small JSON-RPC client. No blockchain library: fewer
 * dependencies means fewer packages that could be hijacked.
 *
 * - HTTPS only, redirects refused, hard timeout, response size capped.
 * - Response checked for shape and matching id before it is trusted.
 * - Several endpoints per chain: tried in order until one answers.
 */

export class RpcError extends Error {
  constructor(
    message: string,
    readonly endpoint: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export type RpcOptions = { timeoutMs?: number; maxBytes?: number; fetchImpl?: typeof fetch };

let nextId = 1;

export class JsonRpc {
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    readonly endpoints: readonly string[],
    opts: RpcOptions = {},
  ) {
    if (endpoints.length === 0) throw new RangeError("at least one endpoint");
    // https, or plain http only to a node on this same machine (never across a network).
    for (const e of endpoints) if (!/^https:\/\/[a-z0-9.-]+(\/[\w./-]*)?$/i.test(e) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?(\/[\w./-]*)?$/i.test(e)) throw new RangeError(`endpoint must be a plain https URL, or http to this machine: ${e}`);
    this.timeoutMs = opts.timeoutMs ?? 6_000;
    this.maxBytes = opts.maxBytes ?? 1_000_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async call<T = unknown>(method: string, params: unknown[]): Promise<T> {
    let last: unknown;
    for (const endpoint of this.endpoints) {
      try {
        return await this.callOne<T>(endpoint, method, params);
      } catch (err) {
        last = err;
        // A contract revert is an answer, not an outage: don't ask another node.
        if (err instanceof RpcError && err.code === 3) throw err;
      }
    }
    throw last instanceof Error ? last : new RpcError("all endpoints failed", this.endpoints.join(","));
  }

  /** Same call against one specific endpoint (for cross-checking nodes). */
  async callOne<T = unknown>(endpoint: string, method: string, params: unknown[]): Promise<T> {
    const id = nextId++;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        redirect: "error",
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new RpcError(ctrl.signal.aborted ? "timeout" : `network: ${(err as Error).message}`, endpoint);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new RpcError(`http ${res.status}`, endpoint);
    const text = await res.text();
    if (text.length > this.maxBytes) throw new RpcError("response too large", endpoint);
    let body: { id?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    try {
      body = JSON.parse(text);
    } catch {
      throw new RpcError("invalid JSON", endpoint);
    }
    if (body.id !== id) throw new RpcError("mismatched response id", endpoint);
    if (body.error) throw new RpcError(String(body.error.message ?? "rpc error").slice(0, 200), endpoint, body.error.code);
    if (!("result" in body)) throw new RpcError("missing result", endpoint);
    return body.result as T;
  }

  ethCall(to: string, data: string, endpoint?: string): Promise<string> {
    const params = [{ to, data }, "latest"];
    return (endpoint ? this.callOne<string>(endpoint, "eth_call", params) : this.call<string>("eth_call", params)).then((r) => {
      if (typeof r !== "string" || !/^0x[0-9a-f]*$/i.test(r)) throw new RpcError("malformed eth_call result", endpoint ?? this.endpoints[0]!);
      return r;
    });
  }
}

/** A local copy of Arbitrum: start it, move time and blocks, give accounts coins. */
import { spawn, type ChildProcess } from "node:child_process";
import { openSync, readFileSync } from "node:fs";
import { createPublicClient, encodeAbiParameters, http, keccak256, parseAbi, toHex, type Address, type Hex } from "viem";

export const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
]);

export class Fork {
  readonly client;
  private constructor(
    readonly url: string,
    private readonly proc: ChildProcess,
  ) {
    this.client = createPublicClient({ transport: http(url, { timeout: 60_000 }) });
  }

  static async start(port: number, cwd: string, logFile: string, upstream: string): Promise<Fork> {
    const log = openSync(logFile, "w");
    // A pinned block lets the relay answer repeated questions from memory. Public endpoints only keep recent
    // state (about half an hour on Arbitrum), so each run copies a fresh block.
    let block = process.env.FORK_BLOCK ?? "";
    if (!block) {
      const head = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }) }).then((r) => r.json() as Promise<{ result: string }>);
      block = String(Number(BigInt(head.result)) - 20);
    }
    const env = { ...process.env, FORK_URL: upstream, FORK_BLOCK: block, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
    const proc = spawn("npx", ["hardhat", "run", "serve.cjs"], { cwd, stdio: ["ignore", log, log], detached: true, env: { ...env, FORK_PORT: String(port) } });
    const url = `http://127.0.0.1:${port}`;
    const f = new Fork(url, proc);
    for (let i = 0; i < 90; i++) {
      try {
        await f.rpc("eth_chainId");
        // Calls at the copied block itself have no known rules on this chain; one new block fixes that.
        await f.rpc("evm_mine");
        // Local blocks to stand on: the server's watchers look back a few hundred blocks when they start,
        // and blocks before the copy would be fetched one by one from the live network.
        await f.mine(2_500);
        return f;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    f.stop();
    throw new Error(`the local chain did not start:\n${readFileSync(logFile, "utf8").slice(-1500)}`);
  }

  stop() {
    try {
      if (this.proc.pid) process.kill(-this.proc.pid);
    } catch {
      /* already gone */
    }
  }

  async rpc<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const r = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = (await r.json()) as { result?: T; error?: { message: string; data?: { message?: string } } };
    if (j.error) throw new Error(j.error.data?.message ?? j.error.message);
    return j.result as T;
  }

  /** Sends from an unlocked or impersonated account and waits for the receipt. Returns it even when it reverted. */
  async send(from: string, to: string, data: Hex | string, value = 0n) {
    const hash = await this.rpc<Hex>("eth_sendTransaction", [{ from, to, data, value: toHex(value), gas: toHex(3_000_000) }]);
    const receipt = await this.client.waitForTransactionReceipt({ hash });
    return { hash, ok: receipt.status === "success", receipt };
  }

  /** Like send, but returns the revert reason instead of sending when it would fail. */
  async attempt(from: string, to: string, data: Hex | string, value = 0n): Promise<{ ok: true; hash: Hex } | { ok: false; reason: string }> {
    try {
      await this.rpc("eth_estimateGas", [{ from, to, data, value: toHex(value) }]);
    } catch (err) {
      return { ok: false, reason: String((err as Error).message) };
    }
    const r = await this.send(from, to, data, value);
    return r.ok ? { ok: true, hash: r.hash } : { ok: false, reason: "reverted" };
  }

  async deploy(from: string, bytecode: Hex): Promise<Address> {
    const hash = await this.rpc<Hex>("eth_sendTransaction", [{ from, data: bytecode, gas: toHex(8_000_000) }]);
    const r = await this.client.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error("deploy failed");
    return r.contractAddress;
  }

  /** New blocks without moving the chain's clock: the server and the chain must agree on the time. */
  mine(blocks: number) {
    return this.rpc("hardhat_mine", [toHex(blocks), "0x0"]);
  }
  async warp(seconds: number) {
    await this.rpc("evm_increaseTime", [seconds]);
    await this.rpc("evm_mine");
  }
  async act(as: string) {
    await this.rpc("hardhat_impersonateAccount", [as]);
    await this.rpc("hardhat_setBalance", [as, toHex(10n ** 18n)]);
  }
  setEth(who: string, wei: bigint) {
    return this.rpc("hardhat_setBalance", [who, toHex(wei)]);
  }

  async balance(token: string, who: string): Promise<bigint> {
    if (token === "native") return this.client.getBalance({ address: who as Address });
    return this.client.readContract({ address: token as Address, abi: ERC20, functionName: "balanceOf", args: [who as Address] });
  }

  private slots = new Map<string, bigint>();

  /** Gives `who` exactly `amount` of a real token by writing its balance slot (found once per token by trying the usual layouts). */
  async deal(token: string, who: string, amount: bigint) {
    const known = this.slots.get(token.toLowerCase());
    if (known !== undefined) {
      const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who as Address, known]));
      await this.rpc("hardhat_setStorageAt", [token, key, toHex(amount, { size: 32 })]);
      if ((await this.balance(token, who)) === amount) return;
    }
    for (let slot = 0n; slot < 120n; slot++) {
      const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who as Address, slot]));
      const before = await this.rpc<Hex>("eth_getStorageAt", [token, key, "latest"]);
      await this.rpc("hardhat_setStorageAt", [token, key, toHex(amount, { size: 32 })]);
      if ((await this.balance(token, who)) === amount) {
        this.slots.set(token.toLowerCase(), slot);
        return;
      }
      await this.rpc("hardhat_setStorageAt", [token, key, before]);
    }
    throw new Error(`could not find the balance slot of ${token}`);
  }
}

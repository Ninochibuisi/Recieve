/** A tiny local chain for testing the contracts: deploy, call, read logs, move time. */
import { createBlock } from "@ethereumjs/block";
import { Common, Hardfork, Mainnet } from "@ethereumjs/common";
import { Address, createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createVM, type VM } from "@ethereumjs/vm";
import { decodeErrorResult, decodeEventLog, decodeFunctionResult, encodeDeployData, encodeFunctionData, type Abi } from "viem";

export type Art = { abi: Abi; bytecode: `0x${string}` };
export type Log = { address: string; topics: string[]; data: string };
export type CallResult = { ok: boolean; error?: string; returned: `0x${string}`; logs: Log[] };

export const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;

export class Chain {
  private constructor(
    readonly vm: VM,
    private now: bigint,
  ) {}

  static async start(): Promise<Chain> {
    const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
    return new Chain(await createVM({ common }), 1_800_000_000n);
  }

  setTime(t: number) {
    this.now = BigInt(t);
  }
  time(): number {
    return Number(this.now);
  }

  private block() {
    return createBlock({ header: { timestamp: this.now, number: 1n, gasLimit: 30_000_000n, baseFeePerGas: 1n } }, { common: this.vm.common });
  }

  async raw(from: string, to: string | undefined, data: `0x${string}`, value = 0n): Promise<CallResult & { created?: string }> {
    const r = await this.vm.evm.runCall({
      caller: createAddressFromString(from),
      origin: createAddressFromString(from),
      ...(to ? { to: createAddressFromString(to) } : {}),
      data: hexToBytes(data),
      value,
      gasLimit: 10_000_000n,
      skipBalance: true,
      block: this.block(),
    });
    const e = r.execResult;
    const returned = bytesToHex(e.returnValue) as `0x${string}`;
    const logs = (e.logs ?? []).map(([a, topics, d]) => ({ address: bytesToHex(a), topics: topics.map((t) => bytesToHex(t)), data: bytesToHex(d) }));
    if (e.exceptionError) {
      let error: string = String(e.exceptionError.error);
      try {
        if (returned.length > 2) error = String((decodeErrorResult({ abi: [], data: returned }).args ?? [])[0]);
      } catch {
        /* not a reason string */
      }
      return { ok: false, error, returned, logs: [] };
    }
    return { ok: true, returned, logs, ...(r.createdAddress ? { created: r.createdAddress.toString() } : {}) };
  }

  async deploy(art: Art, args: unknown[] = [], from = addr(0xd0)): Promise<string> {
    const r = await this.raw(from, undefined, encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args }));
    if (!r.ok || !r.created) throw new Error(`deploy failed: ${r.error}`);
    return r.created;
  }

  async send(art: Art, to: string, fn: string, args: unknown[], from: string, value = 0n): Promise<CallResult> {
    return this.raw(from, to, encodeFunctionData({ abi: art.abi, functionName: fn, args }), value);
  }

  /** Sends and throws on revert. */
  async must(art: Art, to: string, fn: string, args: unknown[], from: string, value = 0n): Promise<CallResult> {
    const r = await this.send(art, to, fn, args, from, value);
    if (!r.ok) throw new Error(`${fn} reverted: ${r.error}`);
    return r;
  }

  async read<T = unknown>(art: Art, to: string, fn: string, args: unknown[] = []): Promise<T> {
    const r = await this.send(art, to, fn, args, addr(0xd0));
    if (!r.ok) throw new Error(`${fn} reverted: ${r.error}`);
    return decodeFunctionResult({ abi: art.abi, functionName: fn, data: r.returned }) as T;
  }

  /** The same contract at an address of our choosing, with nothing stored. */
  async copyCode(from: string, to: string): Promise<string> {
    const code = await this.vm.stateManager.getCode(createAddressFromString(from));
    await this.vm.stateManager.putCode(createAddressFromString(to), code);
    return to;
  }

  async codeAt(a: string): Promise<number> {
    return (await this.vm.stateManager.getCode(createAddressFromString(a))).length;
  }

  async balance(a: string): Promise<bigint> {
    return (await this.vm.stateManager.getAccount(createAddressFromString(a)))?.balance ?? 0n;
  }
}

export function events(art: Art, logs: Log[]) {
  const out: { address: string; eventName: string; args: Record<string, unknown> }[] = [];
  for (const l of logs) {
    try {
      const d = decodeEventLog({ abi: art.abi, topics: l.topics as unknown as [`0x${string}`], data: l.data as `0x${string}` });
      out.push({ address: l.address, eventName: String(d.eventName), args: d.args as unknown as Record<string, unknown> });
    } catch {
      /* someone else's log */
    }
  }
  return out;
}

export { Address };

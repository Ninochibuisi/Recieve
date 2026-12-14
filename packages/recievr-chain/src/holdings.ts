/**
 * What Recievr's own addresses hold of a token, read from the chain at one
 * settled block, for reconciliation. Every configured node is asked and they
 * must agree, so one wrong or lying node can't hide a shortfall or invent one.
 */
import { JsonRpc, RpcError } from "./rpc.js";

const BALANCE_OF = "0x70a08231";

export async function tokenHoldings(rpc: JsonRpc, token: string, holders: string[], depth: number): Promise<{ block: number; total: bigint }> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(token)) throw new RangeError("token must be an EVM address");
  const head = Number(BigInt(await rpc.call<string>("eth_blockNumber", [])));
  const block = Math.max(0, head - depth);
  const tag = `0x${block.toString(16)}`;
  const answers: bigint[] = [];
  for (const endpoint of rpc.endpoints) {
    let total = 0n;
    for (const h of holders) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(h)) throw new RangeError(`not an EVM address: ${h}`);
      const data = BALANCE_OF + h.slice(2).toLowerCase().padStart(64, "0");
      const r = await rpc.callOne<string>(endpoint, "eth_call", [{ to: token, data }, tag]);
      if (typeof r !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(r)) throw new RpcError("malformed balance", endpoint);
      total += BigInt(r);
    }
    answers.push(total);
  }
  if (new Set(answers.map(String)).size !== 1) throw new RpcError(`nodes disagree on holdings at block ${block}`, rpc.endpoints.join(", "));
  return { block, total: answers[0]! };
}

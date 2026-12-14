/**
 * The treasury: where Recievr's fee goes. The payment contracts fix it at deployment and can't change it,
 * so the server checks, before it starts, that each deployed contract pays the treasury it was told to
 * expect, and that the treasury is itself a contract (a multisig), not one key someone could lose.
 */
import { selector } from "./abi.js";
import type { JsonRpc } from "./rpc.js";

const TREASURY = `0x${selector("treasury()")}`;

/** The treasury a deployed router or forwarder factory pays its fee to, as the chain says. */
export async function treasuryOf(rpc: JsonRpc, contract: string): Promise<string> {
  const r = await rpc.ethCall(contract, TREASURY);
  if (r.length !== 66) throw new Error(`${contract} has no treasury: is it a Recievr contract on this network?`);
  return `0x${r.slice(26)}`;
}

/** Whether `address` holds contract code (a multisig) rather than being a plain key. */
export async function isContract(rpc: JsonRpc, address: string): Promise<boolean> {
  const code = await rpc.call<string>("eth_getCode", [address, "latest"]);
  return typeof code === "string" && code.length > 2;
}

/** Problems with the treasury on one chain, in plain words; none means it is safe to take fees there. */
export async function treasuryProblems(rpc: JsonRpc, chain: string, expected: string, contracts: { name: string; address: string }[]): Promise<string[]> {
  const out: string[] = [];
  if (!(await isContract(rpc, expected))) out.push(`${chain}: the treasury ${expected} is a plain address, not a multisig contract`);
  for (const c of contracts) {
    const actual = await treasuryOf(rpc, c.address);
    if (actual.toLowerCase() !== expected.toLowerCase()) out.push(`${chain}: the ${c.name} at ${c.address} pays its fee to ${actual}, not to the treasury ${expected}`);
  }
  return out;
}

/**
 * Prepares the deployment of the payment contracts on one network, for the owners to send from their own
 * wallet (a hardware wallet or the multisig itself). This script holds no key and sends nothing: it checks
 * the plan against the chain and prints the transaction data to deploy.
 *
 *   pnpm --filter @recievr/contracts deploy-plan <plan.json> --rpc <https url>
 *
 * plan.json:
 *   {
 *     "chain": "arbitrum",
 *     "treasury": "0x...",          the multisig that receives every fee, forever (contracts can't change it)
 *     "swapRouter": "0x...",        Uniswap V3 SwapRouter02 on that network
 *     "weth": "0x...",              wrapped ETH on that network
 *     "relayer": "0x...",           the relayer key's address (network fees only, holds no customer money)
 *     "sequencerFeed": "0x...",     Chainlink sequencer-uptime feed, or the zero address where there is none
 *     "feeds": [{ "token": "0x...", "feed": "0x...", "maxAge": 86400, "maxBelowBps": 50 }]
 *   }
 *
 * Refuses when the treasury isn't a contract, any token or feed address holds no code, a feed's allowance is
 * outside the contract's limit, or the RPC is on a different network than the plan names.
 */
import { readFileSync } from "node:fs";
import { CHAINS, findVerified, type ChainId } from "@recievr/core";
import { isContract, JsonRpc } from "@recievr/chain";
import { encodeDeployData, getAddress, isAddress, type Abi } from "viem";

type Art = { abi: Abi; bytecode: `0x${string}` };
const arts = JSON.parse(readFileSync(new URL("../src/artifacts.json", import.meta.url), "utf8")) as Record<"RecievrRouter" | "RecievrForwarderFactory" | "RecievrHold" | "RecievrLocal", Art> & { compiler: string };

export type Plan = {
  chain: ChainId;
  treasury: string;
  swapRouter: string;
  weth: string;
  relayer: string;
  sequencerFeed: string;
  feeds: { token: string; feed: string; maxAge: number; maxBelowBps: number }[];
};

const ZERO = "0x0000000000000000000000000000000000000000";
/** A checksummed address, so a typo is caught: all-lowercase is refused too. */
const checked = (v: string) => typeof v === "string" && isAddress(v, { strict: false }) && (v === ZERO || getAddress(v) === v);

export type EscrowPlan = { kind: "hold" | "local"; chain: ChainId; token: string; treasury: string; desk: string; resolver: string };

/**
 * The two contracts that keep money waiting: protected and local payments. Whoever decides disputes must be a group
 * approval and never the desk, or one stolen key could settle them all.
 */
export async function checkEscrowPlan(plan: EscrowPlan, rpc: JsonRpc): Promise<{ problems: string[]; contract?: `0x${string}` }> {
  const problems: string[] = [];
  const c = CHAINS[plan.chain];
  if (!c || c.family !== "evm") return { problems: [`"${plan.chain}" isn't an EVM network Recievr supports`] };
  const roles = { token: plan.token, treasury: plan.treasury, desk: plan.desk, resolver: plan.resolver };
  for (const [k, v] of Object.entries(roles)) if (!checked(v) || v === ZERO) problems.push(`${k} is not a checksummed address: ${v}`);
  if (problems.length) return { problems };
  const chainId = Number(await rpc.call<string>("eth_chainId", []));
  if (chainId !== c.evmChainId) problems.push(`the RPC is on network ${chainId}, not ${plan.chain} (${c.evmChainId})`);
  const coin = findVerified(plan.chain, plan.token);
  if (coin?.class !== "usd-stable") problems.push("the token isn't a dollar coin in the catalog for that network");
  if (!(await isContract(rpc, plan.resolver))) problems.push("the resolver is a plain address: use a group approval, so no single lost or stolen key can decide disputes");
  if (!(await isContract(rpc, plan.treasury))) problems.push("the treasury is a plain address: use a multisig contract, so no single lost or stolen key loses the fees");
  if (await isContract(rpc, plan.desk)) problems.push("the desk must be the signer's desk key's own address, not a contract");
  if (new Set([plan.desk, plan.resolver, plan.treasury].map((a) => a.toLowerCase())).size < 3) problems.push("the desk, the resolver and the treasury must all be different");
  if (problems.length) return { problems };
  const art = plan.kind === "hold" ? arts.RecievrHold : arts.RecievrLocal;
  return { problems, contract: encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args: [plan.token, plan.treasury, plan.desk, plan.resolver].map((a) => getAddress(a)) }) };
}

/** Checks a plan; returns the problems in plain words (none means it may be deployed) and the deployment data. */
export async function checkPlan(plan: Plan, rpc: JsonRpc): Promise<{ problems: string[]; router?: `0x${string}`; factory?: `0x${string}` }> {
  const problems: string[] = [];
  const c = CHAINS[plan.chain];
  if (!c || c.family !== "evm") return { problems: [`"${plan.chain}" isn't an EVM network Recievr supports`] };
  for (const [k, v] of Object.entries({ treasury: plan.treasury, swapRouter: plan.swapRouter, weth: plan.weth, relayer: plan.relayer, sequencerFeed: plan.sequencerFeed })) {
    if (!checked(v)) problems.push(`${k} is not a checksummed address: ${v}`);
  }
  if (problems.length) return { problems };
  const chainId = Number(await rpc.call<string>("eth_chainId", []));
  if (chainId !== c.evmChainId) problems.push(`the RPC is on network ${chainId}, not ${plan.chain} (${c.evmChainId})`);
  if (!(await isContract(rpc, plan.treasury))) problems.push("the treasury is a plain address: use a multisig contract, so no single lost or stolen key loses the fees");
  if (await isContract(rpc, plan.relayer)) problems.push("the relayer must be the relayer key's own address, not a contract");
  if (new Set([plan.treasury, plan.relayer].map((a) => a.toLowerCase())).size < 2) problems.push("the treasury and the relayer must be different");
  for (const [k, v] of Object.entries({ swapRouter: plan.swapRouter, weth: plan.weth })) if (!(await isContract(rpc, v))) problems.push(`${k} ${v} holds no code on this network`);
  if (plan.sequencerFeed !== ZERO && !(await isContract(rpc, plan.sequencerFeed))) problems.push(`sequencerFeed ${plan.sequencerFeed} holds no code on this network`);
  if (!plan.feeds.length) problems.push("no price feeds: the forwarders couldn't convert anything");
  for (const f of plan.feeds) {
    if (!checked(f.token) || !checked(f.feed)) {
      problems.push(`feed entry has a bad address: ${f.token} / ${f.feed}`);
      continue;
    }
    if (!findVerified(plan.chain, f.token)) problems.push(`${f.token} is not a verified token in the catalog for ${plan.chain}`);
    if (!(await isContract(rpc, f.feed))) problems.push(`feed ${f.feed} holds no code on this network`);
    if (!Number.isInteger(f.maxAge) || f.maxAge <= 0 || f.maxAge > 172_800) problems.push(`feed for ${f.token}: maxAge must be 1 to 172800 seconds`);
    if (!Number.isInteger(f.maxBelowBps) || f.maxBelowBps <= 0 || f.maxBelowBps > 200) problems.push(`feed for ${f.token}: maxBelowBps must be 1 to 200`);
  }
  if (problems.length) return { problems };
  const router = encodeDeployData({ abi: arts.RecievrRouter.abi, bytecode: arts.RecievrRouter.bytecode, args: [getAddress(plan.treasury), getAddress(plan.swapRouter), getAddress(plan.weth)] });
  const factory = encodeDeployData({
    abi: arts.RecievrForwarderFactory.abi,
    bytecode: arts.RecievrForwarderFactory.bytecode,
    args: [getAddress(plan.treasury), getAddress(plan.swapRouter), getAddress(plan.relayer), getAddress(plan.sequencerFeed), plan.feeds.map((f) => ({ token: getAddress(f.token), feed: getAddress(f.feed), maxAge: f.maxAge, maxBelowBps: f.maxBelowBps }))],
  });
  return { problems, router, factory };
}

async function main(argv: string[]) {
  const file = argv[0];
  const rpcAt = argv.indexOf("--rpc");
  const url = rpcAt >= 0 ? argv[rpcAt + 1] : undefined;
  if (!file || !url) {
    console.error("usage: deploy-plan <plan.json> --rpc <https url>");
    return 2;
  }
  const read = JSON.parse(readFileSync(file, "utf8")) as Plan | EscrowPlan;
  if ("kind" in read) {
    const e = await checkEscrowPlan(read, new JsonRpc([url]));
    if (e.problems.length) {
      console.error(`Not ready to deploy on ${read.chain}:\n - ${e.problems.join("\n - ")}`);
      return 1;
    }
    console.log(`Ready to deploy on ${read.chain}, compiled with ${arts.compiler}. Send it as a contract creation (no 'to') from your own wallet:\n${e.contract}`);
    return 0;
  }
  const plan = read;
  const r = await checkPlan(plan, new JsonRpc([url]));
  if (r.problems.length) {
    console.error(`Not ready to deploy on ${plan.chain}:\n - ${r.problems.join("\n - ")}`);
    return 1;
  }
  console.log(`Ready to deploy on ${plan.chain}, compiled with ${arts.compiler}. Every fee goes to ${plan.treasury}, and the contracts can never change that.`);
  console.log("Send each as a contract creation (no 'to') from your own wallet. Then set, on every server:");
  console.log(`  RECIEVR_ROUTER_${plan.chain.toUpperCase()}=<router address>  RECIEVR_TUNNEL_FACTORY_${plan.chain.toUpperCase()}=<factory address>  RECIEVR_TREASURY_${plan.chain.toUpperCase()}=${plan.treasury}`);
  console.log("The server checks at start that both contracts pay this treasury, and refuses to run live if not.\n");
  console.log(`router data (${(r.router!.length - 2) / 2} bytes):\n${r.router}\n`);
  console.log(`factory data (${(r.factory!.length - 2) / 2} bytes):\n${r.factory}`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => (console.error(e instanceof Error ? e.message : e), process.exit(1)));

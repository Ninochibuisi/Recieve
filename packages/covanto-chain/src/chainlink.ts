/** Reading Chainlink price feeds, and proving a feed is what we think it is. */
import { call, decInt, decString, decUint, words } from "./abi.js";
import type { FeedCandidate } from "./feeds.js";
import type { JsonRpc } from "./rpc.js";

export type FeedReading = { asset: string; chain: string; microUsd: bigint; updatedAt: Date; roundId: bigint };

export class FeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeedError";
  }
}

/** Confirms the contract reports the expected description and 8 decimals. */
export async function verifyFeed(rpc: JsonRpc, f: FeedCandidate): Promise<void> {
  const desc = decString(await rpc.ethCall(f.address, call("description()")));
  if (desc !== f.description) throw new FeedError(`${f.chain} ${f.address}: says "${desc}", expected "${f.description}"`);
  const dec = Number(decUint(words(await rpc.ethCall(f.address, call("decimals()")))[0] ?? "0"));
  if (dec !== 8) throw new FeedError(`${f.chain} ${f.address}: ${dec} decimals, expected 8`);
}

/**
 * Latest answer, checked: positive, from a completed round, not from the
 * future, and newer than the feed's heartbeat. Returned in micro-dollars.
 */
export async function readFeed(rpc: JsonRpc, f: FeedCandidate, now: Date): Promise<FeedReading> {
  const w = words(await rpc.ethCall(f.address, call("latestRoundData()")));
  if (w.length < 5) throw new FeedError("short latestRoundData");
  const roundId = decUint(w[0] as string);
  const answer = decInt(w[1] as string);
  const updatedAt = new Date(Number(decUint(w[3] as string)) * 1000);
  const answeredInRound = decUint(w[4] as string);
  if (answer <= 0n) throw new FeedError(`${f.asset}: non-positive answer`);
  if (answeredInRound < roundId) throw new FeedError(`${f.asset}: answer from an unfinished round`);
  const age = (now.getTime() - updatedAt.getTime()) / 1000;
  if (age < -60) throw new FeedError(`${f.asset}: update time is in the future`);
  if (age > f.heartbeat * 1.1) throw new FeedError(`${f.asset} on ${f.chain}: stale (${Math.round(age)}s old)`);
  // 8 decimals -> micro-dollars (6 decimals)
  return { asset: f.asset, chain: f.chain, microUsd: answer / 100n, updatedAt, roundId };
}

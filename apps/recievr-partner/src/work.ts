/**
 * What the app does by itself while it's open: answers questions about new orders, and signs for money the partner said
 * arrived. Every question is rebuilt and checked on this device first. Anything that doesn't add up gets a no.
 */
import { checkAsk, fairAsk, type Ask } from "@recievr/local/ask";
import type { LocalContract } from "@recievr/chain/local-sign";
import type { Client, Question } from "./api";
import { sign, type Secrets } from "./vault";

export type Mind = { secrets: Secrets; home: LocalContract; online: boolean; rate: number; decimals: number; /** Orders the partner said were paid. */ sure: Set<string> };
export type Seen = { /** Money to confirm by hand. */ waiting: Ask[]; refused: number };

export async function answerAll(api: Client, questions: Question[], m: Mind): Promise<Seen> {
  const waiting: Ask[] = [];
  let refused = 0;
  for (const { id, ask } of questions) {
    if (ask.kind === "reserve") {
      const yes = m.online && checkAsk(ask, m.home, "reserve") && fairAsk(ask, { rate: m.rate, decimals: m.decimals, accounts: m.secrets.accounts, now: new Date() });
      if (!yes && m.online) refused++;
      await api.answer(id, yes ? sign(m.secrets.key, ask.digest) : "").catch(() => undefined);
    } else if (checkAsk(ask, m.home, "received")) {
      if (m.sure.has(ask.orderId)) await api.answer(id, sign(m.secrets.key, ask.digest)).catch(() => undefined);
      else waiting.push(ask);
    } else refused++;
  }
  return { waiting, refused };
}

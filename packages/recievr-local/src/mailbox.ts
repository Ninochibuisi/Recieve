/** Questions for partners' apps, kept in the database so any server can ask and any server can take the answer. */
import type { Ask } from "./ask.js";
import type { LocalStore } from "./store.js";

export const askId = (a: Pick<Ask, "kind" | "orderId">) => `${a.kind}_${a.orderId}`;

export class Mailbox {
  constructor(
    private readonly store: LocalStore,
    private readonly now: () => Date,
    private readonly opts: { /** How long a customer waits for one partner. */ waitMs: number; lookMs: number; sleep?: (ms: number) => Promise<void> } = { waitMs: 6_000, lookMs: 300 },
  ) {}

  /** Waits for the partner's signature: a customer is watching. */
  async reserve(partnerId: string, ask: Ask): Promise<string | null> {
    const { waitMs, lookMs, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = this.opts;
    const id = askId(ask);
    await this.store.putAsk({ id, partnerId, ask, until: new Date(this.now().getTime() + waitMs) });
    for (let waited = 0; waited < waitMs; waited += lookMs) {
      await sleep(lookMs);
      const a = await this.store.ask(id);
      if (a?.answer !== undefined) return a.answer || null;
    }
    // Closed, so a late yes can't be mistaken for one that was used.
    if (await this.store.answerAsk(partnerId, id, "", new Date(0))) return null;
    return (await this.store.ask(id))?.answer || null;
  }

  /** Asks and doesn't wait. The answer is picked up when it comes. */
  async received(partnerId: string, ask: Ask): Promise<string | null> {
    const a = await this.store.putAsk({ id: askId(ask), partnerId, ask, until: new Date(this.now().getTime() + 5 * 60_000) });
    return a.answer || null;
  }
}

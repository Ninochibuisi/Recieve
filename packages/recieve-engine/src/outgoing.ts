/**
 * Confirms a checkout's own outgoing transactions (a conversion, a tunnel push, a forward) by reading
 * what each transaction hash the signer returned actually did on chain. Live servers read their nodes;
 * the sandbox reads its simulated chain. Both go through this one function, so the sandbox exercises
 * exactly the checks live money does.
 */
import { sameAddress, type ChainId, type ChainTransfer } from "@recieve/core";
import type { RecieveEngine, Session } from "./engine.js";

/** Every token transfer inside one transaction. Reads nothing else. */
export type TransactionReader = (chain: ChainId, txHash: string) => Promise<ChainTransfer[]>;

export async function confirmOutgoing(engine: RecieveEngine, s: Session, readTx: TransactionReader): Promise<void> {
  const chain = s.settlementToken.chain;
  const read = (h: string) => readTx(chain, h).catch(() => [] as ChainTransfer[]);
  if (s.state === "converting" && s.tunnel) {
    // Tunnel push: the transfers out of the forwarder.
    for (const h of s.conversion?.hashes ?? []) for (const t of await read(h)) await engine.ingestTunnelTransfer(s.id, t);
  } else if (s.state === "converting") {
    for (const h of s.conversion?.hashes ?? []) {
      const out = (await read(h)).find((t) => sameAddress(chain, t.token, s.settlementToken.address) && sameAddress(chain, t.to, engine.walletFor(chain, s.vault) ?? ""));
      if (out) await engine.ingestConversionResult(s.id, { txHash: h, outAmount: out.amount, depth: out.depth, canonical: out.canonical, succeeded: out.succeeded });
    }
  }
  if (s.state === "forwarding") {
    for (const h of s.forward?.hashes ?? []) for (const t of await read(h)) await engine.ingestForwardTransfer(s.id, t);
  }
}

/**
 * Prints every checkout's state and notes from the rehearsal's encrypted
 * database, after the API has stopped. Run by run.ts with the API's settings.
 */
import { loadConfig } from "../../../services/recievr-api/src/config.js";
import { openRuntime } from "../../../services/recievr-api/src/runtime.js";

const { store } = await openRuntime(loadConfig(process.env));
for (const m of await store.listMerchants()) {
  for (const s of (await store.sessionsFor(m.id, 1000)).reverse()) {
    console.log(`- ${s.reference} ${s.state}${s.tunnel ? " (tunnel)" : ""}${s.notes.length ? `: ${s.notes.slice(-4).join(" | ")}` : ""}`);
  }
}
process.exit(0);

/**
 * Starts the gateway in front of a live and a sandbox server.
 *   RECIEVE_GATEWAY_LIVE_URL=http://10.0.0.2:8787
 *   RECIEVE_GATEWAY_SANDBOX_URL=http://10.0.0.3:8787
 *   RECIEVE_GATEWAY_PORT=8080 RECIEVE_GATEWAY_HOST=0.0.0.0
 */
import { createGateway } from "./gateway.js";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`refusing to start: ${k} is not set`);
  return v;
};
const server = createGateway({ live: need("RECIEVE_GATEWAY_LIVE_URL"), sandbox: need("RECIEVE_GATEWAY_SANDBOX_URL") });
const port = Number(process.env.RECIEVE_GATEWAY_PORT ?? 8080);
server.listen(port, process.env.RECIEVE_GATEWAY_HOST ?? "127.0.0.1", () => console.log(`[recieve] gateway on ${port}: test keys and test checkouts go to the sandbox, everything else to live`));

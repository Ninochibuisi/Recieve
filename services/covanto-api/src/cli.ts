/**
 * Owner tools. Projects (one per site or app that takes payments) are added
 * here, on the server, not over the internet.
 *
 *   pnpm covanto projects add --name "Senfive" --domain senfive.com \
 *     --webhook https://senfive.com/api/covanto --origin https://senfive.com \
 *     --settle arbitrum:USDC:0xYourWallet [--settle-xpub xpub...]
 *   pnpm covanto projects list
 *   pnpm covanto projects rotate-key <project id>
 *   pnpm covanto data-key new
 *
 * It uses the same settings as the server (DATABASE_URL or COVANTO_DATA_DIR,
 * COVANTO_DATA_KEY, COVANTO_PEPPER). With a local data folder, stop the server
 * first: only one process can open it.
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import type { ChainId } from "@covanto/core";
import { CovantoEngine, type EnginePorts } from "@covanto/engine";
import { loadConfig } from "./config.js";
import { openRuntime } from "./runtime.js";
import { setUpOwner } from "./owner.js";

const USAGE = `usage:
  covanto projects add --name <name> --domain <domain> --webhook <https url> --origin <https origin> [--origin ...]
                       --settle <chain>:<USDC|USDT>:<address> [--settle-xpub <xpub>]
  covanto projects list
  covanto projects rotate-key <project id>
  covanto data-key new [--id k2]
  covanto owner setup [--reset]`;

async function main(argv: string[]): Promise<number> {
  const [group, cmd, ...rest] = argv;

  if (group === "data-key" && cmd === "new") {
    const { values } = parseArgs({ args: rest, options: { id: { type: "string", default: `k${Date.now().toString(36)}` } } });
    console.log(`${values.id}:${randomBytes(32).toString("base64")}`);
    console.error("Put this first in COVANTO_DATA_KEY (comma separated, newest first). Keep older keys listed until every record has been rewritten.");
    return 0;
  }
  if (group === "owner" && cmd === "setup") {
    const cfg = loadConfig();
    const rt = await openRuntime(cfg);
    if ((await rt.owner.get()) && !rest.includes("--reset")) {
      console.error("An owner sign-in already exists. To replace it (signs out every session): covanto owner setup --reset");
      return 2;
    }
    if (!rt.encrypted) console.error("note: records are not encrypted at rest (set COVANTO_DATA_KEY)");
    const r = await setUpOwner(rt.owner);
    await rt.owner.audit({ at: new Date().toISOString(), action: rest.includes("--reset") ? "owner sign-in replaced" : "owner sign-in created", ip: "server" });
    console.log(`password        ${r.password}`);
    console.log(`authenticator   ${r.totpSecret}`);
    console.log(`                (or scan: ${r.otpauth})`);
    console.error("\nShown once. Save the password in a password manager and add the authenticator key to an app such as 1Password, Authy or Google Authenticator. Then restart the server; the dashboard is at /admin/ on the admin port.");
    return 0;
  }
  if (group !== "projects" || !cmd) {
    console.error(USAGE);
    return 2;
  }

  const cfg = loadConfig();
  const rt = await openRuntime(cfg);
  const deny = () => {
    throw new Error("not available in the owner tool");
  };
  const ports = new Proxy(
    {
      clock: { now: () => new Date() },
      random: { id: (p: string) => `${p}_${Date.now().toString(36)}${randomBytes(10).toString("hex")}`.slice(0, 40), float: () => Math.random() },
      payTo: rt.payTo,
      checkXpub: rt.checkXpub,
    } as Partial<EnginePorts>,
    { get: (t, k) => (k in t ? t[k as keyof typeof t] : deny) },
  ) as EnginePorts;
  const engine = new CovantoEngine(ports, { pepper: cfg.pepper, checkoutBase: cfg.checkoutOrigin, routers: cfg.routers, hotWallets: cfg.hotWallets, livemode: cfg.production }, rt.store);
  if (!rt.encrypted) console.error("note: records are not encrypted at rest (set COVANTO_DATA_KEY)");

  if (cmd === "add") {
    const { values } = parseArgs({
      args: rest,
      options: {
        name: { type: "string" },
        domain: { type: "string" },
        webhook: { type: "string" },
        origin: { type: "string", multiple: true },
        settle: { type: "string" },
        "settle-xpub": { type: "string" },
      },
    });
    const [chain, symbol, address] = (values.settle ?? "").split(":");
    if (!values.name || !values.domain || !values.webhook || !values.origin?.length || !chain || !symbol || !address) {
      console.error(USAGE);
      return 2;
    }
    const r = await engine.registerMerchant({
      name: values.name,
      domain: values.domain,
      webhookUrl: values.webhook,
      allowedOrigins: values.origin,
      settlement: { chain: chain as ChainId, symbol, address },
      ...(values["settle-xpub"] ? { settlementXpub: values["settle-xpub"] } : {}),
    });
    console.log(`project   ${r.merchant.id}  ${r.merchant.name} (${r.merchant.domain})`);
    console.log(`settles   ${symbol} on ${chain} to ${r.merchant.settlementXpub ? "a fresh address of yours for every payment" : r.merchant.settlement.address}`);
    console.log(`api key   ${r.apiKey}`);
    console.log(`webhook   ${r.webhookSecret}`);
    console.error("\nThe key and webhook secret are shown once. Put them in that project's server secrets, never in its website code.");
    return 0;
  }
  if (cmd === "list") {
    const all = await engine.merchants();
    if (all.length === 0) console.log("no projects yet: covanto projects add ...");
    for (const m of all) console.log(`${m.id}  ${m.name.padEnd(24)} ${m.domain.padEnd(28)} ${m.settlement.chain}  ${m.settlementXpub ? "fresh address per payment" : m.settlement.address}  key ${m.apiKey.keyId}`);
    return 0;
  }
  if (cmd === "rotate-key" && rest[0]) {
    const key = await engine.rotateApiKey(rest[0]);
    console.log(`api key   ${key}`);
    console.error("The old key stopped working just now. Update that project's server secret.");
    return 0;
  }
  console.error(USAGE);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);

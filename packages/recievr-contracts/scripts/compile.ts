/**
 * Compiles the contracts with the pinned compiler and writes the ABI and
 * bytecode to src/artifacts.json (and the test stand-ins to test/mocks.json),
 * so nothing else needs a compiler. Run after changing a .sol file.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const solc = require("solc");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const sources: Record<string, { content: string }> = {};
const add = (dir: string, prefix: string) => {
  for (const f of readdirSync(join(root, dir))) if (f.endsWith(".sol")) sources[`${prefix}${f}`] = { content: readFileSync(join(root, dir, f), "utf8") };
};
add("contracts", "");
add("contracts/test", "test/");

const input = {
  language: "Solidity",
  sources,
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: "cancun",
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
  },
};
const out = JSON.parse(solc.compile(JSON.stringify(input), { import: (p: string) => (sources[p] ? sources[p] : sources[p.replace(/^\.\.\//, "")] ?? { error: `not found: ${p}` }) }));
const errors = (out.errors ?? []).filter((e: { severity: string }) => e.severity === "error");
for (const e of out.errors ?? []) console.error(e.formattedMessage);
if (errors.length) process.exit(1);

type Art = { abi: unknown[]; bytecode: string; deployedBytecode: string };
const pick = (file: string, name: string): Art => {
  const c = out.contracts[file][name];
  return { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}`, deployedBytecode: `0x${c.evm.deployedBytecode.object}` };
};
const main = {
  compiler: solc.version(),
  RecievrRouter: pick("RecievrRouter.sol", "RecievrRouter"),
  RecievrForwarderFactory: pick("RecievrForwarder.sol", "RecievrForwarderFactory"),
  RecievrForwarder: pick("RecievrForwarder.sol", "RecievrForwarder"),
  RecievrLocal: pick("RecievrLocal.sol", "RecievrLocal"),
  RecievrHold: pick("RecievrHold.sol", "RecievrHold"),
};
writeFileSync(join(root, "src/artifacts.json"), `${JSON.stringify(main, null, 1)}\n`);
writeFileSync(join(root, "test/mocks.json"), `${JSON.stringify({ MockToken: pick("test/Mocks.sol", "MockToken"), MockSwapRouter: pick("test/Mocks.sol", "MockSwapRouter"), MockFeed: pick("test/Mocks.sol", "MockFeed"), FakeRouter: pick("test/Attackers.sol", "FakeRouter"), FakeUSDC: pick("test/Attackers.sol", "FakeUSDC"), ReentrantToken: pick("test/Attackers.sol", "ReentrantToken"), CutToken: pick("test/Attackers.sol", "CutToken"), BackToken: pick("test/Attackers.sol", "BackToken") }, null, 1)}\n`);
console.log(`compiled with ${main.compiler}`);

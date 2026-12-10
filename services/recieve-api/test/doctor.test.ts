import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HDKey } from "@scure/bip32";
import { doctor } from "../src/doctor.js";

const root = HDKey.fromMasterSeed(new Uint8Array(32).fill(7));

test("doctor: settings that would refuse to start are listed in words, and nothing is changed", async () => {
  const f = await doctor({ NODE_ENV: "production" });
  assert.ok(f.some((x) => x.level === "fix" && /RECIEVE_PEPPER must be at least 32 characters/.test(x.what)));
  assert.ok(f.some((x) => x.level === "fix" && /RECIEVE_DATA_KEY is required/.test(x.what)));
  assert.ok(!f.some((x) => /refusing to start/.test(x.what)), "no internal wording");
});

test("doctor: a sandbox with its settings in place reports what is still missing for owners", async () => {
  const env = {
    NODE_ENV: "production",
    RECIEVE_SANDBOX: "1",
    RECIEVE_SANDBOX_CONFIRM: "no-real-money",
    RECIEVE_PEPPER: "x".repeat(40),
    RECIEVE_DATA_DIR: mkdtempSync(join(tmpdir(), "doctor-")),
    RECIEVE_DATA_KEY: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
    RECIEVE_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/1").publicExtendedKey,
    RECIEVE_HOT_ARBITRUM: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
    RECIEVE_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey,
    RECIEVE_CHECKOUT_ORIGIN: "https://pay.example.com",
    RECIEVE_DASHBOARD_ORIGIN: "https://desk.example.com",
  };
  const f = await doctor(env);
  assert.ok(f.some((x) => x.level === "ok" && /settings load/.test(x.what)));
  assert.ok(f.some((x) => x.level === "check" && /sandbox server/.test(x.what)));
  assert.ok(f.some((x) => x.level === "fix" && /owner alerts only reach the server log/.test(x.what)));
  assert.ok(f.some((x) => x.level === "fix" && /backup key/.test(x.what)));
});

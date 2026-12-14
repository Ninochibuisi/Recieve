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
  assert.ok(f.some((x) => x.level === "fix" && /RECIEVR_PEPPER must be at least 32 characters/.test(x.what)));
  assert.ok(f.some((x) => x.level === "fix" && /RECIEVR_DATA_KEY is required/.test(x.what)));
  assert.ok(!f.some((x) => /refusing to start/.test(x.what)), "no internal wording");
});

test("doctor: a sandbox with its settings in place reports what is still missing for owners", async () => {
  const env = {
    NODE_ENV: "production",
    RECIEVR_SANDBOX: "1",
    RECIEVR_SANDBOX_CONFIRM: "no-real-money",
    RECIEVR_PEPPER: "x".repeat(40),
    RECIEVR_DATA_DIR: mkdtempSync(join(tmpdir(), "doctor-")),
    RECIEVR_DATA_KEY: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
    RECIEVR_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/1").publicExtendedKey,
    RECIEVR_HOT_ARBITRUM: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
    RECIEVR_VAULT_XPUB_ARBITRUM: root.derive("m/44'/60'/0'/2").publicExtendedKey,
    RECIEVR_CHECKOUT_ORIGIN: "https://pay.example.com",
    RECIEVR_DASHBOARD_ORIGIN: "https://desk.example.com",
  };
  const f = await doctor(env);
  assert.ok(f.some((x) => x.level === "ok" && /settings load/.test(x.what)));
  assert.ok(f.some((x) => x.level === "check" && /sandbox server/.test(x.what)));
  assert.ok(f.some((x) => x.level === "fix" && /owner alerts only reach the server log/.test(x.what)));
  assert.ok(f.some((x) => x.level === "fix" && /backup key/.test(x.what)));
});

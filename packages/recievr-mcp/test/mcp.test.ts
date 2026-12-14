import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type Env } from "../src/server.js";
import { guide } from "../src/guide.js";
import { FRAMEWORKS, FRAMEWORK_NAMES, VERIFY_PHP, VERIFY_PYTHON, VERIFY_RUBY } from "../src/snippets.js";

const SECRET = "whsec_test_0123456789abcdef";
const NOW = 1_765_000_000_000;
const TEST_KEY = `rcsk_test_${"A".repeat(12)}_${"b".repeat(43)}`;
const LIVE_KEY = `rcsk_live_${"A".repeat(12)}_${"b".repeat(43)}`;

const sign = (body: string, t = Math.floor(NOW / 1000), secret = SECRET) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const event = (livemode = false) => JSON.stringify({ id: "evt_1", type: "checkout.session.completed", created: NOW / 1000, livemode, data: { session_id: "sess_1", reference: "order_1", amount_cents: 12900 } });

async function connect(env: Env, f?: typeof fetch) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(env, f, () => NOW).connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), error: !!r.isError };
  };
  return { client, call };
}

test("an assistant sees the guide, code, SDK, webhook checker and test checkouts", async () => {
  const { client, call } = await connect({});
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["recievr_check_webhook", "recievr_code", "recievr_create_test_checkout", "recievr_get_test_checkout", "recievr_guide", "recievr_node_sdk"]);
  assert.match((await call("recievr_guide", { section: "webhooks" })).text, /raw body/);
  assert.match((await call("recievr_node_sdk")).text, /export async function verifyWebhook/);
  for (const fw of FRAMEWORK_NAMES) assert.match((await call("recievr_code", { framework: fw })).text, /\/v1\/sessions|sessions\.create/);
});

test("the guide and code read the amount on the server and verify before parsing", () => {
  const all = guide();
  assert.ok(!all.includes("\u2014"), "no em dashes");
  assert.match(all, /never from the browser/);
  for (const fw of FRAMEWORK_NAMES) {
    const code = FRAMEWORKS[fw].code;
    assert.match(code, /verif/i, `${fw} verifies`);
    assert.match(code, /PAID|paid/, `${fw} reads the checkout back`);
    assert.ok(!/rcsk_(live|test)_[A-Za-z0-9]{12}/.test(code), `${fw} has no key in it`);
  }
});

test("the Python, PHP and Ruby signature checks accept real deliveries and refuse forged, stale and replayed ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "recievr-mcp-"));
  const body = event();
  const t = Math.floor(Date.now() / 1000);
  const cases: [string, string, string, boolean][] = [
    ["good", body, sign(body, t), true],
    ["changed body", body.replace("12900", "1"), sign(body, t), false],
    ["wrong secret", body, sign(body, t, "whsec_other"), false],
    ["stale", body, sign(body, t - 600), false],
    ["unsigned", body, "", false],
    ["rotation: second v1 matches", body, `${sign(body, t, "whsec_old")},v1=${sign(body, t).split("v1=")[1]}`, true],
  ];
  writeFileSync(join(dir, "cases.json"), JSON.stringify(cases));
  writeFileSync(join(dir, "v.py"), `${VERIFY_PYTHON}\nimport sys\nfor name, b, h, ok in json.load(open(sys.argv[1])):\n    try:\n        recievr_verify(b.encode(), h or None, ${JSON.stringify(SECRET)}); got = True\n    except ValueError:\n        got = False\n    print(name, got == ok)\n`);
  writeFileSync(join(dir, "v.php"), `<?php\n${VERIFY_PHP}\nforeach (json_decode(file_get_contents($argv[1]), true) as [$name, $b, $h, $ok]) {\n  try { recievr_verify($b, $h ?: null, ${JSON.stringify(SECRET)}); $got = true; } catch (RuntimeException $e) { $got = false; }\n  echo $name, ' ', $got === $ok ? 'True' : 'False', "\\n";\n}\n`);
  writeFileSync(join(dir, "v.rb"), `${VERIFY_RUBY}\nJSON.parse(File.read(ARGV[0])).each do |name, b, h, ok|\n  got = begin; recievr_verify(b, h.empty? ? nil : h, ${JSON.stringify(SECRET)}); true; rescue ArgumentError; false; end\n  puts "#{name} #{got == ok ? 'True' : 'False'}"\nend\n`);
  for (const [bin, file] of [["python3", "v.py"], ["php", "v.php"], ["ruby", "v.rb"]] as const) {
    let out: string;
    try {
      out = execFileSync(bin, [join(dir, file), join(dir, "cases.json")], { encoding: "utf8" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // not installed here
      throw err;
    }
    const lines = out.trim().split("\n");
    assert.equal(lines.length, cases.length, `${bin}: ${out}`);
    for (const l of lines) assert.ok(l.endsWith(" True"), `${bin}: ${l}`);
  }
});

test("the webhook checker explains failures and never shows live events", async () => {
  const { call } = await connect({ RECIEVR_WEBHOOK_SECRET: SECRET });
  const body = event();
  const ok = await call("recievr_check_webhook", { raw_body: body, signature_header: sign(body) });
  assert.equal(ok.error, false);
  assert.match(ok.text, /Signature good.*checkout\.session\.completed/s);

  const pretty = JSON.stringify(JSON.parse(body), null, 2);
  const re = await call("recievr_check_webhook", { raw_body: pretty, signature_header: sign(body) });
  assert.equal(re.error, true);
  assert.match(re.text, /re-encodes it/);

  const wrong = await call("recievr_check_webhook", { raw_body: body, signature_header: sign(body, undefined, "whsec_other") });
  assert.match(wrong.text, /secret is probably wrong/);

  const stale = await call("recievr_check_webhook", { raw_body: body, signature_header: sign(body, NOW / 1000 - 900) });
  assert.match(stale.text, /900 seconds old/);

  const live = event(true);
  const l = await call("recievr_check_webhook", { raw_body: live, signature_header: sign(live) });
  assert.equal(l.error, true);
  assert.ok(!l.text.includes("order_1"), "live payment details aren't shown");

  const none = await connect({});
  assert.match((await none.call("recievr_check_webhook", { raw_body: body, signature_header: sign(body) })).text, /not in the chat/);
});

test("test checkouts use the test key from configuration and live keys are refused before any request", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (init.method === "POST") return Response.json({ id: "sess_abc", checkout_url: "https://pay.example.com/?session=sess_abc#tok", client_token: "tok", expires_at: "2026-12-04T13:00:00Z" });
    return Response.json({ id: "sess_abc", state: "awaiting_payment", amount_cents: 12900, reference: "order_1", created_at: "x", expires_at: "y" });
  }) as unknown as typeof fetch;

  const live = await connect({ RECIEVR_URL: "https://pay.example.com", RECIEVR_API_KEY: LIVE_KEY }, f);
  const r = await live.call("recievr_create_test_checkout", { amount_cents: 12900, reference: "order_1" });
  assert.equal(r.error, true);
  assert.match(r.text, /only works with test keys/);
  assert.match((await live.call("recievr_get_test_checkout", { session_id: "sess_abc" })).text, /only works with test keys/);
  const restricted = await connect({ RECIEVR_URL: "https://pay.example.com", RECIEVR_API_KEY: LIVE_KEY.replace("rcsk", "rcrk") }, f);
  assert.match((await restricted.call("recievr_create_test_checkout", { amount_cents: 12900, reference: "o" })).text, /only works with test keys/);
  assert.equal(calls.length, 0, "nothing was sent with a live key");

  const missing = await connect({}, f);
  assert.match((await missing.call("recievr_create_test_checkout", { amount_cents: 12900, reference: "o" })).text, /not to the chat/);

  const t = await connect({ RECIEVR_URL: "https://pay.example.com", RECIEVR_API_KEY: TEST_KEY }, f);
  const c = await t.call("recievr_create_test_checkout", { amount_cents: 12900, reference: "order_1" });
  assert.equal(c.error, false);
  assert.match(c.text, /\$129\.00.*https:\/\/pay\.example\.com\/\?session=sess_abc/s);
  assert.equal(calls[0]?.url, "https://pay.example.com/v1/sessions");
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { amount_cents: 12900, reference: "order_1" });
  assert.ok(!c.text.includes(TEST_KEY), "the key never comes back into the chat");
  assert.match((await t.call("recievr_get_test_checkout", { session_id: "sess_abc" })).text, /awaiting_payment/);

  const bad = await t.call("recievr_create_test_checkout", { amount_cents: 12.5, reference: "o" });
  assert.equal(bad.error, true, "fractions of a cent are refused");
});

/**
 * Runs every code sample for real. Checkout samples call a local server that checks the request;
 * signature samples check a signed update, accept a second signature after a new secret, and refuse
 * a tampered body.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createHmac } from "node:crypto";
import { checkoutSample, verifySample, type Lang } from "../src/samples.ts";

const run = promisify(execFile);
/** Recievr's signature, written out here so the samples are checked against the format, not our own code. */
const signWebhook = (secret: string, body: string, t: number) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const RUNNERS: Record<Exclude<Lang, "curl">, { file: string; cmd: (f: string) => [string, string[]] }> = {
  node: { file: "s.mjs", cmd: (f) => ["node", [f]] },
  python: { file: "s.py", cmd: (f) => ["python3", ["-I", f]] },
  php: { file: "s.php", cmd: (f) => ["php", [f]] },
  go: { file: "main.go", cmd: (f) => ["go", ["run", f]] },
  ruby: { file: "s.rb", cmd: (f) => ["ruby", [f]] },
};
const has = async (bin: string) => run(bin, ["--version"]).then(() => true, () => run(bin, ["version"]).then(() => true, () => false));

async function exec(lang: Exclude<Lang, "curl">, code: string, env: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), `sample-${lang}-`));
  const r = RUNNERS[lang];
  await writeFile(join(dir, r.file), code);
  const [bin, args] = r.cmd(join(dir, r.file));
  return run(bin, args, { cwd: dir, env: { ...process.env, GOFLAGS: "-mod=mod", ...env }, timeout: 120_000 });
}

for (const lang of Object.keys(RUNNERS) as Exclude<Lang, "curl">[]) {
  const bin = RUNNERS[lang].cmd("x")[0];
  test(`${lang}: the checkout sample makes the right call and prints the link`, async (t) => {
    if (!(await has(bin))) return t.skip(`${bin} isn't installed here`);
    const seen: { auth?: string; idem?: string; type?: string; body?: unknown; path?: string }[] = [];
    const server = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        seen.push({ auth: req.headers.authorization, idem: req.headers["idempotency-key"] as string, type: req.headers["content-type"], body: JSON.parse(b), path: req.url });
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: "sess_x", checkout_url: "https://checkout.example/?session=sess_x#tok" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const code = checkoutSample(lang, { base: `http://127.0.0.1:${port}`, keyHint: "rcsk_test_…", amount: 4900, reference: "order-1001" });
      const out = await exec(lang, code, { RECIEVR_API_KEY: "rcsk_test_abc" });
      assert.equal(out.stdout.trim(), "https://checkout.example/?session=sess_x#tok");
      assert.deepEqual(seen, [{ auth: "Bearer rcsk_test_abc", idem: "order-1001", type: "application/json", body: { amount_cents: 4900, reference: "order-1001" }, path: "/v1/sessions" }]);
    } finally {
      server.close();
    }
  });

  test(`${lang}: the signature sample takes a real update, either secret after a change, and refuses a changed body`, async (t) => {
    if (!(await has(bin))) return t.skip(`${bin} isn't installed here`);
    const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", created: 1, livemode: false, data: { session_id: "sess_x" } });
    const now = Math.floor(Date.now() / 1000);
    const sig = signWebhook("whsec_new", body, now);
    const both = `${sig},v1=${signWebhook("whsec_old", body, now).split(",v1=")[1]}`;
    const code = verifySample(lang);
    assert.equal((await exec(lang, code, { RAW_BODY: body, SIGNATURE: sig, RECIEVR_WEBHOOK_SECRET: "whsec_new" })).stdout.trim(), "checkout.session.completed");
    assert.equal((await exec(lang, code, { RAW_BODY: body, SIGNATURE: both, RECIEVR_WEBHOOK_SECRET: "whsec_old" })).stdout.trim(), "checkout.session.completed", "a server still on the old secret");
    await assert.rejects(exec(lang, code, { RAW_BODY: body.replace("sess_x", "sess_y"), SIGNATURE: sig, RECIEVR_WEBHOOK_SECRET: "whsec_new" }), "a changed body is refused");
    await assert.rejects(exec(lang, code, { RAW_BODY: body, SIGNATURE: signWebhook("whsec_new", body, now - 600), RECIEVR_WEBHOOK_SECRET: "whsec_new" }), "an old update is refused");
  });
}

test("store plugin: the signature check accepts genuine updates and refuses everything else", async (t) => {
  if (!(await has("php"))) return t.skip("php isn't installed here");
  const out = await run("php", [new URL("../../../plugins/woocommerce/test/signature-test.php", import.meta.url).pathname]);
  assert.doesNotMatch(out.stdout, /FAIL/);
  assert.equal(out.stdout.trim().split("\n").length, 7);
});

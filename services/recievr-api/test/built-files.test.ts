import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import Fastify from "fastify";
import { sendBuilt } from "../src/built-files.js";

async function setup() {
  const dist = await mkdtemp(join(tmpdir(), "built-"));
  await mkdir(join(dist, "assets"));
  const code = "const a = 'the same words again and again';\n".repeat(200);
  await writeFile(join(dist, "assets", "index-abc.js"), code);
  await writeFile(join(dist, "assets", "font-abc.woff2"), Buffer.alloc(500, 7));
  await writeFile(join(dist, "secret.js"), "no");
  const app = Fastify();
  app.get("/assets/:file", (req, reply) => sendBuilt(req, reply, dist, "public, max-age=31536000, immutable"));
  return { dist, code, get: (file: string, takes?: string) => app.inject({ url: `/assets/${file}`, headers: takes ? { "accept-encoding": takes } : {} }) };
}

test("built files go out as small as the browser takes them, and read back exactly", async () => {
  const t = await setup();
  const br = await t.get("index-abc.js", "gzip, deflate, br");
  assert.equal(br.headers["content-encoding"], "br");
  assert.equal(br.headers.vary, "accept-encoding");
  assert.match(String(br.headers["content-type"]), /^text\/javascript/);
  assert.ok(br.rawPayload.length < t.code.length / 20);
  assert.equal(brotliDecompressSync(br.rawPayload).toString(), t.code);
  const gz = await t.get("index-abc.js", "gzip");
  assert.equal(gunzipSync(gz.rawPayload).toString(), t.code);
  const plain = await t.get("index-abc.js");
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(plain.body, t.code);
  const font = await t.get("font-abc.woff2", "br");
  assert.equal(font.headers["content-encoding"], undefined, "already as small as it gets");
  assert.equal(font.rawPayload.length, 500);
});

test("PEN: only built files by their plain names, and a miss isn't remembered", async () => {
  const t = await setup();
  for (const f of ["..%2fsecret.js", "%2e%2e%2fsecret.js", ".env", "index-abc.js.map", "nothing.js", "index-abc.js%00", "a/b.js"]) assert.equal((await t.get(f)).statusCode, 404, f);
  await writeFile(join(t.dist, "assets", "nothing.js"), "here now");
  assert.equal((await t.get("nothing.js")).body, "here now");
});

/** The API talks to the signer over mutual TLS: no client certificate, no answer. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { HttpSigner, signerFetch } from "../src/adapters.js";

const dir = mkdtempSync(join(tmpdir(), "recievr-mtls-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
const p = (f: string) => join(dir, f);

// One authority for the signer's certificate, another for callers; and a stranger's.
for (const ca of ["server-ca", "client-ca", "other-ca"]) {
  ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", `/CN=${ca}`, "-keyout", `${ca}.key`, "-out", `${ca}.crt`);
}
const sign = (name: string, ca: string, ext: string) => {
  writeFileSync(p(`${name}.ext`), ext);
  ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", `/CN=${name}`, "-keyout", `${name}.key`, "-out", `${name}.csr`);
  ssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${ca}.crt`, "-CAkey", `${ca}.key`, "-CAcreateserial", "-days", "1", "-out", `${name}.crt`, "-extfile", `${name}.ext`);
};
sign("signer", "server-ca", "subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n");
sign("api", "client-ca", "extendedKeyUsage=clientAuth\n");
sign("intruder", "other-ca", "extendedKeyUsage=clientAuth\n");

const server = createServer(
  { cert: readFileSync(p("signer.crt")), key: readFileSync(p("signer.key")), ca: readFileSync(p("client-ca.crt")), requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3" },
  (req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ approvals: [], credentials: [], rpId: "x", sawSignature: typeof req.headers["x-recievr-signature"] === "string" }));
  },
);
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());
const url = `https://localhost:${(server.address() as AddressInfo).port}`;
const KEY = "k".repeat(40);

test("with the API's client certificate the signer answers, and requests stay HMAC-signed", async () => {
  const signer = new HttpSigner(url, KEY, signerFetch({ cert: p("api.crt"), key: p("api.key"), ca: p("server-ca.crt") }));
  const r = (await signer.approvals()) as unknown as { sawSignature: boolean };
  assert.equal(r.sawSignature, true);
});

test("without a client certificate, or with one the signer didn't issue, there is no answer", async () => {
  // Trusts the signer, but has no certificate of its own: the handshake fails.
  await assert.rejects(
    new Promise((resolve, reject) => {
      const req = request(`${url}/v1/approvals`, { ca: readFileSync(p("server-ca.crt")), minVersion: "TLSv1.3" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    }),
  );
  await assert.rejects(new HttpSigner(url, KEY, signerFetch({ cert: p("intruder.crt"), key: p("intruder.key"), ca: p("server-ca.crt") })).approvals());
});

test("a signer whose certificate wasn't signed by the expected authority is refused", async () => {
  await assert.rejects(new HttpSigner(url, KEY, signerFetch({ cert: p("api.crt"), key: p("api.key"), ca: p("other-ca.crt") })).approvals(), /certificate/);
});

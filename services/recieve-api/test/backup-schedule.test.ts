import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { newestBackup, runBackup, signV4 } from "../src/backup-schedule.js";

const AWS = { keyId: "AKIAIOSFODNN7EXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "s3", amzDate: "20130524T000000Z" };

test("uploads are signed exactly as the storage service's published examples", () => {
  const get = signV4({
    ...AWS,
    method: "GET",
    url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
    headers: { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "x-amz-date": AWS.amzDate },
    payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  });
  assert.match(get, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  const put = signV4({
    ...AWS,
    method: "PUT",
    url: new URL("https://examplebucket.s3.amazonaws.com/test$file.text"),
    headers: { host: "examplebucket.s3.amazonaws.com", date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-date": AWS.amzDate, "x-amz-storage-class": "REDUCED_REDUNDANCY", "x-amz-content-sha256": "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072" },
    payloadHash: "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
  });
  assert.match(put, /Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/);
});

const url = process.env.RECIEVE_TEST_DATABASE_URL;
test("a scheduled run backs up, sends the sealed file off the machine, and keeps only the newest", { skip: url ? false : "set RECIEVE_TEST_DATABASE_URL to run against a real Postgres" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "recieve-sched-"));
  for (const d of ["20260101T000000Z", "20260102T000000Z", "20260103T000000Z"]) await writeFile(join(dir, `recieve-${d}.enc`), "old");
  await writeFile(join(dir, "notes.txt"), "not ours");
  const sent: { url: string; auth: string; body: Buffer }[] = [];
  const fetchImpl = (async (u: URL, init: RequestInit & { body: AsyncIterable<Buffer> }) => {
    const parts: Buffer[] = [];
    for await (const c of init.body) parts.push(Buffer.from(c));
    sent.push({ url: u.toString(), auth: String((init.headers as Record<string, string>).authorization), body: Buffer.concat(parts) });
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  const r = await runBackup({ databaseUrl: url!, key: ["b1", randomBytes(32)], dir, keep: 2, now: () => new Date("2026-12-10T03:00:00Z"), offsite: { url: "https://backups.example.com/recieve", region: "eu-west-1", keyId: "AKID", secret: "s" }, fetchImpl });
  assert.equal(r.uploaded, "https://backups.example.com/recieve/recieve-20261210T030000Z.enc");
  assert.deepEqual(sent[0]!.body, await readFile(r.file), "the copy is the sealed file, byte for byte");
  assert.match(sent[0]!.auth, /^AWS4-HMAC-SHA256 Credential=AKID\/20261210\/eu-west-1\/s3\/aws4_request/);
  assert.ok(!sent[0]!.body.includes(Buffer.from("recieve_ledger")), "nothing readable leaves the machine");
  assert.deepEqual((await readdir(dir)).sort(), ["notes.txt", "recieve-20260103T000000Z.enc", "recieve-20261210T030000Z.enc"]);
  assert.ok((await newestBackup(dir))!.file.endsWith("recieve-20261210T030000Z.enc"));

  const failing = (async () => new Response(null, { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(runBackup({ databaseUrl: url!, key: ["b1", randomBytes(32)], dir, keep: 1, now: () => new Date("2026-12-11T03:00:00Z"), offsite: { url: "https://backups.example.com/recieve", region: "eu-west-1", keyId: "AKID", secret: "s" }, fetchImpl: failing }), /refused the upload \(403\)/);
  assert.equal((await readdir(dir)).filter((n) => n.endsWith(".enc")).length, 3, "a failed upload removes nothing");
});

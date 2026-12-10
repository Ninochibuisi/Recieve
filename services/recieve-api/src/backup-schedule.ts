/**
 * Daily backups, run by the server holding the timed jobs.
 *
 * Each run writes one sealed backup (see backup.ts) to RECIEVE_BACKUP_DIR, keeps the newest
 * RECIEVE_BACKUP_KEEP (default 14) and, when RECIEVE_BACKUP_S3_URL is set, uploads a copy to S3-compatible
 * storage off this machine. The copy is the same sealed file: the storage never sees a readable byte, and
 * the backup key is never sent anywhere. Failures alert the owners; nothing here touches live records.
 */
import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { backup, type Manifest } from "./backup.js";

export type OffsiteConfig = {
  /** https://<bucket host>/<optional prefix>, e.g. https://recieve-backups.s3.eu-west-1.amazonaws.com/db */
  url: string;
  region: string;
  keyId: string;
  secret: string;
  /** Defaults to "s3". */
  service?: string;
};

export type ScheduleConfig = {
  databaseUrl: string;
  key: [string, Buffer];
  dir: string;
  keep: number;
  offsite?: OffsiteConfig;
  now?: () => Date;
  fetchImpl?: typeof fetch;
};

const NAME = /^recieve-(\d{8}T\d{6}Z)\.enc$/;
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** The newest backup file in `dir` and its age in hours, or null if there is none. */
export async function newestBackup(dir: string, now = new Date()): Promise<{ file: string; hours: number } | null> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => NAME.test(n)).sort();
  const last = names.at(-1);
  if (!last) return null;
  const s = await stat(join(dir, last));
  return { file: join(dir, last), hours: (now.getTime() - s.mtimeMs) / 3_600_000 };
}

/** One run: back up, upload a copy off this machine, then trim old local files. */
export async function runBackup(cfg: ScheduleConfig): Promise<{ file: string; manifest: Manifest; uploaded: string | null; removed: string[] }> {
  const now = (cfg.now ?? (() => new Date()))();
  const name = `recieve-${stamp(now)}.enc`;
  const file = join(cfg.dir, name);
  const manifest = await backup({ url: cfg.databaseUrl, key: cfg.key, out: file });
  let uploaded: string | null = null;
  if (cfg.offsite) uploaded = await putObject(cfg.offsite, name, file, now, cfg.fetchImpl ?? fetch);
  // Only after the new file exists (and, when set up, is off the machine) are old ones removed.
  const names = (await readdir(cfg.dir)).filter((n) => NAME.test(n)).sort();
  const removed = names.slice(0, Math.max(0, names.length - cfg.keep));
  for (const n of removed) await unlink(join(cfg.dir, n));
  return { file, manifest, uploaded, removed };
}

/* ---------- S3-compatible upload, signed with AWS Signature Version 4 ---------- */

const sha256hex = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const hmac = (k: Buffer | string, v: string) => createHmac("sha256", k).update(v).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Signs one request. Exported for the published test vector. */
export function signV4(r: { method: string; url: URL; headers: Record<string, string>; payloadHash: string; region: string; service: string; keyId: string; secret: string; amzDate: string }): string {
  const date = r.amzDate.slice(0, 8);
  const names = Object.keys(r.headers).map((h) => h.toLowerCase()).sort();
  const canonicalHeaders = names.map((h) => `${h}:${String(Object.entries(r.headers).find(([k]) => k.toLowerCase() === h)![1]).trim().replace(/\s+/g, " ")}\n`).join("");
  const signed = names.join(";");
  const path = r.url.pathname.split("/").map((p) => enc(decodeURIComponent(p))).join("/") || "/";
  const query = [...r.url.searchParams.entries()].map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join("&");
  const canonical = [r.method, path, query, canonicalHeaders, signed, r.payloadHash].join("\n");
  const scope = `${date}/${r.region}/${r.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", r.amzDate, scope, sha256hex(canonical)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${r.secret}`, date), r.region), r.service), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${r.keyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
}

async function fileHash(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

async function putObject(o: OffsiteConfig, name: string, file: string, now: Date, fetchImpl: typeof fetch): Promise<string> {
  const base = new URL(o.url);
  if (base.protocol !== "https:") throw new Error("the backup storage address must be https");
  const url = new URL(`${base.pathname.replace(/\/+$/, "")}/${name}`, base);
  const amzDate = stamp(now);
  const payloadHash = await fileHash(file);
  const size = (await stat(file)).size;
  const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate, "content-length": String(size), "content-type": "application/octet-stream" };
  const authorization = signV4({ method: "PUT", url, headers, payloadHash, region: o.region, service: o.service ?? "s3", keyId: o.keyId, secret: o.secret, amzDate });
  const { host: _h, ...send } = headers;
  const res = await fetchImpl(url, { method: "PUT", headers: { ...send, authorization }, body: createReadStream(file) as unknown as BodyInit, duplex: "half" } as RequestInit);
  if (!res.ok) throw new Error(`the backup storage refused the upload (${res.status})`);
  return url.toString();
}

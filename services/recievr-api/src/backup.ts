/**
 * Encrypted backups, and restores that prove themselves.
 *
 * A backup is a `pg_dump` (custom format) taken from one database snapshot,
 * with a manifest from that same snapshot: the ledger's head and the row
 * count of every table. All of it is encrypted with AES-256-GCM under a
 * backup key of its own (RECIEVR_BACKUP_KEY), not the data keys, so a stolen
 * backup and a stolen server are two separate thefts. Records inside were
 * already sealed with the data keys; this adds a second lock and hides even
 * the table shapes and counts.
 *
 * A restore refuses a file that was changed in any way (the GCM tag is
 * checked before a single row is loaded) and a database that isn't empty.
 * Afterwards it compares every table's row count with the manifest and walks
 * the ledger end to end up to the head recorded at backup time, so a backup
 * that can't be read back is found in a drill, not on the bad day.
 *
 * File: "RECIEVR-BACKUP 1\n", a header line (JSON: key id, iv), the
 * ciphertext of [4-byte length][manifest JSON][dump], then the 16-byte tag.
 * The magic and header are authenticated too.
 */
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import pg from "pg";

const MAGIC = Buffer.from("RECIEVR-BACKUP 1\n");
const TAG = 16;

export type Manifest = {
  createdAt: string;
  /** Database name only, never the address or login. */
  database: string;
  ledger: { n: number; hash: string };
  rows: Record<string, number>;
  dump: string;
};

/** RECIEVR_BACKUP_KEY="b2:<base64 32 bytes>,b1:<...>": newest first; older keys only read old backups. */
export function parseBackupKeys(v: string | undefined): [string, Buffer][] {
  if (!v?.trim()) return [];
  return v.split(",").map((pair) => {
    const [id, b64] = pair.trim().split(":");
    const key = Buffer.from(b64 ?? "", "base64");
    if (!id || !/^[a-z0-9_-]{1,16}$/i.test(id) || key.length !== 32) throw new Error("RECIEVR_BACKUP_KEY must be id:base64 pairs of 32-byte keys, e.g. b1:$(openssl rand -base64 32)");
    return [id, key];
  });
}

/* ---------- the file format, on streams ---------- */

/** Writes the encrypted file: header, then everything from `plain`, then the tag. */
export async function sealTo(plain: Readable, out: Writable, key: [string, Buffer]): Promise<void> {
  const iv = randomBytes(12);
  const header = Buffer.from(`${JSON.stringify({ alg: "aes-256-gcm", key: key[0], iv: iv.toString("base64") })}\n`);
  const c = createCipheriv("aes-256-gcm", key[1], iv);
  c.setAAD(Buffer.concat([MAGIC, header]));
  out.write(Buffer.concat([MAGIC, header]));
  await pipeline(
    plain,
    c,
    new Transform({
      transform(chunk, _e, done) {
        done(null, chunk);
      },
      flush(done) {
        done(null, c.getAuthTag());
      },
    }),
    out,
  );
}

/** Reads the header, and gives back a decrypting stream over the body (the tag is checked when it ends). */
export async function openFrom(file: string, keys: [string, Buffer][]): Promise<Readable> {
  const fh = await open(file, "r");
  let head: Buffer;
  try {
    const buf = Buffer.alloc(MAGIC.length + 512);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    head = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a Recievr backup");
  const nl = head.indexOf(0x0a, MAGIC.length);
  if (nl < 0) throw new Error("backup header is damaged");
  const headerBuf = head.subarray(MAGIC.length, nl + 1);
  let h: { alg?: string; key?: string; iv?: string };
  try {
    h = JSON.parse(headerBuf.toString());
  } catch {
    throw new Error("backup header is damaged");
  }
  const key = keys.find(([id]) => id === h.key)?.[1];
  if (!key) throw new Error(`this backup was made with backup key "${String(h.key)}", which isn't in RECIEVR_BACKUP_KEY`);
  if (h.alg !== "aes-256-gcm" || typeof h.iv !== "string") throw new Error("backup header is damaged");
  const size = (await stat(file)).size;
  const bodyStart = nl + 1;
  if (size < bodyStart + TAG) throw new Error("backup is cut short");
  const fh2 = await open(file, "r");
  const tag = Buffer.alloc(TAG);
  await fh2.read(tag, 0, TAG, size - TAG);
  await fh2.close();
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(h.iv, "base64"));
  d.setAAD(Buffer.concat([MAGIC, headerBuf]));
  d.setAuthTag(tag);
  if (size - TAG - 1 < bodyStart) throw new Error("backup is cut short");
  return createReadStream(file, { start: bodyStart, end: size - TAG - 1 }).pipe(d);
}

/** Splits [4-byte length][manifest][rest]: the manifest to `onManifest`, the rest passed on. */
function manifestSplitter(onManifest: (m: Manifest) => void): Transform {
  let pending = Buffer.alloc(0);
  let need: number | null = null;
  let done = false;
  return new Transform({
    transform(chunk: Buffer, _e, cb) {
      if (done) return cb(null, chunk);
      pending = Buffer.concat([pending, chunk]);
      if (need === null && pending.length >= 4) {
        need = pending.readUInt32BE(0);
        if (need > 10_000_000) return cb(new Error("backup manifest is damaged"));
      }
      if (need !== null && pending.length >= 4 + need) {
        try {
          onManifest(JSON.parse(pending.subarray(4, 4 + need).toString()) as Manifest);
        } catch {
          return cb(new Error("backup manifest is damaged"));
        }
        done = true;
        const rest = pending.subarray(4 + need);
        pending = Buffer.alloc(0);
        return cb(null, rest);
      }
      cb();
    },
    flush(cb) {
      cb(done ? null : new Error("backup manifest is missing"));
    },
  });
}

/* ---------- Postgres ---------- */

/** A connection string without its password, which goes to the tools by environment instead of the process list. */
function forTools(url: string): { url: string; env: NodeJS.ProcessEnv } {
  const u = new URL(url);
  const password = decodeURIComponent(u.password);
  u.password = "";
  return { url: u.toString(), env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) } };
}

function tool(bin: string): string {
  return process.env.RECIEVR_PG_BIN ? join(process.env.RECIEVR_PG_BIN, bin) : bin;
}

async function countRows(c: pg.Client): Promise<Record<string, number>> {
  const t = await c.query<{ name: string }>("select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1");
  const rows: Record<string, number> = {};
  for (const { name } of t.rows) rows[name] = Number((await c.query<{ n: string }>(`select count(*)::text as n from "${name.replace(/"/g, '""')}"`)).rows[0]?.n ?? 0);
  return rows;
}

/** Takes a backup of `url` into `out`. Returns its manifest. */
export async function backup(opts: { url: string; key: [string, Buffer]; out: string }): Promise<Manifest> {
  const c = new pg.Client({ connectionString: opts.url, application_name: "recievr backup" });
  await c.connect();
  try {
    // One snapshot for the dump and the manifest, so they describe the same moment.
    await c.query("begin isolation level repeatable read read only");
    const snap = (await c.query<{ s: string }>("select pg_export_snapshot() as s")).rows[0]!.s;
    // Asked first, because a failed query would end the snapshot's transaction.
    const hasLedger = (await c.query<{ t: string | null }>("select to_regclass('public.recievr_ledger_head')::text as t")).rows[0]?.t != null;
    const head = hasLedger ? (await c.query<{ n: string; hash: string }>("select n::text as n, hash from recievr_ledger_head where id = 1")).rows[0] : undefined;
    const rows = await countRows(c);
    const t = forTools(opts.url);
    const version = await run(tool("pg_dump"), ["--version"], t.env);
    const manifest: Manifest = { createdAt: new Date().toISOString(), database: new URL(opts.url).pathname.slice(1), ledger: head ? { n: Number(head.n), hash: head.hash } : { n: 0, hash: "genesis" }, rows, dump: version.trim() };
    const dump = spawn(tool("pg_dump"), ["--format=custom", "--no-owner", "--no-privileges", `--snapshot=${snap}`, `--dbname=${t.url}`], { env: t.env, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    dump.stderr.on("data", (d: Buffer) => void (err += d.toString().slice(0, 2000)));
    const exited = new Promise<number>((r) => dump.on("close", (code) => r(code ?? 1)));
    const m = Buffer.from(JSON.stringify(manifest));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(m.length);
    const plain = new Transform({
      transform(chunk, _e, cb) {
        cb(null, chunk);
      },
    });
    plain.write(Buffer.concat([len, m]));
    dump.stdout.pipe(plain);
    const out = createWriteStream(opts.out, { mode: 0o600, flags: "wx" });
    const sealed = sealTo(plain, out, opts.key);
    const code = await exited;
    await sealed;
    if (code !== 0) {
      await rm(opts.out, { force: true });
      throw new Error(`pg_dump failed: ${err.trim()}`);
    }
    return manifest;
  } finally {
    await c.query("rollback").catch(() => {});
    await c.end();
  }
}

/**
 * Restores a backup into an empty database, then checks every table's row
 * count against the manifest. Returns the manifest; the caller then checks
 * the ledger up to `manifest.ledger` with the data keys.
 */
export async function restore(opts: { file: string; keys: [string, Buffer][]; into: string }): Promise<Manifest> {
  const c = new pg.Client({ connectionString: opts.into, application_name: "recievr restore" });
  await c.connect();
  const dir = await mkdtemp(join(tmpdir(), "recievr-restore-"));
  try {
    const existing = Number((await c.query<{ n: string }>("select count(*)::text as n from information_schema.tables where table_schema = 'public'")).rows[0]?.n ?? 0);
    if (existing > 0) throw new Error("refusing to restore: the target database is not empty. Restore into a new, empty database");
    // Decrypt to a private file first: nothing is loaded unless the whole file proves untouched.
    const dumpFile = join(dir, "dump");
    let manifest: Manifest | null = null;
    await pipeline(await openFrom(opts.file, opts.keys), manifestSplitter((m) => (manifest = m)), createWriteStream(dumpFile, { mode: 0o600 })).catch((e: Error) => {
      throw new Error(/unable to authenticate|unsupported state/i.test(e.message) ? "this backup was changed or damaged after it was made; nothing was restored" : e.message);
    });
    if (!manifest) throw new Error("backup manifest is missing");
    const m: Manifest = manifest;
    const t = forTools(opts.into);
    await run(tool("pg_restore"), ["--no-owner", "--no-privileges", "--exit-on-error", `--dbname=${t.url}`, dumpFile], t.env);
    const rows = await countRows(c);
    const diff = Object.keys({ ...m.rows, ...rows }).filter((k) => m.rows[k] !== rows[k]);
    if (diff.length) throw new Error(`restored row counts differ from the backup's: ${diff.map((k) => `${k} ${rows[k] ?? "missing"} (backup ${m.rows[k] ?? "missing"})`).join(", ")}`);
    return m;
  } finally {
    await rm(dir, { recursive: true, force: true });
    await c.end();
  }
}

function run(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d: Buffer) => void (out += d.toString()));
    p.stderr.on("data", (d: Buffer) => void (err += d.toString().slice(0, 2000)));
    p.on("error", (e) => reject(new Error(`${bin}: ${e.message} (install the Postgres client tools, or set RECIEVR_PG_BIN)`)));
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${bin} failed: ${err.trim()}`))));
  });
}

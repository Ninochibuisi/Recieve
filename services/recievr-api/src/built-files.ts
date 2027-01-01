/**
 * Sends an app's built files as small as the browser can take them. Each is compressed once and kept: the names carry a
 * hash, so a file never changes under its name. Only these public files are ever compressed, never an answer that holds
 * something secret, whose size could then give it away.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { FastifyReply, FastifyRequest } from "fastify";

const TYPES: Record<string, string> = { js: "text/javascript", css: "text/css", woff2: "font/woff2", svg: "image/svg+xml", png: "image/png" };
/** Flat, built file names only: no folders, no hidden files. */
const NAME = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.(js|css|woff2|svg|png)$/;
const WORDS = new Set(["js", "css", "svg"]);

type Kept = { plain: Buffer; br?: Buffer; gzip?: Buffer };
const kept = new Map<string, Promise<Kept | null>>();

async function load(path: string, ext: string): Promise<Kept | null> {
  const plain = await readFile(path).catch(() => null);
  if (!plain || !WORDS.has(ext)) return plain && { plain };
  const [br, gz] = await Promise.all([promisify(brotliCompress)(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: plain.length } }), promisify(gzip)(plain, { level: 9 })]);
  return { plain, br, gzip: gz };
}

export async function sendBuilt(req: FastifyRequest, reply: FastifyReply, dist: string, cache: string): Promise<FastifyReply> {
  const { file } = req.params as { file: string };
  const missing = () => reply.code(404).send({ error: { code: "NOT_FOUND", message: "not found" } });
  if (!NAME.test(file)) return missing();
  const ext = file.split(".").pop() as string;
  const path = join(dist, "assets", file);
  const found = kept.get(path) ?? load(path, ext);
  kept.set(path, found);
  const f = await found;
  if (!f) {
    // Not remembered: junk names would pile up, and a build may still be landing.
    kept.delete(path);
    return missing();
  }
  const takes = String(req.headers["accept-encoding"] ?? "");
  const way = f.br && /\bbr\b/.test(takes) ? "br" : f.gzip && /\bgzip\b/.test(takes) ? "gzip" : null;
  reply.header("cache-control", cache).type(TYPES[ext] as string);
  if (f.br) reply.header("vary", "accept-encoding");
  if (way) reply.header("content-encoding", way);
  return reply.send(way ? f[way] : f.plain);
}

/**
 * Turns public/_headers into an nginx server block, so the site sends the same security headers on a host
 * that ignores _headers files (deploy/site.Dockerfile). public/_headers stays the one place they are written.
 *
 *   tsx deploy/nginx-conf.ts dist/_headers > default.conf.template
 *
 * Rules use the _headers format: a path line (/* or /prefix/*), then indented "Name: value" lines.
 * Like _headers, a request gets the headers of every rule that matches it.
 */
import { readFileSync } from "node:fs";

type Rule = { path: string; headers: [string, string][] };

export function parseHeaders(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      if (!/^\/[A-Za-z0-9/_.-]*\*?$/.test(line)) throw new Error(`unsupported path rule: ${line}`);
      rules.push({ path: line, headers: [] });
      continue;
    }
    const rule = rules.at(-1);
    const m = /^\s+([A-Za-z0-9-]+):\s*(.+)$/.exec(line);
    if (!rule || !m) throw new Error(`bad header line: ${line}`);
    if (/["\\$]/.test(m[2] as string)) throw new Error(`header value can't be written safely into nginx: ${m[1]}`);
    rule.headers.push([m[1] as string, (m[2] as string).trim()]);
  }
  return rules;
}

const prefix = (path: string) => path.replace(/\*$/, "");
const addHeaders = (hs: [string, string][], indent: string) => hs.map(([k, v]) => `${indent}add_header ${k} "${v}" always;`).join("\n");

/** User agents that collect pages for training or resale; the same list robots.txt names. */
export const SCRAPERS = ["GPTBot", "CCBot", "Google-Extended", "Applebot-Extended", "anthropic-ai", "ClaudeBot", "Bytespider", "meta-externalagent", "Amazonbot", "Diffbot", "omgili", "ImagesiftBot", "PetalBot"];

/** An nginx server block (an envsubst template: ${PORT} is filled in when the container starts). */
export function nginxConf(text: string): string {
  const rules = parseHeaders(text);
  const all = rules.find((r) => r.path === "/*")?.headers ?? [];
  const others = rules.filter((r) => r.path !== "/*");
  // nginx drops a server's add_header lines inside any location that has its own, so each location repeats them.
  const locations = others.map((r) => `  location ^~ ${prefix(r.path)} {\n${addHeaders([...all, ...r.headers], "    ")}\n    try_files $uri =404;\n  }`);
  return [
    "# Generated from public/_headers by deploy/nginx-conf.ts. Edit _headers, not this.",
    // Scrapers: crawlers that only collect pages for training or resale are turned away (robots.txt asks them
    // first), and every address is held to a pace no person reading the site comes near.
    "map $http_user_agent $recievr_scraper {",
    "  default 0;",
    `  "~*(${SCRAPERS.join("|")})" 1;`,
    "}",
    "limit_req_zone $binary_remote_addr zone=recievr_site:10m rate=20r/s;",
    "server {",
    "  listen ${PORT};",
    "  limit_req zone=recievr_site burst=100 nodelay;",
    "  limit_req_status 429;",
    "  if ($recievr_scraper) { return 403; }",
    "  root /usr/share/nginx/html;",
    "  server_tokens off;",
    "  absolute_redirect off;",
    "  charset utf-8;",
    addHeaders(all, "  "),
    ...locations,
    "  location = /_headers { return 404; }",
    "  location / {",
    addHeaders(all, "    "),
    "    try_files $uri $uri/index.html /index.html;",
    "  }",
    "}",
    "",
  ].join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2];
  if (!file) throw new Error("usage: tsx deploy/nginx-conf.ts <path to _headers>");
  process.stdout.write(nginxConf(readFileSync(file, "utf8")));
}

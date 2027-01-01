/**
 * What the request log may say about an address. Refund, proof, income and invitation links carry their secret in the
 * address itself, so whoever reads the log could use them: redirect a refund, say. Only the kind of page is kept.
 */
export function safeUrl(url: string): string {
  const path = url.split(/[?#]/)[0] ?? "";
  const secret = /^(\/(?:p|r|i)\/)./.exec(path);
  return secret ? `${secret[1]}[hidden]` : path;
}
export const safeRequestLog = {
  serializers: {
    req: (r: { method: string; url: string; ip: string }) => ({ method: r.method, url: safeUrl(r.url), ip: r.ip }),
  },
};

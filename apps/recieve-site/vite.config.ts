import { defineConfig } from "vite";

/**
 * Public addresses the page links to. Override any of them in the build's
 * environment; these are the production values. If you change an origin,
 * change public/_headers to match (its policy names the same two).
 */
const DEFAULTS: Record<string, string> = {
  VITE_SIGNUP_URL: "https://app.recieve.to/signup",
  VITE_SIGNIN_URL: "https://app.recieve.to/signin",
  VITE_SIGNUP_ORIGIN: "https://app.recieve.to",
  VITE_CHECKOUT_ORIGIN: "https://pay.recieve.to",
};
for (const [k, v] of Object.entries(DEFAULTS)) process.env[k] ??= v;
for (const k of ["VITE_SIGNUP_ORIGIN", "VITE_CHECKOUT_ORIGIN"]) {
  const u = new URL(process.env[k] as string);
  if (u.protocol !== "https:" || u.origin !== process.env[k]) throw new Error(`${k} must be a bare https origin`);
}

export default defineConfig({
  build: {
    sourcemap: false,
    // No data: URIs: the page's CSP allows files from its own origin only.
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    target: "es2022",
  },
});

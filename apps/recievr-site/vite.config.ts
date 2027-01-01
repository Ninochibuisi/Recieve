import { firstFont } from "../../brand/first-font.mjs";
import { defineConfig } from "vite";

/**
 * Public addresses the page links to. Override any of them in the build's
 * environment; these are the production values. If you change an origin,
 * change public/_headers to match (its policy names the same two).
 */
const DEFAULTS: Record<string, string> = {
  // New businesses land on the live dashboard; test mode is the developer tool one switch away.
  VITE_SIGNUP_URL: "https://app.recievr.com/signup",
  VITE_SIGNIN_URL: "https://app.recievr.com/signin",
  VITE_SIGNUP_ORIGIN: "https://app.recievr.com",
  VITE_CHECKOUT_ORIGIN: "https://pay.recievr.com",
};
for (const [k, v] of Object.entries(DEFAULTS)) process.env[k] ??= v;
for (const k of ["VITE_SIGNUP_ORIGIN", "VITE_CHECKOUT_ORIGIN"]) {
  const u = new URL(process.env[k] as string);
  if (u.protocol !== "https:" || u.origin !== process.env[k]) throw new Error(`${k} must be a bare https origin`);
}

export default defineConfig({
  plugins: [firstFont()],
  build: {
    sourcemap: false,
    rollupOptions: {
      // The home page and the text pages, each served at its own folder (/terms/, /docs/ ...).
      input: Object.fromEntries(["index", "terms/index", "privacy/index", "acceptable-use/index", "payer-terms/index", "docs/index"].map((n) => [n.replace("/index", ""), new URL(`${n}.html`, import.meta.url).pathname])),
    },
    // No data: URIs: the page's CSP allows files from its own origin only.
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    target: "es2022",
  },
});

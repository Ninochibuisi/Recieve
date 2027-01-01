import { firstFont } from "../../brand/first-font.mjs";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), firstFont()],
  // In development the checkout talks to a local Recievr API.
  server: { proxy: { "/v1": "http://127.0.0.1:8787" } },
  build: {
    sourcemap: false,
    // Never inline assets as data: URIs; the page's CSP only allows files from its own origin.
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        checkout: resolve(import.meta.dirname, "index.html"),
        demoStore: resolve(import.meta.dirname, "demo-store.html"),
      },
    },
  },
});

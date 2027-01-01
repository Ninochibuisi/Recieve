import { firstFont } from "../../brand/first-font.mjs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/admin/",
  plugins: [react(), firstFont()],
  // In development the dashboard talks to the local admin server.
  server: { port: 5180, proxy: { "/admin/api": "http://127.0.0.1:8788" } },
  build: { sourcemap: false, assetsInlineLimit: 0 },
});

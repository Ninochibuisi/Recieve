import { firstFont } from "../../brand/first-font.mjs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/",
  plugins: [react(), firstFont()],
  // In development the dashboard talks to the local merchant server.
  server: { port: 5181, proxy: { "/app/api": "http://127.0.0.1:8789" } },
  build: { sourcemap: false, assetsInlineLimit: 0 },
});

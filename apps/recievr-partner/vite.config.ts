import { firstFont } from "../../brand/first-font.mjs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [react(), firstFont()], server: { port: 5190 }, build: { sourcemap: false, assetsInlineLimit: 0 } });

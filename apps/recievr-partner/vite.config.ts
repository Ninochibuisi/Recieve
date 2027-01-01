import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [react()], server: { port: 5190 }, build: { sourcemap: false, assetsInlineLimit: 0 } });

#!/usr/bin/env -S npx tsx
/**
 * Runs the Recievr MCP server over stdio. Configure it in an assistant with:
 *   command: npx tsx /path/to/recievr/packages/recievr-mcp/src/main.ts
 *   env: RECIEVR_URL, RECIEVR_API_KEY (test key), RECIEVR_WEBHOOK_SECRET
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

await createServer().connect(new StdioServerTransport());

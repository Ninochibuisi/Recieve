#!/usr/bin/env -S npx tsx
/**
 * Runs the Recieve MCP server over stdio. Configure it in an assistant with:
 *   command: npx tsx /path/to/recieve/packages/recieve-mcp/src/main.ts
 *   env: RECIEVE_URL, RECIEVE_API_KEY (test key), RECIEVE_WEBHOOK_SECRET
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

await createServer().connect(new StdioServerTransport());

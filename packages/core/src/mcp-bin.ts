#!/usr/bin/env node
import { runStdioMcp } from './mcp.js';
try {
  await runStdioMcp({ sessionId: process.env.NIA_BRIDGE_SESSION_ID ?? '', baseUrl: process.env.NIA_BRIDGE_SERVER_URL ?? '',
    tokenFile: process.env.NIA_BRIDGE_TOKEN_FILE ?? '', socketPath: process.env.NIA_BRIDGE_MCP_SOCKET ?? '' });
} catch { console.error('Nia Bridge MCP startup failed'); process.exitCode = 1; }

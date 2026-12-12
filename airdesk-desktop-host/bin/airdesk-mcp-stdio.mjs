#!/usr/bin/env node
/**
 * AirDesk Thin MCP stdio-to-Streamable-HTTP Bridge (zero external dependencies).
 *
 * Designed to be unpacked via electron-builder `asarUnpack` so external MCP clients
 * (Cursor, Claude Desktop, Codex, DSH) can spawn it directly with system `node`.
 *
 * Env:
 *   AIRDESK_MCP_URL   - e.g. http://127.0.0.1:47830/mcp
 *   AIRDESK_MCP_TOKEN - Bearer token from AirDesk Viewer
 */

import readline from 'readline';

const endpointUrl = String(process.env.AIRDESK_MCP_URL || '').trim();
const bearerToken = String(process.env.AIRDESK_MCP_TOKEN || '').trim();

if (!endpointUrl || !bearerToken) {
  process.stderr.write('[airdesk-mcp-stdio] Missing AIRDESK_MCP_URL or AIRDESK_MCP_TOKEN\n');
  process.exit(1);
}

let sessionId = '';

async function forwardLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${bearerToken}`,
  };
  if (sessionId) {
    headers['Mcp-Session-Id'] = sessionId;
  }

  try {
    const res = await fetch(endpointUrl, {
      method: 'POST',
      headers,
      body: trimmed,
    });
    const nextSid = res.headers.get('mcp-session-id');
    if (nextSid) sessionId = nextSid;

    // 202 Accepted = notification acknowledged with empty body
    if (res.status === 202 || res.status === 204) return;

    const text = await res.text();
    if (text && text.trim()) {
      process.stdout.write(text.trim() + '\n');
    }
  } catch (err) {
    if (parsed && parsed.id !== undefined && parsed.id !== null) {
      const errResp = {
        jsonrpc: '2.0',
        id: parsed.id,
        error: {
          code: -32000,
          message: `AirDesk local MCP bridge unreachable: ${err && err.message ? err.message : err}`,
        },
      };
      process.stdout.write(JSON.stringify(errResp) + '\n');
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  chain = chain.then(() => forwardLine(line));
});
rl.on('close', () => {
  chain.finally(() => process.exit(0));
});

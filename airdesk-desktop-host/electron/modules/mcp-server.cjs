/**
 * AirDesk v0.13 Viewer-side Local MCP Server (Streamable HTTP, zero external dependencies).
 *
 * Security & Interop guarantees:
 * - Strictly binds to 127.0.0.1 (never 0.0.0.0)
 * - Random 256-bit Bearer Token checked with crypto.timingSafeEqual
 * - DNS Rebinding defense: Host header must match 127.0.0.1:<port> or localhost:<port>,
 *   and any request carrying an Origin header is rejected with 403 Forbidden
 * - MCP Streamable HTTP: notifications (no JSON-RPC id) return 202 Accepted with empty body;
 *   supports multiple concurrent Mcp-Session-Id clients (e.g. Cursor + Claude simultaneously)
 * - Multi-window Viewer routing: tracks active bridge by ownerId and cleans up on unregister/destroy
 */

const http = require('http');
const crypto = require('crypto');

const MCP_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_MCP_PORT = 47830;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 32;

const MCP_TOOLS = Object.freeze([
  {
    name: 'sys_info',
    description: 'Get remote desktop OS, CPU/RAM, hostname, home directory, allowed roots, and active AI bridge status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_dir',
    description: 'List files and directories on the remote desktop within allowed roots.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (defaults to remote home directory)' },
        depth: { type: 'integer', minimum: 1, maximum: 3, description: 'Traversal depth (default 1)' },
        maxEntries: { type: 'integer', minimum: 1, maximum: 1000, description: 'Max entries (default 200)' },
      },
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file on the remote desktop with line-range pagination and byte cap.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'File path on remote desktop' },
        startLine: { type: 'integer', minimum: 1, description: '1-indexed start line' },
        endLine: { type: 'integer', minimum: 1, description: '1-indexed end line (inclusive)' },
        maxBytes: { type: 'integer', minimum: 1024, maximum: 65536, description: 'Max bytes to return (default 32768)' },
      },
    },
  },
  {
    name: 'remote_screenshot',
    description: 'Capture a single on-demand JPEG screenshot (full or cropped region) of the remote desktop without starting a video stream.',
    inputSchema: {
      type: 'object',
      properties: {
        displayId: { type: 'string', description: 'Optional display ID' },
        maxWidth: { type: 'integer', minimum: 320, maximum: 1920, description: 'Max width in pixels (default 1280)' },
        quality: { type: 'integer', minimum: 30, maximum: 95, description: 'JPEG quality (default 75)' },
        crop: {
          type: 'object',
          description: 'Optional crop region (normalized 0..1 ratios by default, or pixel coordinates when normalized=false)',
          properties: {
            x: { type: 'number', minimum: 0 },
            y: { type: 'number', minimum: 0 },
            width: { type: 'number', exclusiveMinimum: 0 },
            height: { type: 'number', exclusiveMinimum: 0 },
            normalized: { type: 'boolean' },
          },
          required: ['x', 'y', 'width', 'height'],
        },
      },
    },
  },
  {
    name: 'edit_file',
    description: 'Replace an exact text block in a remote file (full mode only). Fails if match count mismatches.',
    inputSchema: {
      type: 'object',
      required: ['path', 'oldText', 'newText'],
      properties: {
        path: { type: 'string' },
        oldText: { type: 'string' },
        newText: { type: 'string' },
        expectedMatches: { type: 'integer', minimum: 1, description: 'Expected exact occurrences (default 1)' },
      },
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file on the remote desktop (full mode only).',
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        createDirs: { type: 'boolean' },
        mode: { type: 'string', enum: ['overwrite', 'create_only'] },
      },
    },
  },
  {
    name: 'exec',
    description: 'Run a synchronous shell command on the remote desktop with timeout and output cap (full mode only).',
    inputSchema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
        maxOutputBytes: { type: 'integer', minimum: 1024, maximum: 65536 },
      },
    },
  },
  {
    name: 'start_job',
    description: 'Start a long-running background shell command on the remote desktop (full mode only).',
    inputSchema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 3600000 },
      },
    },
  },
  {
    name: 'get_job_output',
    description: 'Poll incremental output and status of a background job started with start_job (full mode only).',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        maxBytes: { type: 'integer', minimum: 1024, maximum: 65536 },
      },
    },
  },
  {
    name: 'stop_job',
    description: 'Terminate a running background job process tree immediately (full mode only).',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string' },
      },
    },
  },
]);

function generateBearerToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAllowedLoopbackHost(hostHeader, port) {
  if (typeof hostHeader !== 'string' || !hostHeader || !Number.isInteger(Number(port))) return false;
  const p = Number(port);
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${p}` ||
    normalized === `localhost:${p}` ||
    normalized === `[::1]:${p}`
  );
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function createMcpServer({
  version = '0.13.0',
  preferredPort = DEFAULT_MCP_PORT,
  stdioScriptPath = '',
  onStateChanged = null,
} = {}) {
  let server = null;
  let actualPort = 0;
  let token = generateBearerToken();
  const sessions = new Map(); // sessionId -> { createdAt, lastSeenAt }
  const bridges = new Map(); // ownerId -> { ownerId, hostLabel, mode, mediaMode, invoke, updatedAt }
  let activeOwnerId = null;

  function emitState() {
    if (typeof onStateChanged === 'function') {
      try {
        onStateChanged(getInfo());
      } catch {}
    }
  }

  function getActiveBridge() {
    if (activeOwnerId && bridges.has(activeOwnerId)) {
      return bridges.get(activeOwnerId);
    }
    let latest = null;
    for (const b of bridges.values()) {
      if (!latest || b.updatedAt > latest.updatedAt) latest = b;
    }
    activeOwnerId = latest ? latest.ownerId : null;
    return latest;
  }

  function registerViewerBridge({ ownerId, hostLabel = '', mode = 'off', mediaMode = 'av', invoke }) {
    const id = String(ownerId || '');
    if (!id || typeof invoke !== 'function') return;
    bridges.set(id, {
      ownerId: id,
      hostLabel: String(hostLabel || '').slice(0, 64),
      mode: mode === 'full' || mode === 'confirm' || mode === 'readonly' ? mode : 'off',
      mediaMode: mediaMode === 'data_only' ? 'data_only' : 'av',
      invoke,
      updatedAt: Date.now(),
    });
    activeOwnerId = id;
    emitState();
  }

  function unregisterViewerBridge(ownerId) {
    const id = String(ownerId || '');
    if (!id) return;
    bridges.delete(id);
    if (activeOwnerId === id) {
      activeOwnerId = null;
      getActiveBridge();
    }
    emitState();
  }

  function touchOrCreateSession(incomingId, allowCreate = false) {
    if (incomingId && sessions.has(incomingId)) {
      const rec = sessions.get(incomingId);
      rec.lastSeenAt = Date.now();
      return incomingId;
    }
    if (!allowCreate) return null;
    if (sessions.size >= MAX_SESSIONS) {
      let oldestId = null;
      let oldestTs = Infinity;
      for (const [sid, rec] of sessions.entries()) {
        if (rec.lastSeenAt < oldestTs) {
          oldestTs = rec.lastSeenAt;
          oldestId = sid;
        }
      }
      if (oldestId) sessions.delete(oldestId);
    }
    const newId = crypto.randomUUID();
    const now = Date.now();
    sessions.set(newId, { createdAt: now, lastSeenAt: now });
    return newId;
  }

  function sendJson(res, statusCode, bodyObj, extraHeaders = {}) {
    const payload = JSON.stringify(bodyObj);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(payload);
  }

  async function handleJsonRpcMessage(msg, reqSessionId) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        statusCode: 400,
        body: {
          jsonrpc: '2.0',
          id: msg && msg.id !== undefined ? msg.id : null,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        },
      };
    }

    const isNotification = msg.id === undefined || msg.id === null;
    const method = msg.method;

    // Notifications (such as notifications/initialized) MUST return 202 Accepted with empty body
    if (isNotification) {
      if (reqSessionId && sessions.has(reqSessionId)) {
        sessions.get(reqSessionId).lastSeenAt = Date.now();
      }
      return { statusCode: 202, body: null };
    }

    if (method === 'initialize') {
      const sid = touchOrCreateSession(reqSessionId, true);
      return {
        statusCode: 200,
        headers: { 'Mcp-Session-Id': sid },
        body: {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'airdesk-remote', version },
          },
        },
      };
    }

    // Track/validate session if client passed one; also allow stateless calls when header omitted
    let sid = null;
    if (reqSessionId) {
      sid = touchOrCreateSession(reqSessionId, false);
      if (!sid) {
        return {
          statusCode: 404,
          body: {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32001, message: 'Unknown or expired Mcp-Session-Id' },
          },
        };
      }
    }

    if (method === 'ping') {
      return {
        statusCode: 200,
        headers: sid ? { 'Mcp-Session-Id': sid } : {},
        body: { jsonrpc: '2.0', id: msg.id, result: {} },
      };
    }

    if (method === 'tools/list') {
      return {
        statusCode: 200,
        headers: sid ? { 'Mcp-Session-Id': sid } : {},
        body: { jsonrpc: '2.0', id: msg.id, result: { tools: MCP_TOOLS } },
      };
    }

    if (method === 'tools/call') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const bridge = getActiveBridge();
      if (!bridge) {
        return {
          statusCode: 200,
          headers: sid ? { 'Mcp-Session-Id': sid } : {},
          body: {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'No active AirDesk remote session connected. Connect to a desktop Host first.',
                },
              ],
            },
          },
        };
      }

      try {
        const result = await bridge.invoke({ tool: toolName, args: toolArgs, sessionId: sid || '' });
        if (toolName === 'remote_screenshot' && result && typeof result.dataBase64 === 'string') {
          return {
            statusCode: 200,
            headers: sid ? { 'Mcp-Session-Id': sid } : {},
            body: {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [
                  {
                    type: 'image',
                    data: result.dataBase64,
                    mimeType: result.mimeType || 'image/jpeg',
                  },
                ],
              },
            },
          };
        }
        return {
          statusCode: 200,
          headers: sid ? { 'Mcp-Session-Id': sid } : {},
          body: {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            },
          },
        };
      } catch (err) {
        return {
          statusCode: 200,
          headers: sid ? { 'Mcp-Session-Id': sid } : {},
          body: {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `[${(err && err.code) || 'ERROR'}] ${(err && err.message) || String(err)}`,
                },
              ],
            },
          },
        };
      }
    }

    return {
      statusCode: 200,
      headers: sid ? { 'Mcp-Session-Id': sid } : {},
      body: {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    };
  }

  async function handleHttpRequest(req, res) {
    // 1. DNS Rebinding defense: reject any Origin header and non-loopback Host header
    if (req.headers.origin !== undefined) {
      return sendJson(res, 403, { error: 'Forbidden: Origin header not allowed' });
    }
    if (!isAllowedLoopbackHost(req.headers.host, actualPort)) {
      return sendJson(res, 403, { error: 'Forbidden: invalid Host header' });
    }

    // 2. Bearer Token authentication
    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !timingSafeTokenEqual(match[1].trim(), token)) {
      return sendJson(res, 401, { error: 'Unauthorized: invalid or missing Bearer token' });
    }

    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath !== '/mcp') {
      return sendJson(res, 404, { error: 'Not found' });
    }

    const reqSessionId =
      typeof req.headers['mcp-session-id'] === 'string'
        ? req.headers['mcp-session-id'].trim()
        : '';

    if (req.method === 'DELETE') {
      if (reqSessionId) sessions.delete(reqSessionId);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }

    let rawBody = '';
    try {
      rawBody = await readRequestBody(req, MAX_BODY_BYTES);
    } catch (err) {
      return sendJson(res, (err && err.statusCode) || 400, {
        error: (err && err.message) || 'Failed to read body',
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
    }

    const outcome = await handleJsonRpcMessage(parsed, reqSessionId);
    if (outcome.statusCode === 202 || outcome.body === null) {
      res.writeHead(202, outcome.headers || {});
      res.end();
      return;
    }
    sendJson(res, outcome.statusCode, outcome.body, outcome.headers || {});
  }

  function tryListen(port) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handleHttpRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: (err && err.message) || 'Internal server error' });
          }
        });
      });
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        resolve(srv);
      });
    });
  }

  async function start() {
    if (server) return getInfo();
    const candidates = preferredPort > 0 ? [preferredPort, preferredPort + 1, preferredPort + 2, 0] : [0];
    let lastErr = null;
    for (const p of candidates) {
      try {
        server = await tryListen(p);
        actualPort = server.address().port;
        emitState();
        return getInfo();
      } catch (err) {
        lastErr = err;
        if (!err || err.code !== 'EADDRINUSE') break;
      }
    }
    throw lastErr || new Error('Failed to start local MCP server');
  }

  async function stop() {
    sessions.clear();
    if (!server) {
      actualPort = 0;
      emitState();
      return getInfo();
    }
    const closing = server;
    server = null;
    actualPort = 0;
    await new Promise((resolve) => {
      try {
        closing.close(() => resolve());
        if (typeof closing.closeAllConnections === 'function') {
          closing.closeAllConnections();
        }
      } catch {
        resolve();
      }
    });
    emitState();
    return getInfo();
  }

  function rotateToken() {
    token = generateBearerToken();
    sessions.clear();
    emitState();
    return getInfo();
  }

  function getInfo() {
    const running = Boolean(server && actualPort > 0);
    const url = running ? `http://127.0.0.1:${actualPort}/mcp` : '';
    const bridge = getActiveBridge();
    const httpConfig = running
      ? {
          mcpServers: {
            'airdesk-remote': {
              url,
              headers: {
                Authorization: `Bearer ${token}`,
              },
            },
          },
        }
      : null;
    const stdioConfig =
      running && stdioScriptPath
        ? {
            mcpServers: {
              'airdesk-remote': {
                command: 'node',
                args: [stdioScriptPath],
                env: {
                  AIRDESK_MCP_URL: url,
                  AIRDESK_MCP_TOKEN: token,
                },
              },
            },
          }
        : null;

    return {
      running,
      port: actualPort,
      url,
      token,
      activeSessions: sessions.size,
      activeBridge: bridge
        ? {
            ownerId: bridge.ownerId,
            hostLabel: bridge.hostLabel,
            mode: bridge.mode,
            mediaMode: bridge.mediaMode,
          }
        : null,
      httpConfigJson: httpConfig ? JSON.stringify(httpConfig, null, 2) : '',
      stdioConfigJson: stdioConfig ? JSON.stringify(stdioConfig, null, 2) : '',
    };
  }

  return {
    start,
    stop,
    rotateToken,
    getInfo,
    registerViewerBridge,
    unregisterViewerBridge,
    getActiveBridge,
  };
}

module.exports = {
  MCP_PROTOCOL_VERSION,
  DEFAULT_MCP_PORT,
  MCP_TOOLS,
  isAllowedLoopbackHost,
  createMcpServer,
};

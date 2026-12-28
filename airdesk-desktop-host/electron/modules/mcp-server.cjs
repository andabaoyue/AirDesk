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
const DEFAULT_MOBILE_MCP_PORT = 47831;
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

const MOBILE_MCP_TOOLS = Object.freeze([
  {
    name: 'mobile_info',
    description:
      'Get connected Android device model, OS version, screen size/DPI, battery, network type, active Mobile MCP permission mode, paused state, and enabled capability tiers.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mobile_list_dir',
    description:
      'List files and directories inside the Android AirDesk sandbox directory (Download/AirDesk or app-scoped AirDesk folder). Path traversal and escaping symlinks are blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside Download/AirDesk (defaults to root)' },
        maxEntries: { type: 'integer', minimum: 1, maximum: 500, description: 'Max entries to return (default 200)' },
      },
    },
  },
  {
    name: 'mobile_read_file',
    description:
      'Read a UTF-8 text file inside the Android AirDesk sandbox directory with line pagination and byte cap (max 64KB).',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Relative path inside Download/AirDesk' },
        startLine: { type: 'integer', minimum: 1, description: '1-indexed start line' },
        endLine: { type: 'integer', minimum: 1, description: '1-indexed end line (inclusive)' },
        maxBytes: { type: 'integer', minimum: 1024, maximum: 65536, description: 'Max bytes to return (default 32768)' },
      },
    },
  },
  {
    name: 'mobile_write_file',
    description:
      'Create or overwrite a UTF-8 text file inside the Android AirDesk sandbox directory (requires confirm or full mode).',
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string', minLength: 1, description: 'Relative path inside Download/AirDesk' },
        content: { type: 'string', maxLength: 524288, maxBytes: 524288, description: 'UTF-8 text content to write (max 512KB)' },
        createDirs: { type: 'boolean', description: 'Create missing parent directories (default true)' },
        mode: { type: 'string', enum: ['overwrite', 'create_only'], description: 'Write mode (default overwrite)' },
      },
    },
  },
  {
    name: 'mobile_clipboard_get',
    description: 'Read current text from the Android device clipboard (subject to Android 10+ foreground clipboard policy).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'mobile_clipboard_set',
    description: 'Write text into the Android device clipboard (requires confirm or full mode).',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', maxLength: 100000, description: 'Text to place on the Android clipboard' },
      },
    },
  },
  {
    name: 'mobile_open_url',
    description: 'Open an https:// or http:// URL on the Android device (requires confirm or full mode; blocks file:// and non-http(s) schemes).',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'https:// or http:// URL to open on Android' },
      },
    },
  },
  {
    name: 'mobile_notify',
    description: 'Post a local AirDesk notification on the Android device (requires confirm or full mode).',
    inputSchema: {
      type: 'object',
      required: ['title', 'body'],
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120, description: 'Notification title' },
        body: { type: 'string', minLength: 1, maxLength: 1000, description: 'Notification message body' },
      },
    },
  },
  {
    name: 'mobile_screenshot',
    description:
      'Capture a single on-demand JPEG screenshot of the Android screen (uses AccessibilityService.takeScreenshot on Android 11+ or MediaProjection fallback). Returns ERR_SECURE_SURFACE on FLAG_SECURE screens.',
    inputSchema: {
      type: 'object',
      properties: {
        maxWidth: { type: 'integer', minimum: 240, maximum: 1080, description: 'Max image width in pixels (default 720, cap 1080)' },
        quality: { type: 'integer', minimum: 30, maximum: 85, description: 'JPEG quality (default 70, cap 85)' },
        crop: {
          type: 'object',
          description: 'Optional normalized (0..1) crop rectangle',
          properties: {
            x: { type: 'number', minimum: 0, maximum: 1 },
            y: { type: 'number', minimum: 0, maximum: 1 },
            width: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
            height: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
        },
      },
    },
  },
  {
    name: 'mobile_ui_tree',
    description:
      'Extract a compact semantic Accessibility UI tree of the current foreground Android window (<64KB, password fields strictly redacted). Requires Tier 2 Accessibility permission.',
    inputSchema: {
      type: 'object',
      properties: {
        maxNodes: { type: 'integer', minimum: 10, maximum: 300, description: 'Max UI nodes to return (default 120)' },
        includeNonInteractive: { type: 'boolean', description: 'Include non-interactive text/container nodes (default true)' },
      },
    },
  },
  {
    name: 'mobile_tap',
    description:
      'Tap or long-press on the Android screen by normalized coordinates (0..1, 0..1) or nodeId from mobile_ui_tree (requires Tier 2 Accessibility and confirm/full mode; blocked on system permission/payment dialogs).',
    inputSchema: {
      type: 'object',
      anyOf: [{ required: ['nodeId'] }, { required: ['x', 'y'] }],
      properties: {
        x: { type: 'number', minimum: 0, maximum: 1, description: 'Normalized horizontal coordinate (0..1)' },
        y: { type: 'number', minimum: 0, maximum: 1, description: 'Normalized vertical coordinate (0..1)' },
        nodeId: { type: 'string', description: 'Optional nodeId returned by mobile_ui_tree' },
        longPress: { type: 'boolean', description: 'Perform a long press instead of a short tap (default false)' },
        durationMs: { type: 'integer', minimum: 40, maximum: 2000, description: 'Gesture press duration in ms' },
      },
    },
  },
  {
    name: 'mobile_swipe',
    description:
      'Swipe or scroll on the Android screen using normalized coordinates (0..1) (requires Tier 2 Accessibility and confirm/full mode). Tip: when a soft keyboard is open, swipe within y < 0.55 or send mobile_key BACK first.',
    inputSchema: {
      type: 'object',
      required: ['startX', 'startY', 'endX', 'endY'],
      properties: {
        startX: { type: 'number', minimum: 0, maximum: 1 },
        startY: { type: 'number', minimum: 0, maximum: 1 },
        endX: { type: 'number', minimum: 0, maximum: 1 },
        endY: { type: 'number', minimum: 0, maximum: 1 },
        durationMs: { type: 'integer', minimum: 80, maximum: 2000, description: 'Swipe duration in ms (default 300)' },
      },
    },
  },
  {
    name: 'mobile_input_text',
    description:
      'Set text into the currently focused Android editable field or a specific nodeId via Accessibility ACTION_SET_TEXT (supports Chinese/Unicode, requires confirm/full mode).',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', maxLength: 16384, description: 'Text to input (max 16384 chars)' },
        nodeId: { type: 'string', description: 'Optional nodeId from mobile_ui_tree' },
        clearFirst: { type: 'boolean', description: 'Replace existing text instead of appending (default true)' },
      },
    },
  },
  {
    name: 'mobile_key',
    description:
      'Trigger a global Android navigation action: BACK, HOME, RECENTS, or NOTIFICATIONS (requires Tier 2 Accessibility and confirm/full mode).',
    inputSchema: {
      type: 'object',
      required: ['key'],
      properties: {
        key: { type: 'string', enum: ['BACK', 'HOME', 'RECENTS', 'NOTIFICATIONS'] },
      },
    },
  },
  {
    name: 'mobile_launch_app',
    description: 'Launch an installed Android application by packageName (requires confirm or full mode).',
    inputSchema: {
      type: 'object',
      required: ['packageName'],
      properties: {
        packageName: {
          type: 'string',
          pattern: '^[a-zA-Z0-9._]+$',
          description: 'Android package name (e.g. com.android.settings)',
        },
      },
    },
  },
  {
    name: 'mobile_list_apps',
    description: 'List launchable Android applications installed on the device (readonly).',
    inputSchema: {
      type: 'object',
      properties: {
        includeSystem: { type: 'boolean', description: 'Include system launchable apps (default false)' },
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
    req.on('aborted', () => {
      if (done) return;
      done = true;
      const err = new Error('Request aborted by client');
      err.statusCode = 400;
      reject(err);
    });
    req.on('close', () => {
      if (done) return;
      done = true;
      const err = new Error('Request closed prematurely');
      err.statusCode = 400;
      reject(err);
    });
  });
}

function validateSchemaValue(schema, value, fieldPath) {
  if (!schema || typeof schema !== 'object') return null;
  const label = fieldPath || 'arguments';
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return `${label} must be an object`;
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (value[reqKey] === undefined || value[reqKey] === null) {
          return `Missing required argument: ${fieldPath ? `${fieldPath}.${reqKey}` : reqKey}`;
        }
      }
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      const matched = schema.anyOf.some((branch) => {
        if (Array.isArray(branch.required)) {
          return branch.required.every((k) => value[k] !== undefined && value[k] !== null && value[k] !== '');
        }
        return validateSchemaValue(branch, value, fieldPath) === null;
      });
      if (!matched) {
        return `${label} does not satisfy anyOf requirement`;
      }
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const [k, propSchema] of Object.entries(props)) {
      if (value[k] === undefined) continue;
      const childPath = fieldPath ? `${fieldPath}.${k}` : k;
      const err = validateSchemaValue(propSchema, value[k], childPath);
      if (err) return err;
    }
    return null;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return `${label} must be a string`;
    if (typeof schema.minLength === 'number' && value.trim().length < schema.minLength) {
      return `${label} must have length >= ${schema.minLength}`;
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return `${label} must be one of: ${schema.enum.join(', ')}`;
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return `${label} exceeds maxLength ${schema.maxLength}`;
    }
    if (typeof schema.maxBytes === 'number' && Buffer.byteLength(value, 'utf8') > schema.maxBytes) {
      return `${label} exceeds maxBytes ${schema.maxBytes}`;
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) return `${label} does not match required pattern`;
    }
    return null;
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') return `${label} must be a boolean`;
    return null;
  }
  if (schema.type === 'integer' || schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `${label} must be a finite ${schema.type}`;
    }
    if (schema.type === 'integer' && !Number.isInteger(value)) {
      return `${label} must be an integer`;
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return `${label} must be >= ${schema.minimum}`;
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      return `${label} must be > ${schema.exclusiveMinimum}`;
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return `${label} must be <= ${schema.maximum}`;
    }
    return null;
  }
  return null;
}

function createMcpServer({
  version = '0.33.0',
  preferredPort = DEFAULT_MCP_PORT,
  portStep = 2,
  serverName = 'airdesk-remote',
  tools = MCP_TOOLS,
  imageTools = ['remote_screenshot'],
  disconnectedCode = 'BRIDGE_DISCONNECTED',
  disconnectedMessage = 'No active AirDesk remote session connected. Connect to a desktop Host first.',
  stdioScriptPath = '',
  onStateChanged = null,
} = {}) {
  const activeTools = Array.isArray(tools) ? tools : MCP_TOOLS;
  const toolByName = new Map(activeTools.map((t) => [t.name, t]));
  const imageToolSet = new Set(Array.isArray(imageTools) ? imageTools : ['remote_screenshot']);
  const normalizedServerName = typeof serverName === 'string' && serverName.trim() ? serverName.trim() : 'airdesk-remote';
  const normalizedPortStep = Math.max(1, Number(portStep) || 1);
  let server = null;
  let startingPromise = null;
  let actualPort = 0;
  let token = generateBearerToken();
  const sessions = new Map(); // sessionId -> { createdAt, lastSeenAt }
  const bridges = new Map(); // ownerId -> { ownerId, hostLabel, mode, mediaMode, platform, tiers, paused, invoke, updatedAt }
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
      const cur = bridges.get(activeOwnerId);
      if (cur.mode !== 'off') return cur;
    }
    let latestActive = null;
    let latestAny = null;
    for (const b of bridges.values()) {
      if (!latestAny || b.updatedAt > latestAny.updatedAt) latestAny = b;
      if (b.mode !== 'off' && (!latestActive || b.updatedAt > latestActive.updatedAt)) {
        latestActive = b;
      }
    }
    const chosen = latestActive || latestAny;
    activeOwnerId = chosen ? chosen.ownerId : null;
    return chosen;
  }

  function registerViewerBridge({
    ownerId,
    hostLabel = '',
    mode = 'off',
    mediaMode = 'av',
    platform = 'desktop',
    tiers = null,
    paused = false,
    invoke,
  }) {
    const id = String(ownerId || '');
    if (!id || typeof invoke !== 'function') return;
    bridges.set(id, {
      ownerId: id,
      hostLabel: String(hostLabel || '').slice(0, 64),
      mode: mode === 'full' || mode === 'confirm' || mode === 'readonly' ? mode : 'off',
      mediaMode: mediaMode === 'data_only' ? 'data_only' : 'av',
      platform: typeof platform === 'string' && platform ? platform.slice(0, 32) : 'desktop',
      tiers: tiers && typeof tiers === 'object' ? { ...tiers } : null,
      paused: Boolean(paused),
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
            serverInfo: { name: normalizedServerName, version },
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
        body: { jsonrpc: '2.0', id: msg.id, result: { tools: activeTools } },
      };
    }

    if (method === 'tools/call') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const toolDef = toolByName.get(toolName);
      if (!toolDef) {
        return {
          statusCode: 200,
          headers: sid ? { 'Mcp-Session-Id': sid } : {},
          body: {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `[UNKNOWN_TOOL] Unsupported MCP tool: ${toolName}` }],
            },
          },
        };
      }
      // P1-6: Validate required/type/enum/bounds before forwarding over DataChannel.
      const schemaErr = validateSchemaValue(toolDef.inputSchema, toolArgs, '');
      if (schemaErr) {
        return {
          statusCode: 200,
          headers: sid ? { 'Mcp-Session-Id': sid } : {},
          body: {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `[INVALID_ARGS] ${schemaErr}` }],
            },
          },
        };
      }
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
                  text: `[${disconnectedCode}] ${disconnectedMessage}`,
                },
              ],
            },
          },
        };
      }

      try {
        const result = await bridge.invoke({ tool: toolName, args: toolArgs, sessionId: sid || '' });
        if (imageToolSet.has(toolName) && result && typeof result.dataBase64 === 'string') {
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
    // P2-4: Single-flight guard so concurrent start() calls never leak a second listener.
    if (startingPromise) return startingPromise;
    startingPromise = (async () => {
      const candidates =
        preferredPort > 0
          ? [preferredPort, preferredPort + normalizedPortStep, preferredPort + normalizedPortStep * 2, 0]
          : [0];
      let lastErr = null;
      for (const p of candidates) {
        try {
          const started = await tryListen(p);
          server = started;
          actualPort = server.address().port;
          emitState();
          return getInfo();
        } catch (err) {
          lastErr = err;
          if (!err || err.code !== 'EADDRINUSE') break;
        }
      }
      throw lastErr || new Error('Failed to start local MCP server');
    })();
    try {
      return await startingPromise;
    } finally {
      startingPromise = null;
    }
  }

  async function stop() {
    if (startingPromise) {
      try {
        await startingPromise;
      } catch {}
    }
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
            [normalizedServerName]: {
              url,
              headers: {
                Authorization: `Bearer ${token}`,
              },
            },
          },
        }
      : null;
    const useElectronAsNode =
      process.platform === 'darwin' && Boolean(process.versions && process.versions.electron);
    const stdioConfig =
      running && stdioScriptPath
        ? {
            mcpServers: {
              [normalizedServerName]: {
                command: useElectronAsNode ? process.execPath : 'node',
                args: [stdioScriptPath],
                env: {
                  ...(useElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
                  AIRDESK_MCP_URL: url,
                  AIRDESK_MCP_TOKEN: token,
                },
              },
            },
          }
        : null;

    return {
      running,
      serverName: normalizedServerName,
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
            platform: bridge.platform,
            tiers: bridge.tiers,
            paused: bridge.paused,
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
    registerBridge: registerViewerBridge,
    unregisterBridge: unregisterViewerBridge,
    getActiveBridge,
  };
}

module.exports = {
  MCP_PROTOCOL_VERSION,
  DEFAULT_MCP_PORT,
  DEFAULT_MOBILE_MCP_PORT,
  MCP_TOOLS,
  MOBILE_MCP_TOOLS,
  isAllowedLoopbackHost,
  createMcpServer,
};

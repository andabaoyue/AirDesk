/**
 * AirDesk v0.16.0 Phase D: In-Process Managed Relay Server (zero external node.exe dependency).
 *
 * Dynamically loads the bundled `airdesk-relay-server/server.mjs` inside the Electron
 * main process (sharing the already-installed `ws` dependency), defaulting to loopback
 * `127.0.0.1:47821` and strictly forbidding the reserved LAN signaling port `47820`.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { createSecretCodec } = require('./secret-codec.cjs');

const DEFAULT_MANAGED_RELAY_PORT = 47821;
const FORBIDDEN_LAN_SIGNALING_PORT = 47820;
const MANAGED_RELAY_BIND_HOST = '127.0.0.1';
const MANAGED_RELAY_KEY_FILE = 'managed-relay-key.json';
const DEFAULT_CLOUDFLARE_TURN_TTL_SEC = 86400;
const MIN_CLOUDFLARE_TURN_TTL_SEC = 300;
const MAX_CLOUDFLARE_TURN_TTL_SEC = 86400;

function clampCloudflareTurnTtlSec(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_CLOUDFLARE_TURN_TTL_SEC;
  return Math.max(MIN_CLOUDFLARE_TURN_TTL_SEC, Math.min(MAX_CLOUDFLARE_TURN_TTL_SEC, Math.round(n)));
}

function resolveRelayServerPath(customPath = '') {
  const candidates = [];
  if (customPath && typeof customPath === 'string') {
    candidates.push(path.resolve(customPath));
  }
  if (typeof process !== 'undefined' && process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'relay', 'server.mjs'));
  }
  candidates.push(path.resolve(__dirname, '..', '..', 'relay', 'server.mjs'));
  candidates.push(path.resolve(__dirname, '..', '..', '..', 'airdesk-relay-server', 'server.mjs'));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }
  return '';
}

function validateManagedRelayPort(rawPort, { allowEphemeralPort = false } = {}) {
  const port = Number(rawPort);
  if (!Number.isInteger(port)) {
    throw new Error(`Invalid managed relay port: ${rawPort}`);
  }
  if (port === FORBIDDEN_LAN_SIGNALING_PORT) {
    throw new Error(
      `Port ${FORBIDDEN_LAN_SIGNALING_PORT} is reserved for AirDesk LAN signaling and cannot be bound by managed relay`
    );
  }
  if (allowEphemeralPort && port === 0) {
    return 0;
  }
  if (port < 1024 || port > 65535) {
    throw new Error(`Managed relay port must be between 1024 and 65535 (got ${port})`);
  }
  return port;
}

function createManagedRelay({
  relayServerPath = '',
  cloudflareTurnEndpoint = '',
  allowEphemeralPort = false,
  userDataDir = '',
  secretCodec = null,
} = {}) {
  const fixedRelayServerPath = typeof relayServerPath === 'string' ? relayServerPath.trim() : '';
  const fixedCloudflareTurnEndpoint =
    typeof cloudflareTurnEndpoint === 'string' ? cloudflareTurnEndpoint.trim() : '';
  const codec = secretCodec || createSecretCodec();
  const keyFilePath = userDataDir ? path.join(userDataDir, MANAGED_RELAY_KEY_FILE) : '';
  let instance = null;
  let activePort = 0;
  let activeAccessKey = '';
  let activeCfKeyId = '';
  let activeHasCfTurn = false;
  let activeServerPath = '';
  let startedAt = 0;
  let startPromise = null;
  let memoryTurnConfig = {
    cloudflareTurnKeyId: '',
    cloudflareTurnApiToken: '',
    cloudflareTurnTtlSec: DEFAULT_CLOUDFLARE_TURN_TTL_SEC,
  };

  function loadPersistedStore() {
    const empty = {
      accessKey: '',
      cloudflareTurnKeyId: memoryTurnConfig.cloudflareTurnKeyId,
      cloudflareTurnApiToken: memoryTurnConfig.cloudflareTurnApiToken,
      cloudflareTurnTtlSec: memoryTurnConfig.cloudflareTurnTtlSec,
    };
    if (!keyFilePath || !fs.existsSync(keyFilePath)) return empty;
    try {
      const raw = JSON.parse(fs.readFileSync(keyFilePath, 'utf8'));
      if (!raw || typeof raw !== 'object') return empty;
      const decAccess =
        typeof raw.accessKey === 'string' && raw.accessKey ? codec.decrypt(raw.accessKey) : '';
      const decKeyId =
        typeof raw.cloudflareTurnKeyId === 'string' && raw.cloudflareTurnKeyId
          ? codec.decrypt(raw.cloudflareTurnKeyId)
          : '';
      const decApiToken =
        typeof raw.cloudflareTurnApiToken === 'string' && raw.cloudflareTurnApiToken
          ? codec.decrypt(raw.cloudflareTurnApiToken)
          : '';
      return {
        accessKey: typeof decAccess === 'string' ? decAccess.trim() : '',
        cloudflareTurnKeyId: typeof decKeyId === 'string' ? decKeyId.trim() : '',
        cloudflareTurnApiToken: typeof decApiToken === 'string' ? decApiToken.trim() : '',
        cloudflareTurnTtlSec: clampCloudflareTurnTtlSec(raw.cloudflareTurnTtlSec),
      };
    } catch {
      return empty;
    }
  }

  function savePersistedStore(nextState) {
    memoryTurnConfig = {
      cloudflareTurnKeyId: nextState.cloudflareTurnKeyId || '',
      cloudflareTurnApiToken: nextState.cloudflareTurnApiToken || '',
      cloudflareTurnTtlSec: clampCloudflareTurnTtlSec(nextState.cloudflareTurnTtlSec),
    };
    if (!keyFilePath) return;
    try {
      fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
      const payload = {
        v: 2,
        accessKey: nextState.accessKey ? codec.encrypt(nextState.accessKey) : '',
        cloudflareTurnKeyId: nextState.cloudflareTurnKeyId
          ? codec.encrypt(nextState.cloudflareTurnKeyId)
          : '',
        cloudflareTurnApiToken: nextState.cloudflareTurnApiToken
          ? codec.encrypt(nextState.cloudflareTurnApiToken)
          : '',
        cloudflareTurnTtlSec: clampCloudflareTurnTtlSec(nextState.cloudflareTurnTtlSec),
        updatedAt: Date.now(),
      };
      fs.writeFileSync(keyFilePath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Best-effort persistence; never block relay startup
    }
  }

  function getStatus() {
    const running = Boolean(instance && activePort > 0);
    const saved = loadPersistedStore();
    const hasSavedCfTurn = Boolean(saved.cloudflareTurnKeyId && saved.cloudflareTurnApiToken);
    const hasCloudflareTurn = running ? activeHasCfTurn : hasSavedCfTurn;
    const turnPendingRestart = Boolean(
      running &&
        (activeHasCfTurn !== hasSavedCfTurn ||
          (hasSavedCfTurn && activeCfKeyId !== saved.cloudflareTurnKeyId))
    );
    const previewKeyId = running ? activeCfKeyId : saved.cloudflareTurnKeyId;
    const cloudflareTurnKeyPreview =
      hasCloudflareTurn && previewKeyId ? `${previewKeyId.slice(0, 6)}***` : '';
    return {
      running,
      host: MANAGED_RELAY_BIND_HOST,
      port: running ? activePort : DEFAULT_MANAGED_RELAY_PORT,
      localHttpUrl: running ? `http://${MANAGED_RELAY_BIND_HOST}:${activePort}` : '',
      localWsUrl: running ? `ws://${MANAGED_RELAY_BIND_HOST}:${activePort}/ws/signaling` : '',
      hasAccessKey: Boolean(running && activeAccessKey),
      accessKey: running ? activeAccessKey : '',
      hasCloudflareTurn,
      hasSavedCloudflareTurn: hasSavedCfTurn,
      turnPendingRestart,
      cloudflareTurnKeyPreview,
      cloudflareTurnTtlSec: saved.cloudflareTurnTtlSec,
      turnProvider: hasCloudflareTurn ? 'cloudflare' : 'none',
      startedAt: running ? startedAt : 0,
      relayServerPath: activeServerPath || resolveRelayServerPath(relayServerPath),
    };
  }

  function saveTurnConfig(cfg = {}) {
    const existing = loadPersistedStore();
    const nextKeyId =
      typeof cfg.cloudflareTurnKeyId === 'string' && cfg.cloudflareTurnKeyId.trim()
        ? cfg.cloudflareTurnKeyId.trim()
        : existing.cloudflareTurnKeyId;
    const nextApiToken =
      typeof cfg.cloudflareTurnApiToken === 'string' && cfg.cloudflareTurnApiToken.trim()
        ? cfg.cloudflareTurnApiToken.trim()
        : existing.cloudflareTurnApiToken;
    const nextTtl =
      cfg.cloudflareTurnTtlSec !== undefined
        ? clampCloudflareTurnTtlSec(cfg.cloudflareTurnTtlSec)
        : existing.cloudflareTurnTtlSec;

    if (!nextKeyId || !nextApiToken) {
      return {
        ok: false,
        error: '请同时填写 Cloudflare TURN Key ID 与 API Token',
        ...getStatus(),
      };
    }

    savePersistedStore({
      accessKey: existing.accessKey,
      cloudflareTurnKeyId: nextKeyId,
      cloudflareTurnApiToken: nextApiToken,
      cloudflareTurnTtlSec: nextTtl,
    });
    return {
      ok: true,
      needsRestart: Boolean(instance && activePort > 0),
      ...getStatus(),
    };
  }

  function clearTurnConfig() {
    const existing = loadPersistedStore();
    savePersistedStore({
      accessKey: existing.accessKey,
      cloudflareTurnKeyId: '',
      cloudflareTurnApiToken: '',
      cloudflareTurnTtlSec: DEFAULT_CLOUDFLARE_TURN_TTL_SEC,
    });
    return {
      ok: true,
      needsRestart: Boolean(instance && activePort > 0),
      ...getStatus(),
    };
  }

  async function start(options = {}) {
    if (instance && activePort > 0) {
      return getStatus();
    }
    if (startPromise) {
      return startPromise;
    }

    startPromise = (async () => {
      const requestedPort =
        options.port !== undefined && options.port !== null && options.port !== ''
          ? options.port
          : DEFAULT_MANAGED_RELAY_PORT;
      const targetPort = validateManagedRelayPort(requestedPort, { allowEphemeralPort });

      // Security (B6-7): never allow start(options) from renderer IPC to override relayServerPath
      const resolvedPath = resolveRelayServerPath(fixedRelayServerPath);
      if (!resolvedPath) {
        throw new Error('Bundled relay server.mjs not found');
      }

      const mod = await import(pathToFileURL(resolvedPath).href);
      if (!mod || typeof mod.createRelayServer !== 'function') {
        throw new Error('Loaded relay module does not export createRelayServer()');
      }

      const persisted = loadPersistedStore();
      const providedKey = typeof options.accessKey === 'string' ? options.accessKey.trim() : '';
      let effectiveKey = providedKey || persisted.accessKey;
      if (!effectiveKey) {
        effectiveKey = crypto.randomBytes(18).toString('base64url');
        savePersistedStore({
          ...persisted,
          accessKey: effectiveKey,
        });
      }

      const effectiveCfKeyId =
        typeof options.cloudflareTurnKeyId === 'string' && options.cloudflareTurnKeyId.trim()
          ? options.cloudflareTurnKeyId.trim()
          : persisted.cloudflareTurnKeyId;
      const effectiveCfApiToken =
        typeof options.cloudflareTurnApiToken === 'string' && options.cloudflareTurnApiToken.trim()
          ? options.cloudflareTurnApiToken.trim()
          : persisted.cloudflareTurnApiToken;
      const effectiveCfTtl =
        options.cloudflareTurnTtlSec !== undefined
          ? clampCloudflareTurnTtlSec(options.cloudflareTurnTtlSec)
          : persisted.cloudflareTurnTtlSec;

      const relayOpts = {
        accessKey: effectiveKey,
        trustProxy: true,
      };
      if (effectiveCfKeyId && effectiveCfApiToken) {
        relayOpts.cloudflareTurnKeyId = effectiveCfKeyId;
        relayOpts.cloudflareTurnApiToken = effectiveCfApiToken;
        relayOpts.cloudflareTurnTtlSec = effectiveCfTtl;
      }
      // Security (B6-7): only constructor-injected test endpoint is allowed; ignore start(options.cloudflareTurnEndpoint)
      if (fixedCloudflareTurnEndpoint) {
        relayOpts.cloudflareTurnEndpoint = fixedCloudflareTurnEndpoint;
      }
      if (options.relayMaxBitrateKbps !== undefined && options.relayMaxBitrateKbps !== null && options.relayMaxBitrateKbps !== '') {
        const cap = Number(options.relayMaxBitrateKbps);
        if (Number.isInteger(cap) && cap >= 1000 && cap <= 200000) {
          relayOpts.relayMaxBitrateKbps = cap;
        }
      }

      const relay = mod.createRelayServer(relayOpts);
      try {
        await new Promise((resolve, reject) => {
          const onError = (err) => {
            relay.server.off('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            relay.server.off('error', onError);
            resolve();
          };
          relay.server.once('error', onError);
          relay.server.once('listening', onListening);
          relay.server.listen(targetPort, MANAGED_RELAY_BIND_HOST);
        });
      } catch (err) {
        try {
          await relay.close();
        } catch {}
        throw err;
      }

      const addr = relay.server.address();
      activePort = addr && typeof addr === 'object' ? addr.port : targetPort;
      activeAccessKey = effectiveKey;
      activeCfKeyId = effectiveCfKeyId && effectiveCfApiToken ? effectiveCfKeyId : '';
      activeHasCfTurn = Boolean(effectiveCfKeyId && effectiveCfApiToken);
      activeServerPath = resolvedPath;
      startedAt = Date.now();
      instance = relay;
      return getStatus();
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function stop() {
    // B3-12: Wait for any in-flight start() before closing so rapid start->stop never leaves a running instance.
    if (startPromise) {
      try {
        await startPromise;
      } catch {}
    }
    if (!instance) {
      return getStatus();
    }
    const closing = instance;
    instance = null;
    activePort = 0;
    activeAccessKey = '';
    activeCfKeyId = '';
    activeHasCfTurn = false;
    startedAt = 0;
    try {
      await closing.close();
    } catch {
      // Best-effort cleanup
    }
    return getStatus();
  }

  return {
    start,
    stop,
    getStatus,
    saveTurnConfig,
    clearTurnConfig,
  };
}

module.exports = {
  DEFAULT_MANAGED_RELAY_PORT,
  FORBIDDEN_LAN_SIGNALING_PORT,
  MANAGED_RELAY_BIND_HOST,
  resolveRelayServerPath,
  validateManagedRelayPort,
  createManagedRelay,
};

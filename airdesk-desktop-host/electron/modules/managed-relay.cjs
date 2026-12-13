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
  allowEphemeralPort = false,
  userDataDir = '',
  secretCodec = null,
} = {}) {
  const codec = secretCodec || createSecretCodec();
  const keyFilePath = userDataDir ? path.join(userDataDir, MANAGED_RELAY_KEY_FILE) : '';
  let instance = null;
  let activePort = 0;
  let activeAccessKey = '';
  let activeServerPath = '';
  let startedAt = 0;
  let startPromise = null;

  function loadPersistedAccessKey() {
    if (!keyFilePath || !fs.existsSync(keyFilePath)) return '';
    try {
      const raw = JSON.parse(fs.readFileSync(keyFilePath, 'utf8'));
      if (!raw || typeof raw.accessKey !== 'string' || !raw.accessKey) return '';
      const decrypted = codec.decrypt(raw.accessKey);
      return typeof decrypted === 'string' ? decrypted.trim() : '';
    } catch {
      return '';
    }
  }

  function savePersistedAccessKey(plainKey) {
    if (!keyFilePath || !plainKey) return;
    try {
      fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
      const payload = {
        v: 1,
        accessKey: codec.encrypt(plainKey),
        updatedAt: Date.now(),
      };
      fs.writeFileSync(keyFilePath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Best-effort persistence; never block relay startup
    }
  }

  function getStatus() {
    const running = Boolean(instance && activePort > 0);
    return {
      running,
      host: MANAGED_RELAY_BIND_HOST,
      port: running ? activePort : DEFAULT_MANAGED_RELAY_PORT,
      localHttpUrl: running ? `http://${MANAGED_RELAY_BIND_HOST}:${activePort}` : '',
      localWsUrl: running ? `ws://${MANAGED_RELAY_BIND_HOST}:${activePort}/ws/signaling` : '',
      hasAccessKey: Boolean(running && activeAccessKey),
      accessKey: running ? activeAccessKey : '',
      startedAt: running ? startedAt : 0,
      relayServerPath: activeServerPath || resolveRelayServerPath(relayServerPath),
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

      const resolvedPath = resolveRelayServerPath(options.relayServerPath || relayServerPath);
      if (!resolvedPath) {
        throw new Error('Bundled relay server.mjs not found');
      }

      const mod = await import(pathToFileURL(resolvedPath).href);
      if (!mod || typeof mod.createRelayServer !== 'function') {
        throw new Error('Loaded relay module does not export createRelayServer()');
      }

      const providedKey = typeof options.accessKey === 'string' ? options.accessKey.trim() : '';
      let effectiveKey = providedKey;
      if (!effectiveKey) {
        effectiveKey = loadPersistedAccessKey();
      }
      if (!effectiveKey) {
        effectiveKey = crypto.randomBytes(18).toString('base64url');
        savePersistedAccessKey(effectiveKey);
      }

      const relayOpts = {
        accessKey: effectiveKey,
        trustProxy: true,
      };
      if (typeof options.cloudflareTurnKeyId === 'string' && options.cloudflareTurnKeyId.trim()) {
        relayOpts.cloudflareTurnKeyId = options.cloudflareTurnKeyId.trim();
      }
      if (typeof options.cloudflareTurnApiToken === 'string' && options.cloudflareTurnApiToken.trim()) {
        relayOpts.cloudflareTurnApiToken = options.cloudflareTurnApiToken.trim();
      }
      if (options.cloudflareTurnTtlSec !== undefined) {
        relayOpts.cloudflareTurnTtlSec = options.cloudflareTurnTtlSec;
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
    if (!instance) {
      return getStatus();
    }
    const closing = instance;
    instance = null;
    activePort = 0;
    activeAccessKey = '';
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

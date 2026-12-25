const fs = require('fs');
const path = require('path');
const { createSecretCodec } = require('./secret-codec.cjs');
const { parseMacAddress, isAllowedWolBroadcast } = require('./wol.cjs');

function normalizeHostId(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

function normalizeEndpointIp(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

function normalizePort(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 47820;
}

function normalizeRelayUrl(raw) {
  return typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
}

function hostTokenKey(hostId) {
  const clean = normalizeHostId(hostId);
  return clean ? `host:${clean}` : '';
}

function endpointTokenKey({ ip, port, signalingUrl, hostId } = {}) {
  const cleanRelay = normalizeRelayUrl(signalingUrl);
  const cleanHostId = normalizeHostId(hostId);
  if (cleanRelay) {
    return cleanHostId ? `relay:${cleanRelay}:${cleanHostId}` : `relay:${cleanRelay}`;
  }
  const cleanIp = normalizeEndpointIp(ip);
  if (!cleanIp) return '';
  return `${cleanIp}:${normalizePort(port)}`;
}

const VALID_AUTH_MODES = new Set(['auto', 'password', 'pin']);
const VALID_RESOLUTIONS = new Set(['720p', '1080p', '1440p', 'native']);
const VALID_SCALE_MODES = new Set(['contain', 'cover', 'native']);
const VALID_PRESETS = new Set(['lan_ultra', 'lan_2k', 'smooth', 'wan_game', 'office', 'wan_eco', 'custom']);

function normalizeStoredResolution(raw) {
  if (raw === '900p') return '1080p';
  return VALID_RESOLUTIONS.has(raw) ? raw : null;
}

function normalizeScaleMode(raw) {
  return VALID_SCALE_MODES.has(raw) ? raw : 'contain';
}

function isFiniteNumericInput(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw);
  if (typeof raw === 'string' && raw.trim() !== '') return Number.isFinite(Number(raw));
  return false;
}

function normalizeRelSensitivity(raw) {
  if (!isFiniteNumericInput(raw)) return 1;
  const n = Number(raw);
  return Math.round(Math.max(0.2, Math.min(3, n)) * 100) / 100;
}

function normalizeAudioVolume(raw) {
  if (!isFiniteNumericInput(raw)) return 1;
  const n = Number(raw);
  return Math.round(Math.max(0, Math.min(1, n)) * 100) / 100;
}

function normalizeMacAddress(raw) {
  const parsed = parseMacAddress(raw);
  return parsed ? parsed.mac : '';
}

function normalizeWolBroadcast(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return isAllowedWolBroadcast(trimmed) ? trimmed : '';
}

function normalizeHostEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    ...raw,
    hostId: normalizeHostId(raw.hostId),
    hostLabel:
      typeof raw.hostLabel === 'string' && raw.hostLabel.trim()
        ? raw.hostLabel.trim().slice(0, 64)
        : normalizeHostId(raw.hostId) || normalizeEndpointIp(raw.lastLanIp) || '远程电脑',
    lastLanIp: normalizeEndpointIp(raw.lastLanIp),
    lastLanPort: normalizePort(raw.lastLanPort),
    lastSignalingUrl: normalizeRelayUrl(raw.lastSignalingUrl),
    lastMode: raw.lastMode === 'relay' ? 'relay' : 'direct',
    lastUsedMs: Number(raw.lastUsedMs) || 0,
    macAddress: normalizeMacAddress(raw.macAddress),
    wolBroadcast: normalizeWolBroadcast(raw.wolBroadcast),
  };
}

function defaultLastEndpoint() {
  return { mode: 'direct', ip: '', port: 47820, relayUrl: '', hostId: '', authMode: 'auto' };
}

function normalizeLastEndpoint(raw) {
  const base = defaultLastEndpoint();
  if (!raw || typeof raw !== 'object') return base;
  return {
    mode: raw.mode === 'relay' ? 'relay' : 'direct',
    ip: typeof raw.ip === 'string' ? raw.ip.trim().slice(0, 128) : '',
    port: normalizePort(raw.port),
    relayUrl: normalizeRelayUrl(raw.relayUrl).slice(0, 512),
    hostId: normalizeHostId(raw.hostId).slice(0, 128),
    authMode: VALID_AUTH_MODES.has(raw.authMode) ? raw.authMode : 'auto',
  };
}

function defaultTrafficStats() {
  return { lifetimeRxBytes: 0, lifetimeTxBytes: 0, sessions: [] };
}

function normalizeTrafficSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rxBytes = Math.max(0, Math.round(Number(raw.rxBytes) || 0));
  const txBytes = Math.max(0, Math.round(Number(raw.txBytes) || 0));
  if (rxBytes + txBytes <= 0) return null;
  const startedAtMs = Math.max(0, Math.round(Number(raw.startedAtMs) || 0));
  const endedAtMs = Math.max(startedAtMs, Math.round(Number(raw.endedAtMs) || startedAtMs));
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : `${startedAtMs || Date.now()}`,
    hostLabel:
      typeof raw.hostLabel === 'string' && raw.hostLabel.trim()
        ? raw.hostLabel.trim().slice(0, 64)
        : '远程电脑',
    hostId: normalizeHostId(raw.hostId).slice(0, 128),
    startedAtMs,
    endedAtMs,
    engineMode: raw.engineMode === 'mach' ? 'mach' : 'cruise',
    route: typeof raw.route === 'string' ? raw.route.trim().slice(0, 32) : '',
    rxBytes,
    txBytes,
  };
}

function normalizeTrafficStats(raw) {
  const base = defaultTrafficStats();
  if (!raw || typeof raw !== 'object') return base;
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions.map(normalizeTrafficSession).filter(Boolean).slice(0, 100)
    : [];
  const lifetimeRxBytes = Math.max(0, Math.round(Number(raw.lifetimeRxBytes) || 0));
  const lifetimeTxBytes = Math.max(0, Math.round(Number(raw.lifetimeTxBytes) || 0));
  return { lifetimeRxBytes, lifetimeTxBytes, sessions };
}

function createViewerStore({ userDataDir, secretCodec } = {}) {
  const codec = secretCodec || createSecretCodec();
  const storePath = path.join(userDataDir, 'viewer-state.json');
  let cached = null;
  // Set when the file exists but cannot be parsed; persist() then refuses to
  // overwrite it, so a read failure never silently erases saved data.
  let loadFailed = false;
  // Preserves enc:v1: tokens that could not be decrypted in the current session
  // (e.g. safeStorage temporarily unavailable) so persist() never clobbers them.
  const undecryptedTokens = {};

  function defaultState() {
    return {
      hosts: [],
      tokens: {},
      lastEndpoint: defaultLastEndpoint(),
      trafficStats: defaultTrafficStats(),
      prefs: {
        preset: 'smooth',
        preferHevc: false,
        resolution: '1080p',
        fps: 60,
        maxBitrateKbps: 16000,
        latencyMode: 'ultra_low',
        scaleMode: 'contain',
        relSensitivity: 1,
        captureSystemKeys: true,
        audioVolume: 1,
        autoSyncClipboard: false,
      },
    };
  }

  function ensureLoaded() {
    if (cached) return cached;
    try {
      if (fs.existsSync(storePath)) {
        // Strip a UTF-8 BOM before parsing. PowerShell's `Set-Content -Encoding utf8`
        // and several editors prepend one; JSON.parse throws on it, and the old code
        // treated that throw as "no usable store", fell back to empty state, and then
        // PERSISTED the empty state - silently destroying saved hosts and tokens.
        const raw = fs.readFileSync(storePath, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw);
        const rawTokens =
          parsed.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : {};
        const decodedTokens = {};
        for (const [k, v] of Object.entries(rawTokens)) {
          if (typeof v !== 'string' || !v) continue;
          if (codec.isEncrypted(v)) {
            const plain = codec.decrypt(v);
            if (typeof plain === 'string' && plain) {
              decodedTokens[k] = plain;
            } else {
              undecryptedTokens[k] = v;
            }
          } else {
            decodedTokens[k] = v;
          }
        }
        cached = {
          hosts: Array.isArray(parsed.hosts)
            ? parsed.hosts.map(normalizeHostEntry).filter(Boolean)
            : [],
          tokens: decodedTokens,
          lastEndpoint: normalizeLastEndpoint(parsed.lastEndpoint),
          trafficStats: normalizeTrafficStats(parsed.trafficStats),
          prefs: {
            preset:
              parsed.prefs && typeof parsed.prefs.preset === 'string' && VALID_PRESETS.has(parsed.prefs.preset.trim())
                ? parsed.prefs.preset.trim()
                : 'smooth',
            preferHevc: Boolean(parsed.prefs && parsed.prefs.preferHevc),
            resolution:
              (parsed.prefs && normalizeStoredResolution(parsed.prefs.resolution)) || '1080p',
            fps: parsed.prefs && Number(parsed.prefs.fps) === 30 ? 30 : 60,
            maxBitrateKbps:
              parsed.prefs &&
              Number.isFinite(Number(parsed.prefs.maxBitrateKbps)) &&
              Number(parsed.prefs.maxBitrateKbps) >= 1000 &&
              Number(parsed.prefs.maxBitrateKbps) <= 35000
                ? Math.round(Number(parsed.prefs.maxBitrateKbps))
                : 16000,
            latencyMode:
              parsed.prefs && ['ultra_low', 'wan_low', 'balanced', 'sharp_text'].includes(parsed.prefs.latencyMode)
                ? parsed.prefs.latencyMode
                : 'ultra_low',
            scaleMode: normalizeScaleMode(parsed.prefs && parsed.prefs.scaleMode),
            relSensitivity: normalizeRelSensitivity(parsed.prefs && parsed.prefs.relSensitivity),
            captureSystemKeys:
              parsed.prefs && typeof parsed.prefs.captureSystemKeys === 'boolean'
                ? parsed.prefs.captureSystemKeys
                : true,
            audioVolume: normalizeAudioVolume(parsed.prefs && parsed.prefs.audioVolume),
            autoSyncClipboard: Boolean(parsed.prefs && parsed.prefs.autoSyncClipboard),
          },
        };
        return cached;
      }
    } catch (err) {
      // The store exists but could not be parsed. Do NOT treat this as "empty":
      // keep a copy of the unreadable file and refuse to overwrite it, so a parse
      // failure can never silently destroy the user's saved hosts and tokens.
      loadFailed = true;
      try {
        const salvage = `${storePath}.unreadable-${Date.now()}`;
        fs.copyFileSync(storePath, salvage);
        console.warn('[AirDesk ViewerStore] Store unreadable, kept a copy at:', salvage, '-', err.message);
      } catch {}
    }
    cached = defaultState();
    return cached;
  }

  function persist() {
    const state = ensureLoaded();
    if (loadFailed) {
      // Refuse to clobber a store we failed to read.
      console.warn('[AirDesk ViewerStore] Skipping persist: the existing store could not be read.');
      return;
    }
    try {
      fs.mkdirSync(userDataDir, { recursive: true });
      const diskTokens = Object.assign({}, undecryptedTokens);
      for (const [k, v] of Object.entries(state.tokens || {})) {
        if (typeof v === 'string' && v) {
          delete diskTokens[k];
          diskTokens[k] = codec.encrypt(v);
        }
      }
      const diskState = {
        hosts: state.hosts,
        tokens: diskTokens,
        lastEndpoint: state.lastEndpoint,
        trafficStats: state.trafficStats || defaultTrafficStats(),
        prefs: state.prefs,
      };
      const tmp = `${storePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(diskState, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, storePath);
    } catch (err) {
      console.warn('[AirDesk ViewerStore] Failed to persist:', err.message);
    }
  }

  function listHosts() {
    const state = ensureLoaded();
    return state.hosts
      .slice()
      .sort((a, b) => (Number(b.lastUsedMs) || 0) - (Number(a.lastUsedMs) || 0));
  }

  function upsertHost(profile) {
    if (!profile || typeof profile !== 'object') return listHosts();
    const state = ensureLoaded();
    const hostId = normalizeHostId(profile.hostId);
    const lastLanIp = normalizeEndpointIp(profile.lastLanIp);
    const lastLanPort = normalizePort(profile.lastLanPort);
    const lastSignalingUrl = normalizeRelayUrl(profile.lastSignalingUrl);

    // Match precedence:
    //  1. same hostId  -> same host, update in place.
    //  2. endpoint match where at least one side has no hostId yet -> the same host
    //     before/after approval. Connecting now pre-saves an entry with no hostId,
    //     and client:approved later re-upserts with the real hostId; without this
    //     fallback the same machine would appear twice.
    //  3. two different non-empty hostIds never merge, even on the same endpoint:
    //     a different machine may reuse the address later.
    const matchIdx = state.hosts.findIndex((h) => {
      if (hostId && h.hostId === hostId) return true;
      if (hostId && h.hostId && hostId !== h.hostId) return false;
      if (!lastLanIp) return false;
      return h.lastLanIp === lastLanIp && (h.lastLanPort || 47820) === lastLanPort;
    });

    const existing = matchIdx >= 0 ? state.hosts[matchIdx] : {};
    // A pre-save on connect passes no label; keep the hostname learned at approval
    // instead of downgrading it to a bare IP.
    const hostLabel =
      typeof profile.hostLabel === 'string' && profile.hostLabel.trim()
        ? profile.hostLabel.trim().slice(0, 64)
        : existing.hostLabel || hostId || lastLanIp || '远程电脑';
    const cleanMac = normalizeMacAddress(profile.macAddress);
    const cleanWolBroadcast = normalizeWolBroadcast(profile.wolBroadcast);
    const merged = {
      hostId: hostId || existing.hostId || '',
      hostLabel,
      lastLanIp: lastLanIp || existing.lastLanIp || '',
      lastLanPort: lastLanIp ? lastLanPort : (existing.lastLanPort || 47820),
      lastSignalingUrl: lastSignalingUrl || existing.lastSignalingUrl || '',
      lastMode: profile.lastMode === 'relay' ? 'relay' : (profile.lastMode === 'direct' ? 'direct' : (existing.lastMode || 'direct')),
      lastUsedMs: Number(profile.lastUsedMs) || Date.now(),
      macAddress: cleanMac || normalizeMacAddress(existing.macAddress),
      wolBroadcast: cleanWolBroadcast || normalizeWolBroadcast(existing.wolBroadcast),
    };

    if (matchIdx >= 0) {
      state.hosts[matchIdx] = merged;
    } else {
      state.hosts.unshift(merged);
      if (state.hosts.length > 32) state.hosts.length = 32;
    }
    persist();
    return listHosts();
  }

  // A host can own several token keys at once: `host:<hostId>`, the endpoint key
  // it was first saved under, and (in relay mode) `relay:<url>:<hostId>`.
  // Dropping only the key the caller happened to pass in leaves the others
  // behind, and getToken()'s fallbacks then resurrect a token the user just
  // asked us to forget. Always purge every key the host is known under.
  function purgeHostTokens(state, { hostId, ip, port, signalingUrl } = {}) {
    const cleanHostId = normalizeHostId(hostId);
    const cleanRelay = normalizeRelayUrl(signalingUrl);
    const keys = new Set();
    const hk = hostTokenKey(cleanHostId);
    if (hk) keys.add(hk);
    const ek = endpointTokenKey({ ip, port });
    if (ek) keys.add(ek);
    if (cleanRelay) {
      const rk = endpointTokenKey({ signalingUrl: cleanRelay, hostId: cleanHostId });
      if (rk) keys.add(rk);
    }
    if (cleanHostId) {
      const profile = state.hosts.find((h) => h.hostId === cleanHostId);
      if (profile) {
        if (profile.lastLanIp) {
          const pk = endpointTokenKey({ ip: profile.lastLanIp, port: profile.lastLanPort || 47820 });
          if (pk) keys.add(pk);
        }
        if (profile.lastSignalingUrl) {
          const rk = endpointTokenKey({
            signalingUrl: profile.lastSignalingUrl,
            hostId: cleanHostId,
          });
          if (rk) keys.add(rk);
        }
      }
    }
    for (const key of keys) {
      delete state.tokens[key];
      delete undecryptedTokens[key];
    }
    return keys;
  }

  function removeHost({ hostId, lastLanIp, lastLanPort } = {}) {
    const state = ensureLoaded();
    const cleanId = normalizeHostId(hostId);
    const cleanIp = normalizeEndpointIp(lastLanIp);
    const cleanPort = normalizePort(lastLanPort);
    // Capture the profile before filtering so its endpoint/relay keys are known.
    const removed = state.hosts.filter((h) => {
      if (cleanId && h.hostId === cleanId) return true;
      if (!cleanId && cleanIp && h.lastLanIp === cleanIp && Number(h.lastLanPort || 47820) === cleanPort) {
        return true;
      }
      return false;
    });
    state.hosts = state.hosts.filter((h) => !removed.includes(h));
    for (const profile of removed) {
      purgeHostTokens(state, {
        hostId: profile.hostId,
        ip: profile.lastLanIp,
        port: profile.lastLanPort || 47820,
        signalingUrl: profile.lastSignalingUrl,
      });
    }
    // Fallback for a caller that only knew the id (profile already gone).
    purgeHostTokens(state, { hostId: cleanId, ip: cleanIp, port: cleanPort });
    persist();
    return listHosts();
  }

  function getToken({ hostId, ip, port, signalingUrl, allowUnboundHostId = false } = {}) {
    const state = ensureLoaded();
    const cleanRelay = normalizeRelayUrl(signalingUrl);
    const cleanHostId = normalizeHostId(hostId);
    if (cleanRelay) {
      const k = endpointTokenKey({ signalingUrl: cleanRelay, hostId: cleanHostId });
      if (k && typeof state.tokens[k] === 'string' && state.tokens[k]) {
        return state.tokens[k];
      }
      return null;
    }
    const cleanIp = normalizeEndpointIp(ip);
    const cleanPort = normalizePort(port);
    const hk = hostTokenKey(cleanHostId);
    const ek = endpointTokenKey({ ip: cleanIp, port: cleanPort });
    const hasDirectKey = Boolean(ek && typeof state.tokens[ek] === 'string' && state.tokens[ek]);
    const matchedProfile = cleanHostId
      ? state.hosts.find(
          (h) =>
            h.hostId === cleanHostId &&
            cleanIp &&
            h.lastLanIp === cleanIp &&
            (h.lastLanPort || 47820) === cleanPort
        )
      : null;
    const endpointAllowed = Boolean(allowUnboundHostId || !cleanIp || hasDirectKey || matchedProfile);

    if (hk && endpointAllowed && typeof state.tokens[hk] === 'string' && state.tokens[hk]) {
      return state.tokens[hk];
    }
    if (hasDirectKey) {
      if (hk) {
        state.tokens[hk] = state.tokens[ek];
        persist();
      }
      return state.tokens[ek];
    }
    if (cleanHostId && (allowUnboundHostId || matchedProfile)) {
      const profile = state.hosts.find((h) => h.hostId === cleanHostId);
      if (profile && profile.lastLanIp) {
        const legacyKey = endpointTokenKey({
          ip: profile.lastLanIp,
          port: profile.lastLanPort || 47820,
        });
        if (legacyKey && typeof state.tokens[legacyKey] === 'string' && state.tokens[legacyKey]) {
          state.tokens[hk] = state.tokens[legacyKey];
          persist();
          return state.tokens[hk];
        }
      }
    }
    return null;
  }

  function saveToken({ hostId, ip, port, signalingUrl, sessionToken } = {}) {
    const token = typeof sessionToken === 'string' ? sessionToken.trim() : '';
    if (!token) return false;
    const state = ensureLoaded();
    const cleanRelay = normalizeRelayUrl(signalingUrl);
    const cleanHostId = normalizeHostId(hostId);
    if (cleanRelay) {
      const k = endpointTokenKey({ signalingUrl: cleanRelay, hostId: cleanHostId });
      if (k) state.tokens[k] = token;
    } else {
      const ek = endpointTokenKey({ ip, port });
      if (ek) state.tokens[ek] = token;
      const hk = hostTokenKey(cleanHostId);
      if (hk) state.tokens[hk] = token;
    }
    persist();
    return true;
  }

  function removeToken({ hostId, ip, port, signalingUrl } = {}) {
    const state = ensureLoaded();
    purgeHostTokens(state, { hostId, ip, port, signalingUrl });
    persist();
    return true;
  }

  function getPrefs() {
    return Object.assign({}, ensureLoaded().prefs);
  }

  // Remembers what the user last typed into the connect form, so reopening the app
  // does not force them to retype the target IP every time.
  function getLastEndpoint() {
    return Object.assign({}, ensureLoaded().lastEndpoint);
  }

  function saveLastEndpoint(patch) {
    const state = ensureLoaded();
    if (patch && typeof patch === 'object') {
      state.lastEndpoint = normalizeLastEndpoint({ ...state.lastEndpoint, ...patch });
      persist();
    }
    return getLastEndpoint();
  }

  function updatePrefs(patch) {
    const state = ensureLoaded();
    if (patch && typeof patch === 'object') {
      if (typeof patch.preset === 'string' && VALID_PRESETS.has(patch.preset.trim())) {
        state.prefs.preset = patch.preset.trim();
      }
      if (typeof patch.preferHevc === 'boolean') {
        state.prefs.preferHevc = patch.preferHevc;
      }
      const normalizedRes = normalizeStoredResolution(patch.resolution);
      if (normalizedRes) {
        state.prefs.resolution = normalizedRes;
      }
      if (Number(patch.fps) === 30 || Number(patch.fps) === 60) {
        state.prefs.fps = Number(patch.fps);
      }
      if (
        Number.isFinite(Number(patch.maxBitrateKbps)) &&
        Number(patch.maxBitrateKbps) >= 1000 &&
        Number(patch.maxBitrateKbps) <= 35000
      ) {
        state.prefs.maxBitrateKbps = Math.round(Number(patch.maxBitrateKbps));
      }
      if (['ultra_low', 'wan_low', 'balanced', 'sharp_text'].includes(patch.latencyMode)) {
        state.prefs.latencyMode = patch.latencyMode;
      }
      if (VALID_SCALE_MODES.has(patch.scaleMode)) {
        state.prefs.scaleMode = patch.scaleMode;
      }
      if (isFiniteNumericInput(patch.relSensitivity)) {
        state.prefs.relSensitivity = normalizeRelSensitivity(patch.relSensitivity);
      }
      if (typeof patch.captureSystemKeys === 'boolean') {
        state.prefs.captureSystemKeys = patch.captureSystemKeys;
      }
      if (isFiniteNumericInput(patch.audioVolume)) {
        state.prefs.audioVolume = normalizeAudioVolume(patch.audioVolume);
      }
      if (typeof patch.autoSyncClipboard === 'boolean') {
        state.prefs.autoSyncClipboard = patch.autoSyncClipboard;
      }
    }
    persist();
    return getPrefs();
  }

  function getTrafficStats() {
    const st = ensureLoaded().trafficStats || defaultTrafficStats();
    return {
      lifetimeRxBytes: st.lifetimeRxBytes,
      lifetimeTxBytes: st.lifetimeTxBytes,
      sessions: st.sessions.map((s) => ({ ...s })),
    };
  }

  function recordTrafficSession(rawEntry) {
    const entry = normalizeTrafficSession(rawEntry);
    if (!entry) return getTrafficStats();
    const state = ensureLoaded();
    if (!state.trafficStats) state.trafficStats = defaultTrafficStats();
    state.trafficStats.lifetimeRxBytes += entry.rxBytes;
    state.trafficStats.lifetimeTxBytes += entry.txBytes;
    state.trafficStats.sessions.unshift(entry);
    if (state.trafficStats.sessions.length > 100) {
      state.trafficStats.sessions = state.trafficStats.sessions.slice(0, 100);
    }
    persist();
    return getTrafficStats();
  }

  function clearTrafficStats() {
    const state = ensureLoaded();
    state.trafficStats = defaultTrafficStats();
    persist();
    return getTrafficStats();
  }

  return {
    listHosts,
    upsertHost,
    removeHost,
    getToken,
    saveToken,
    removeToken,
    getPrefs,
    updatePrefs,
    getLastEndpoint,
    saveLastEndpoint,
    getTrafficStats,
    recordTrafficSession,
    clearTrafficStats,
  };
}

module.exports = {
  hostTokenKey,
  endpointTokenKey,
  createViewerStore,
  normalizeLastEndpoint,
};

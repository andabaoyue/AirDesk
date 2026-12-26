import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const DEFAULT_STUN_URLS = [
  'stun:stun.miwifi.com:3478',
  'stun:stun.chat.bilibili.com:3478',
  'stun:stun.hitv.com:3478',
];
const PAIR_CODE_TTL_MS = 30 * 60 * 1000;
const TRUSTED_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 8;
const PROBE_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const PROBE_RATE_LIMIT_MAX = 20;
const MAX_PROBE_HOST_IDS = 16;
const MAX_IP_BUCKETS = 10000;
const MAX_HOST_REGISTRY = 10000;
const MAX_PENDING_VERIFIES_PER_ROOM = 4;
const VERIFY_TIMEOUT_MS = 10000;
const CHALLENGE_TIMEOUT_MS = 60000;
const HOST_ID_RE = /^[a-zA-Z0-9_-]{6,32}$/;
const MAX_AGENT_E2EE_CT_B64_CHARS = 96 * 1024;
const AGENT_E2EE_BURST_CAPACITY = 150;
const AGENT_E2EE_REFILL_PER_SEC = 120;
const CLOUDFLARE_TURN_API_BASE = 'https://rtc.live.cloudflare.com/v1/turn/keys';
const CLOUDFLARE_TURN_MIN_TTL_SEC = 300;
const CLOUDFLARE_TURN_MAX_TTL_SEC = 86400;
const CLOUDFLARE_TURN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const CLOUDFLARE_TURN_DEFAULT_TIMEOUT_MS = 3000;
const DOH_TURN_RESOLVE_TIMEOUT_MS = 1500;
const DOH_TURN_CACHE_TTL_MS = 10 * 60 * 1000;
const DOH_ENDPOINTS = Object.freeze([
  'https://223.5.5.5/resolve',
  'https://1.1.1.1/dns-query',
]);

export function isPublicIpv4Literal(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed)) return false;
  const parts = trimmed.split('.').map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT / Tailscale
  if (a === 169 && b === 254) return false; // Link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC1918
  if (a === 192 && b === 168) return false; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return false; // Fake-IP / Clash TUN / Benchmark
  if (a >= 224) return false; // Multicast / reserved
  return true;
}

function parseNonTlsIceUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  const m = /^(turn|stun):([^:/?\[\]\s]+)(:\d+)?(\?.*)?$/i.exec(trimmed);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const host = m[2].trim().toLowerCase();
  const portPart = m[3] || '';
  const queryPart = m[4] || '';
  if (!host || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  return { scheme, host, portPart, queryPart, raw: trimmed };
}

export function sanitizeOptionalMac(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(trimmed)) return '';
  const upper = trimmed.toUpperCase();
  if (upper === '00:00:00:00:00:00' || upper === 'FF:FF:FF:FF:FF:FF') return '';
  return upper;
}

export function normalizeEngineMode(raw) {
  return raw === 'mach' ? 'mach' : 'cruise';
}

export function normalizeVideoEncoders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    hevcHw: raw.hevcHw === true,
    av1Hw: raw.av1Hw === true,
    h264Hw: raw.h264Hw !== false,
  };
}

export function normalizeHostPlatform(raw) {
  if (raw === 'win32' || raw === 'darwin' || raw === 'linux') return raw;
  return null;
}

export function normalizeHostMachNative(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const vendorRaw = typeof raw.vendor === 'string' ? raw.vendor.trim().toLowerCase() : '';
  const vendor =
    vendorRaw === 'nvidia' || vendorRaw === 'amd' || vendorRaw === 'intel' || vendorRaw === 'software'
      ? vendorRaw
      : 'unknown';
  const captureApis = Array.isArray(raw.captureApis)
    ? raw.captureApis
        .filter((a) => a === 'dxgi_dd' || a === 'wgc')
        .filter((v, idx, arr) => arr.indexOf(v) === idx)
    : [];
  const maxFpsNum = Number(raw.maxFps);
  const maxFps =
    Number.isFinite(maxFpsNum) && maxFpsNum >= 30 && maxFpsNum <= 240 ? Math.round(maxFpsNum) : 60;
  const minBrNum = Number(raw.minBitrateKbps);
  const minBitrateKbps =
    Number.isFinite(minBrNum) && minBrNum >= 300 && minBrNum <= 10000 ? Math.round(minBrNum) : undefined;
  return {
    supported: raw.supported === true,
    vendor,
    captureApis,
    hevc444: raw.hevc444 === true,
    hevc10: raw.hevc10 === true,
    hevc420: raw.hevc420 === true,
    av1444: raw.av1444 === true,
    av1420: raw.av1420 === true,
    h264444: raw.h264444 === true,
    h264420: raw.h264420 === true,
    maxFps,
    ...(minBitrateKbps !== undefined ? { minBitrateKbps } : {}),
  };
}

export function parseOptionalRelayMaxBitrateKbps(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1000 || n > 200000) return null;
  return n;
}

export function expandIceServersWithResolvedIps(iceServers, resolvedIpMap = {}) {
  if (!Array.isArray(iceServers) || iceServers.length === 0) return [];
  const ipMap = resolvedIpMap && typeof resolvedIpMap === 'object' ? resolvedIpMap : {};
  return iceServers.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const rawUrls = Array.isArray(entry.urls)
      ? entry.urls.filter((u) => typeof u === 'string' && u.trim())
      : typeof entry.urls === 'string' && entry.urls.trim()
        ? [entry.urls.trim()]
        : [];
    if (rawUrls.length === 0) return entry;

    const expanded = [];
    const seen = new Set();
    const pushUnique = (u) => {
      if (!seen.has(u)) {
        seen.add(u);
        expanded.push(u);
      }
    };

    for (const u of rawUrls) {
      pushUnique(u);
      const parsed = parseNonTlsIceUrl(u);
      if (!parsed) continue;
      const candidates = Array.isArray(ipMap[parsed.host]) ? ipMap[parsed.host] : [];
      let added = 0;
      for (const ip of candidates) {
        if (isPublicIpv4Literal(ip)) {
          pushUnique(`${parsed.scheme}:${ip.trim()}${parsed.portPart}${parsed.queryPart}`);
          added += 1;
          if (added >= 2) break;
        }
      }
    }

    const next = { ...entry, urls: expanded.length === 1 ? expanded[0] : expanded };
    return next;
  });
}

async function resolvePublicIpv4ViaDoh(hostname, { timeoutMs = DOH_TURN_RESOLVE_TIMEOUT_MS, fetchFn = fetch } = {}) {
  const cleanHost = String(hostname || '').trim().toLowerCase();
  if (!cleanHost || !/^[a-z0-9.-]+$/.test(cleanHost)) return [];
  for (const base of DOH_ENDPOINTS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${base}?name=${encodeURIComponent(cleanHost)}&type=A`, {
        method: 'GET',
        headers: { Accept: 'application/dns-json' },
        signal: controller.signal,
      });
      if (!res || !res.ok) continue;
      const data = await res.json();
      const answers = Array.isArray(data && data.Answer) ? data.Answer : [];
      const ips = [];
      for (const ans of answers) {
        if (ans && ans.type === 1 && typeof ans.data === 'string' && isPublicIpv4Literal(ans.data)) {
          const cleanIp = ans.data.trim();
          if (!ips.includes(cleanIp)) ips.push(cleanIp);
          if (ips.length >= 2) break;
        }
      }
      if (ips.length > 0) return ips;
    } catch {
      // Try next DoH endpoint
    } finally {
      clearTimeout(timer);
    }
  }
  return [];
}

function normalizeSessionCapabilities(rawCaps, isEphemeral = false) {
  const rawAgentBridge = rawCaps && rawCaps.agentBridge;
  const agentBridge =
    !isEphemeral &&
    (rawAgentBridge === 'readonly' || rawAgentBridge === 'confirm' || rawAgentBridge === 'full')
      ? rawAgentBridge
      : 'off';
  return {
    fileTransfer:
      rawCaps && typeof rawCaps.fileTransfer === 'boolean' ? rawCaps.fileTransfer : !isEphemeral,
    clipboardSync:
      rawCaps && typeof rawCaps.clipboardSync === 'boolean' ? rawCaps.clipboardSync : !isEphemeral,
    agentBridge,
    agentWssFallback:
      !isEphemeral && agentBridge !== 'off' && Boolean(rawCaps && rawCaps.agentWssFallback),
  };
}

function consumeAgentE2eeToken(room, direction) {
  if (!room.agentE2eeBuckets) {
    room.agentE2eeBuckets = {};
  }
  const nowMs = Date.now();
  let bucket = room.agentE2eeBuckets[direction];
  if (!bucket) {
    bucket = { tokens: AGENT_E2EE_BURST_CAPACITY, lastMs: nowMs };
    room.agentE2eeBuckets[direction] = bucket;
  } else {
    const elapsedSec = Math.max(0, (nowMs - bucket.lastMs) / 1000);
    bucket.tokens = Math.min(
      AGENT_E2EE_BURST_CAPACITY,
      bucket.tokens + elapsedSec * AGENT_E2EE_REFILL_PER_SEC
    );
    bucket.lastMs = nowMs;
  }
  if (bucket.tokens < 1) {
    return false;
  }
  bucket.tokens -= 1;
  return true;
}

function safeEqualStrings(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ha = crypto.createHash('sha256').update(sa).digest();
  const hb = crypto.createHash('sha256').update(sb).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function splitCsv(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseIntSafe(val, fallback) {
  const n = Number.parseInt(String(val || ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function buildIceServersFromConfig(cfg = {}) {
  const stunUrls = splitCsv(cfg.stunUrls);
  const turnUrls = splitCsv(cfg.turnUrls);
  const turnSecret = String(cfg.turnSecret || '').trim();
  const turnUsername = String(cfg.turnUsername || '').trim();
  const turnCredential = String(cfg.turnCredential || '').trim();
  const turnTtlSec = parseIntSafe(cfg.turnTtlSec, 86400);

  const servers = [];
  const effectiveStuns = stunUrls.length > 0 ? stunUrls : DEFAULT_STUN_URLS;
  for (const u of effectiveStuns) {
    servers.push({ urls: u });
  }

  if (turnUrls.length > 0) {
    if (turnSecret) {
      const expiry = Math.floor(Date.now() / 1000) + turnTtlSec;
      const username = `${expiry}:airdesk`;
      const hmac = crypto.createHmac('sha1', turnSecret);
      hmac.update(username);
      const credential = hmac.digest('base64');
      servers.push({
        urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls,
        username,
        credential,
      });
    } else if (turnUsername && turnCredential) {
      servers.push({
        urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls,
        username: turnUsername,
        credential: turnCredential,
      });
    }
  }
  return servers;
}

function clampIntSafe(val, min, max, fallback) {
  const n = Number.parseInt(String(val === undefined || val === null ? '' : val), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeCloudflareIceServers(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const rawList = Array.isArray(payload.iceServers)
    ? payload.iceServers
    : payload.iceServers && typeof payload.iceServers === 'object'
      ? [payload.iceServers]
      : [];
  const normalized = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rawUrls = Array.isArray(item.urls)
      ? item.urls.filter((u) => typeof u === 'string' && u.trim())
      : typeof item.urls === 'string' && item.urls.trim()
        ? [item.urls.trim()]
        : [];
    if (rawUrls.length === 0) continue;
    const entry = {
      urls: rawUrls.length === 1 ? rawUrls[0] : rawUrls,
    };
    if (typeof item.username === 'string' && item.username) {
      entry.username = item.username;
    }
    if (typeof item.credential === 'string' && item.credential) {
      entry.credential = item.credential;
    }
    normalized.push(entry);
  }
  return normalized;
}

function getTurnProviderFromConfig(cfg = {}) {
  if (cfg.cloudflareTurnKeyId && cfg.cloudflareTurnApiToken) {
    return 'cloudflare';
  }
  const turnUrls = splitCsv(cfg.turnUrls);
  if (turnUrls.length > 0 && cfg.turnSecret) {
    return 'coturn';
  }
  if (turnUrls.length > 0 && cfg.turnUsername && cfg.turnCredential) {
    return 'static';
  }
  return 'none';
}

function sendWs(ws, obj) {
  if (!ws || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch {
    // Ignore transient closed socket write
  }
}

export function createRelayServer(options = {}) {
  const gracePeriodMs = parseIntSafe(options.gracePeriodMs, 20000);
  const probeRateLimitMax = parseIntSafe(options.probeRateLimitMax, PROBE_RATE_LIMIT_MAX);
  const probeRateLimitWindowMs = parseIntSafe(
    options.probeRateLimitWindowMs,
    PROBE_RATE_LIMIT_WINDOW_MS
  );
  const accessKey = String(
    options.accessKey !== undefined ? options.accessKey : (process.env.RELAY_ACCESS_KEY || '')
  ).trim();
  const trustProxy = Boolean(
    options.trustProxy !== undefined
      ? options.trustProxy
      : (process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true')
  );
  const trustProxyHops = Math.max(
    1,
    parseIntSafe(
      options.trustProxyHops !== undefined ? options.trustProxyHops : process.env.TRUST_PROXY_HOPS,
      1
    )
  );
  const offlineHostTtlMs = Math.max(
    1000,
    parseIntSafe(
      options.offlineHostTtlMs !== undefined ? options.offlineHostTtlMs : process.env.OFFLINE_HOST_TTL_MS,
      30 * 60 * 1000
    )
  );
  const maxHostRegistry = Math.max(
    1,
    parseIntSafe(
      options.maxHostRegistry !== undefined ? options.maxHostRegistry : process.env.MAX_HOST_REGISTRY,
      MAX_HOST_REGISTRY
    )
  );
  const iceRateLimitMax = Math.max(
    1,
    parseIntSafe(
      options.iceRateLimitMax !== undefined ? options.iceRateLimitMax : process.env.ICE_RATE_LIMIT_MAX,
      30
    )
  );
  const maxWsPerIp = Math.max(
    1,
    parseIntSafe(
      options.maxWsPerIp !== undefined ? options.maxWsPerIp : process.env.MAX_WS_PER_IP,
      64
    )
  );
  const relayMaxBitrateKbps = parseOptionalRelayMaxBitrateKbps(
    options.relayMaxBitrateKbps !== undefined
      ? options.relayMaxBitrateKbps
      : process.env.RELAY_MAX_BITRATE_KBPS
  );
  const iceConfig = {
    stunUrls: options.stunUrls !== undefined ? options.stunUrls : (process.env.STUN_URLS || ''),
    turnUrls: options.turnUrls !== undefined ? options.turnUrls : (process.env.TURN_URLS || ''),
    turnSecret: options.turnSecret !== undefined ? options.turnSecret : (process.env.TURN_SECRET || ''),
    turnUsername: options.turnUsername !== undefined ? options.turnUsername : (process.env.TURN_USERNAME || ''),
    turnCredential: options.turnCredential !== undefined ? options.turnCredential : (process.env.TURN_CREDENTIAL || ''),
    turnTtlSec: options.turnTtlSec !== undefined ? options.turnTtlSec : (process.env.TURN_TTL_SEC || 86400),
    cloudflareTurnKeyId: String(
      options.cloudflareTurnKeyId !== undefined
        ? options.cloudflareTurnKeyId
        : (process.env.CLOUDFLARE_TURN_KEY_ID || '')
    ).trim(),
    cloudflareTurnApiToken: String(
      options.cloudflareTurnApiToken !== undefined
        ? options.cloudflareTurnApiToken
        : (process.env.CLOUDFLARE_TURN_API_TOKEN || '')
    ).trim(),
    cloudflareTurnTtlSec: clampIntSafe(
      options.cloudflareTurnTtlSec !== undefined
        ? options.cloudflareTurnTtlSec
        : (process.env.CLOUDFLARE_TURN_TTL_SEC || CLOUDFLARE_TURN_MAX_TTL_SEC),
      CLOUDFLARE_TURN_MIN_TTL_SEC,
      CLOUDFLARE_TURN_MAX_TTL_SEC,
      CLOUDFLARE_TURN_MAX_TTL_SEC
    ),
    cloudflareTurnEndpoint: String(
      options.cloudflareTurnEndpoint !== undefined
        ? options.cloudflareTurnEndpoint
        : (process.env.CLOUDFLARE_TURN_ENDPOINT || '')
    ).trim(),
    cloudflareTurnTimeoutMs: parseIntSafe(
      options.cloudflareTurnTimeoutMs !== undefined
        ? options.cloudflareTurnTimeoutMs
        : (process.env.CLOUDFLARE_TURN_TIMEOUT_MS || CLOUDFLARE_TURN_DEFAULT_TIMEOUT_MS),
      CLOUDFLARE_TURN_DEFAULT_TIMEOUT_MS
    ),
  };

  const startedAt = Date.now();
  const roomsByCode = new Map();
  const roomsByHostId = new Map();
  const socketRoom = new Map();
  const wsPendingChallenge = new WeakMap();
  const ipAttemptBuckets = new Map();
  const probeIpBuckets = new Map();
  const iceIpBuckets = new Map();
  const iceFailBuckets = new Map();
  const wsCountByIp = new Map();
  let cfTurnCache = null; // { iceServers: Array, expiresAtMs: number }
  let cfTurnInFlight = null;
  const dohHostCache = new Map(); // hostname -> { ips: string[], expiresAtMs: number }
  const dohHostInFlight = new Map(); // hostname -> Promise<string[]>
  const enableDohTurnResolution = options.enableDohTurnResolution !== false;
  const customTurnHostResolver =
    typeof options.resolveTurnHostIps === 'function' ? options.resolveTurnHostIps : null;

  async function resolveTurnHostnames(servers) {
    if (!enableDohTurnResolution || !Array.isArray(servers) || servers.length === 0) {
      return servers;
    }
    const hostsToResolve = new Set();
    for (const entry of servers) {
      if (!entry || typeof entry !== 'object') continue;
      const urls = Array.isArray(entry.urls) ? entry.urls : typeof entry.urls === 'string' ? [entry.urls] : [];
      for (const u of urls) {
        const parsed = parseNonTlsIceUrl(u);
        if (parsed && parsed.scheme === 'turn') {
          hostsToResolve.add(parsed.host);
        }
      }
    }
    if (hostsToResolve.size === 0) return servers;

    const nowMs = Date.now();
    const resolvedMap = {};
    await Promise.all(
      Array.from(hostsToResolve).map(async (host) => {
        const cached = dohHostCache.get(host);
        if (cached && nowMs < cached.expiresAtMs) {
          resolvedMap[host] = cached.ips;
          return;
        }
        let inFlight = dohHostInFlight.get(host);
        if (!inFlight) {
          inFlight = (async () => {
            try {
              const ips = customTurnHostResolver
                ? await customTurnHostResolver(host)
                : await resolvePublicIpv4ViaDoh(host);
              const safeIps = Array.isArray(ips) ? ips.filter((ip) => isPublicIpv4Literal(ip)).slice(0, 2) : [];
              dohHostCache.set(host, {
                ips: safeIps,
                expiresAtMs: Date.now() + (safeIps.length > 0 ? DOH_TURN_CACHE_TTL_MS : 30000),
              });
              return safeIps;
            } catch {
              return [];
            } finally {
              dohHostInFlight.delete(host);
            }
          })();
          dohHostInFlight.set(host, inFlight);
        }
        resolvedMap[host] = await inFlight;
      })
    );
    return expandIceServersWithResolvedIps(servers, resolvedMap);
  }

  function isCloudflareTurnEnabled() {
    return Boolean(iceConfig.cloudflareTurnKeyId && iceConfig.cloudflareTurnApiToken);
  }

  function getTurnProvider() {
    return getTurnProviderFromConfig(iceConfig);
  }

  async function fetchCloudflareIceServers() {
    if (!isCloudflareTurnEnabled()) return [];
    const nowMs = Date.now();
    const refreshMarginMs = Math.min(
      CLOUDFLARE_TURN_REFRESH_MARGIN_MS,
      Math.floor((iceConfig.cloudflareTurnTtlSec * 1000) / 4)
    );
    if (cfTurnCache && nowMs < cfTurnCache.expiresAtMs - refreshMarginMs) {
      return cfTurnCache.iceServers;
    }
    if (cfTurnInFlight) {
      return cfTurnInFlight;
    }
    cfTurnInFlight = (async () => {
      const endpoint =
        iceConfig.cloudflareTurnEndpoint ||
        `${CLOUDFLARE_TURN_API_BASE}/${encodeURIComponent(iceConfig.cloudflareTurnKeyId)}/credentials/generate-ice-servers`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), iceConfig.cloudflareTurnTimeoutMs);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${iceConfig.cloudflareTurnApiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: iceConfig.cloudflareTurnTtlSec }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        const parsed = normalizeCloudflareIceServers(data);
        if (parsed.length === 0) {
          throw new Error('empty iceServers');
        }
        cfTurnCache = {
          iceServers: parsed,
          expiresAtMs: Date.now() + iceConfig.cloudflareTurnTtlSec * 1000,
        };
        return parsed;
      } catch (err) {
        console.warn(
          '[airdesk-relay-server] Cloudflare TURN credential fetch failed, falling back:',
          err && err.name === 'AbortError' ? 'timeout' : err && err.message ? err.message : 'unknown'
        );
        if (cfTurnCache && Date.now() < cfTurnCache.expiresAtMs) {
          return cfTurnCache.iceServers;
        }
        return [];
      } finally {
        clearTimeout(timer);
        cfTurnInFlight = null;
      }
    })();
    return cfTurnInFlight;
  }

  function getIceServers() {
    const base = buildIceServersFromConfig(iceConfig);
    const merged =
      isCloudflareTurnEnabled() && cfTurnCache && Date.now() < cfTurnCache.expiresAtMs
        ? [...base, ...cfTurnCache.iceServers]
        : base;
    if (!enableDohTurnResolution || dohHostCache.size === 0) return merged;
    const cachedMap = {};
    const nowMs = Date.now();
    for (const [host, entry] of dohHostCache.entries()) {
      if (entry && nowMs < entry.expiresAtMs && entry.ips.length > 0) {
        cachedMap[host] = entry.ips;
      }
    }
    return expandIceServersWithResolvedIps(merged, cachedMap);
  }

  async function getIceServersAsync() {
    const base = buildIceServersFromConfig(iceConfig);
    let combined = base;
    if (isCloudflareTurnEnabled()) {
      const cfServers = await fetchCloudflareIceServers();
      if (cfServers && cfServers.length > 0) {
        combined = [...base, ...cfServers];
      }
    }
    return resolveTurnHostnames(combined);
  }

  if (isCloudflareTurnEnabled() && options.warmupCloudflareTurn !== false) {
    getIceServersAsync().catch(() => {});
  }

  function clearHostGraceTimer(room) {
    if (room && room.hostGraceTimer) {
      clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = null;
    }
  }

  function clearClientGraceTimer(room) {
    if (room && room.clientGraceTimer) {
      clearTimeout(room.clientGraceTimer);
      room.clientGraceTimer = null;
    }
  }

  function detachPendingClose(pending) {
    if (pending && pending.ws && typeof pending.onClose === 'function') {
      try {
        pending.ws.off('close', pending.onClose);
      } catch {}
      pending.onClose = null;
    }
  }

  function extractClientIp(req) {
    const socketIp = String((req && req.socket && req.socket.remoteAddress) || 'WAN').trim();
    if (trustProxy && req && req.headers) {
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) {
        const parts = xff
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean);
        if (parts.length > 0) {
          // Security (B3-7): count hops from the right so client-spoofed leftmost IPs cannot bypass rate limits.
          const idx = Math.max(0, parts.length - trustProxyHops);
          return parts[idx].replace(/^::ffff:/, '');
        }
      }
    }
    return socketIp.replace(/^::ffff:/, '');
  }

  function checkAndRecordIceIp(ip) {
    const now = Date.now();
    let bucket = iceIpBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
      if (!bucket && iceIpBuckets.size >= MAX_IP_BUCKETS) {
        const oldestKey = iceIpBuckets.keys().next().value;
        if (oldestKey !== undefined) iceIpBuckets.delete(oldestKey);
      }
      bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
      iceIpBuckets.set(ip, bucket);
    }
    bucket.count += 1;
    return bucket.count > iceRateLimitMax;
  }

  function isIceAuthRateLimited(ip) {
    const now = Date.now();
    const bucket = iceFailBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) return false;
    return bucket.count >= RATE_LIMIT_MAX_ATTEMPTS;
  }

  function recordIceAuthFailure(ip) {
    const now = Date.now();
    let bucket = iceFailBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
      if (!bucket && iceFailBuckets.size >= MAX_IP_BUCKETS) {
        const oldestKey = iceFailBuckets.keys().next().value;
        if (oldestKey !== undefined) iceFailBuckets.delete(oldestKey);
      }
      bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
      iceFailBuckets.set(ip, bucket);
    }
    bucket.count += 1;
    return bucket.count > RATE_LIMIT_MAX_ATTEMPTS;
  }

  function cleanupHostRoom(room, reason) {
    if (!room) return;
    clearHostGraceTimer(room);
    clearClientGraceTimer(room);
    room.hostWs = null;
    if (!room.offlineSince) room.offlineSince = Date.now();
    if (room.code) roomsByCode.delete(room.code);
    if (room.activeClientWs) {
      const activeWs = room.activeClientWs;
      room.activeClientWs = null;
      room.activeSessionToken = null;
      room.activeSessionEphemeral = false;
      socketRoom.delete(activeWs);
      sendWs(activeWs, { type: 'session:closed', reason });
    }
    if (room.pendingClientWs) {
      const pendingWs = room.pendingClientWs;
      room.pendingClientWs = null;
      room.pendingClientMeta = null;
      socketRoom.delete(pendingWs);
      sendWs(pendingWs, { type: 'session:closed', reason });
    }
    if (room.pendingVerifies && room.pendingVerifies.size > 0) {
      for (const pending of room.pendingVerifies.values()) {
        detachPendingClose(pending);
        if (pending.ws && pending.ws.readyState === 1) {
          sendWs(pending.ws, {
            type: 'error',
            code: 'HOST_OFFLINE',
            retryable: true,
            message: '目标电脑正在重新上线，请稍后重试',
          });
        }
      }
      room.pendingVerifies.clear();
    }
    if (room.pendingChallenges && room.pendingChallenges.size > 0) {
      for (const pending of room.pendingChallenges.values()) {
        detachPendingClose(pending);
        if (pending.ws) wsPendingChallenge.delete(pending.ws);
        if (pending.ws && pending.ws.readyState === 1) {
          sendWs(pending.ws, {
            type: 'error',
            code: 'HOST_OFFLINE',
            retryable: true,
            message: '目标电脑正在重新上线，请稍后重试',
          });
        }
      }
      room.pendingChallenges.clear();
    }
  }

  function finalizeHostDisconnect(room, reason) {
    clearHostGraceTimer(room);
    if (room.hostWs && room.hostWs.readyState === 1) return;
    room.offlineSince = Date.now();
    cleanupHostRoom(room, reason);
  }

  function finalizeClientDisconnect(room, reason) {
    clearClientGraceTimer(room);
    if (room.activeClientWs && room.activeClientWs.readyState === 1) return;
    room.activeClientWs = null;
    room.activeSessionToken = null;
    room.activeSessionEphemeral = false;
    if (room.hostWs && room.hostWs.readyState === 1) {
      sendWs(room.hostWs, { type: 'host:client_disconnected', reason });
    }
  }

  function hasTurnConfigured() {
    return getTurnProvider() !== 'none';
  }

  function genCode() {
    for (let i = 0; i < 16; i += 1) {
      const code = String(crypto.randomInt(100000, 1000000));
      if (!roomsByCode.has(code)) return code;
    }
    return String(crypto.randomInt(100000, 1000000));
  }

  function rotateCode(room, reason) {
    roomsByCode.delete(room.code);
    room.code = genCode();
    room.expiresAt = Date.now() + PAIR_CODE_TTL_MS;
    room.failedAttempts = 0;
    roomsByCode.set(room.code, room);
    sendWs(room.hostWs, {
      type: 'host:code_rotated',
      code: room.code,
      expiresAt: room.expiresAt,
      reason,
    });
  }

  function checkAndRecordIpFailure(ip) {
    const now = Date.now();
    let bucket = ipAttemptBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
      if (!bucket && ipAttemptBuckets.size >= MAX_IP_BUCKETS) {
        const oldestKey = ipAttemptBuckets.keys().next().value;
        if (oldestKey !== undefined) ipAttemptBuckets.delete(oldestKey);
      }
      bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
      ipAttemptBuckets.set(ip, bucket);
    }
    bucket.count += 1;
    return bucket.count > RATE_LIMIT_MAX_ATTEMPTS;
  }

  function isIpRateLimited(ip) {
    const now = Date.now();
    const bucket = ipAttemptBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) return false;
    return bucket.count >= RATE_LIMIT_MAX_ATTEMPTS;
  }

  function checkAndRecordProbeIp(ip) {
    const now = Date.now();
    let bucket = probeIpBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
      if (!bucket && probeIpBuckets.size >= MAX_IP_BUCKETS) {
        const oldestKey = probeIpBuckets.keys().next().value;
        if (oldestKey !== undefined) probeIpBuckets.delete(oldestKey);
      }
      bucket = { count: 0, resetAt: now + probeRateLimitWindowMs };
      probeIpBuckets.set(ip, bucket);
    }
    bucket.count += 1;
    return bucket.count > probeRateLimitMax;
  }

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'X-AirDesk-Access-Key, Content-Type',
      });
      res.end();
      return;
    }

    if (urlPath === '/health') {
      const configuredStuns = splitCsv(iceConfig.stunUrls);
      const stunCount = configuredStuns.length > 0 ? configuredStuns.length : DEFAULT_STUN_URLS.length;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'airdesk-relay-server',
          version: '1.0.0',
          protocolVersion: 2,
          rooms: roomsByCode.size,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          stunCount,
          hasTurn: hasTurnConfigured(),
          turnProvider: getTurnProvider(),
          requiresAccessKey: Boolean(accessKey),
        })
      );
      return;
    }

    if (urlPath === '/api/ice') {
      const corsHeaders = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      };
      const reqIp = extractClientIp(req);
      if (isIceAuthRateLimited(reqIp) || checkAndRecordIceIp(reqIp)) {
        res.writeHead(429, corsHeaders);
        res.end(JSON.stringify({ ok: false, error: 'Too Many Requests: /api/ice rate limit exceeded' }));
        return;
      }
      if (accessKey) {
        const reqKey = String(req.headers['x-airdesk-access-key'] || '').trim();
        if (!safeEqualStrings(reqKey, accessKey)) {
          recordIceAuthFailure(reqIp);
          res.writeHead(401, corsHeaders);
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized: valid X-AirDesk-Access-Key header required' }));
          return;
        }
      }
      const iceServers = await getIceServersAsync();
      res.writeHead(200, corsHeaders);
      res.end(
        JSON.stringify({
          ok: true,
          iceServers,
          hasTurn: hasTurnConfigured(),
          turnProvider: getTurnProvider(),
        })
      );
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>AirDesk Public Signaling Relay</title>' +
        '<style>body{margin:0;background:#0B0F14;color:#E2E8F0;font-family:system-ui,sans-serif;padding:28px;line-height:1.6;}' +
        '.card{max-width:640px;margin:0 auto;background:#131922;border:1px solid #1E293B;border-radius:14px;padding:22px;}' +
        'code{background:#0B0F14;padding:2px 7px;border-radius:6px;color:#60A5FA;}</style></head><body>' +
        '<div class="card"><h2 style="margin-top:0;">AirDesk 公网信令服务运行中</h2>' +
        '<p>WebSocket 信令路径：<code>/ws/signaling</code> · 健康检查：<code>/health</code> · ICE 接口：<code>/api/ice</code></p>' +
        '<p>请在电脑端选择「<b>自定义远程 WSS 信令</b>」填入本服务 HTTPS 地址，然后在 AirDesk Android 端「<b>公网中继远程连接</b>」输入同地址与 6 位配对码即可跨网操控。</p>' +
        '</div></body></html>'
    );
  });

  const wss = new WebSocketServer({ server, path: '/ws/signaling', maxPayload: 256 * 1024 });
  wss.on('error', (err) => {
    // Prevent synchronous uncaughtException when server.listen() hits EADDRINUSE;
    // server's own error listener handles bind failures cleanly.
    if (server.listening) {
      console.warn('[AirDesk Relay WSS] Non-fatal error:', err && err.message ? err.message : err);
    }
  });

  const maintenanceTimer = setInterval(() => {
    const now = Date.now();
    for (const room of new Set(roomsByCode.values())) {
      if (room.hostWs && room.hostWs.readyState === 1 && !room.activeClientWs && !room.pendingClientWs && now >= room.expiresAt) {
        rotateCode(room, 'ttl_expired');
      }
      if (room.pendingVerifies && room.pendingVerifies.size > 0) {
        for (const [verifyId, pending] of room.pendingVerifies.entries()) {
          if (now - pending.createdAt > VERIFY_TIMEOUT_MS) {
            room.pendingVerifies.delete(verifyId);
            detachPendingClose(pending);
            if (pending.ws && pending.ws.readyState === 1) {
              sendWs(pending.ws, {
                type: 'error',
                code: 'HOST_OFFLINE',
                retryable: true,
                message: '电脑端验证超时，请稍后重试',
              });
            }
          }
        }
      }
      if (room.pendingChallenges && room.pendingChallenges.size > 0) {
        for (const [cid, pending] of room.pendingChallenges.entries()) {
          if (now - pending.createdAt > CHALLENGE_TIMEOUT_MS) {
            room.pendingChallenges.delete(cid);
            detachPendingClose(pending);
            if (pending.ws) wsPendingChallenge.delete(pending.ws);
            if (pending.ws && pending.ws.readyState === 1) {
              sendWs(pending.ws, {
                type: 'error',
                code: 'CHALLENGE_EXPIRED',
                message: '密码验证超时，请重试',
              });
            }
          }
        }
      }
      if (room.trustedTokens && room.trustedTokens.size > 0) {
        for (const [tok, rec] of room.trustedTokens.entries()) {
          if (!rec || rec.expiresAt <= now) {
            room.trustedTokens.delete(tok);
          }
        }
      }
    }
    for (const [hid, room] of roomsByHostId.entries()) {
      const isOnline = Boolean(room.hostWs && room.hostWs.readyState === 1);
      if (!isOnline && room.offlineSince && now - room.offlineSince > offlineHostTtlMs) {
        roomsByHostId.delete(hid);
        continue;
      }
      if (room.trustedTokens && room.trustedTokens.size > 0) {
        for (const [tok, rec] of room.trustedTokens.entries()) {
          if (!rec || rec.expiresAt <= now) {
            room.trustedTokens.delete(tok);
          }
        }
      }
    }
    for (const [ip, bucket] of ipAttemptBuckets.entries()) {
      if (now > bucket.resetAt) ipAttemptBuckets.delete(ip);
    }
    for (const [ip, bucket] of probeIpBuckets.entries()) {
      if (now > bucket.resetAt) probeIpBuckets.delete(ip);
    }
    for (const [ip, bucket] of iceIpBuckets.entries()) {
      if (now > bucket.resetAt) iceIpBuckets.delete(ip);
    }
    for (const [ip, bucket] of iceFailBuckets.entries()) {
      if (now > bucket.resetAt) iceFailBuckets.delete(ip);
    }
  }, 5000);

  wss.on('connection', (ws, req) => {
    const maskedIp = extractClientIp(req);
    const curWsCount = (wsCountByIp.get(maskedIp) || 0) + 1;
    if (curWsCount > maxWsPerIp) {
      sendWs(ws, { type: 'error', code: 'TOO_MANY_CONNECTIONS', message: '并发连接数超出限制，请稍后再试' });
      try {
        ws.close(4029, 'too many connections');
      } catch {}
      return;
    }
    wsCountByIp.set(maskedIp, curWsCount);
    ws._trackedIp = maskedIp;

    ws.isAlive = true;
    ws.lastActivityAt = Date.now();
    ws.on('pong', () => {
      ws.isAlive = true;
      ws.lastActivityAt = Date.now();
    });

    ws.on('message', async (raw) => {
      ws.isAlive = true;
      ws.lastActivityAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'ws:ping') {
        ws.isAlive = true;
        sendWs(ws, { type: 'ws:pong', ts: msg.ts });
        return;
      }

      if (msg.type === 'client:probe_hosts') {
        if (checkAndRecordProbeIp(maskedIp)) {
          sendWs(ws, {
            type: 'error',
            code: 'PROBE_RATE_LIMITED',
            retryable: true,
            message: '探活请求过于频繁，请稍后再试',
          });
          return;
        }
        const rawIds = Array.isArray(msg.hostIds) ? msg.hostIds : [];
        const uniqueIds = [];
        const seen = new Set();
        for (const item of rawIds) {
          if (typeof item !== 'string') continue;
          const id = item.trim();
          if (!HOST_ID_RE.test(id) || seen.has(id)) continue;
          seen.add(id);
          uniqueIds.push(id);
          if (uniqueIds.length >= MAX_PROBE_HOST_IDS) break;
        }
        const hosts = {};
        for (const id of uniqueIds) {
          const room = roomsByHostId.get(id);
          const online = Boolean(room && room.hostWs && room.hostWs.readyState === 1);
          const busy = online && Boolean(room.activeClientWs && room.activeClientWs.readyState === 1);
          hosts[id] = { online, busy };
        }
        sendWs(ws, { type: 'client:hosts_status', hosts });
        return;
      }

      if (msg.type === 'host:create') {
        if (isIpRateLimited(maskedIp)) {
          sendWs(ws, { type: 'error', message: '尝试次数过多，请 1 分钟后再试' });
          try {
            ws.close(4029, 'rate limited');
          } catch {}
          return;
        }
        if (accessKey && !safeEqualStrings(String(msg.accessKey || '').trim(), accessKey)) {
          checkAndRecordIpFailure(maskedIp);
          sendWs(ws, { type: 'error', message: '中继访问密钥错误，请联系服务器管理员确认 RELAY_ACCESS_KEY' });
          try {
            ws.close(4003, 'invalid access key');
          } catch {}
          return;
        }
        // Security (B3-2): a socket bound as client MUST NOT invoke host:create or mutate victim rooms.
        const initialPrevMeta = socketRoom.get(ws);
        if (initialPrevMeta && initialPrevMeta.role !== 'host') {
          sendWs(ws, { type: 'error', message: 'Forbidden: client socket cannot register as host' });
          try {
            ws.close(4003, 'forbidden role transition');
          } catch {}
          return;
        }
        const hostId = typeof msg.hostId === 'string' ? msg.hostId.trim() : '';
        const hostSecret = typeof msg.hostSecret === 'string' ? msg.hostSecret.trim() : '';
        const protoVersion = Number(msg.protoVersion) >= 2 ? 2 : 1;

        if (hostId) {
          if (!HOST_ID_RE.test(hostId) || hostSecret.length < 16) {
            checkAndRecordIpFailure(maskedIp);
            sendWs(ws, { type: 'error', message: '无效的 hostId 或 hostSecret 格式' });
            try {
              ws.close(4003, 'invalid host identity');
            } catch {}
            return;
          }
          const existing = roomsByHostId.get(hostId);
          if (existing) {
            if (!safeEqualStrings(existing.hostSecret, hostSecret)) {
              checkAndRecordIpFailure(maskedIp);
              sendWs(ws, { type: 'error', message: '主机身份密钥校验失败，拒绝认领该 hostId' });
              try {
                ws.close(4003, 'invalid host secret');
              } catch {}
              return;
            }
            clearHostGraceTimer(existing);
            existing.offlineSince = 0;
            const prevMeta = socketRoom.get(ws);
            if (prevMeta && prevMeta.role === 'host' && prevMeta.room && prevMeta.room !== existing) {
              cleanupHostRoom(prevMeta.room, '电脑端正在重新上线');
              socketRoom.delete(ws);
            }
            if (existing.code) roomsByCode.delete(existing.code);
            if (existing.hostWs && existing.hostWs !== ws) {
              const oldHostWs = existing.hostWs;
              existing.hostWs = null;
              socketRoom.delete(oldHostWs);
              try {
                oldHostWs.close(4000, 'reclaimed');
              } catch {}
            }
            if (existing.pendingClientWs) {
              const oldPending = existing.pendingClientWs;
              existing.pendingClientWs = null;
              existing.pendingClientMeta = null;
              socketRoom.delete(oldPending);
              sendWs(oldPending, { type: 'session:closed', reason: '电脑端正在重新上线' });
            }
            if (existing.pendingVerifies) {
              for (const pending of existing.pendingVerifies.values()) {
                detachPendingClose(pending);
                if (pending.ws && pending.ws.readyState === 1) {
                  sendWs(pending.ws, {
                    type: 'error',
                    code: 'HOST_OFFLINE',
                    retryable: true,
                    message: '目标电脑正在重新上线，请稍后重试',
                  });
                }
              }
              existing.pendingVerifies.clear();
            }
            if (existing.pendingChallenges) {
              for (const pending of existing.pendingChallenges.values()) {
                detachPendingClose(pending);
                if (pending.ws) wsPendingChallenge.delete(pending.ws);
                if (pending.ws && pending.ws.readyState === 1) {
                  sendWs(pending.ws, {
                    type: 'error',
                    code: 'HOST_OFFLINE',
                    retryable: true,
                    message: '目标电脑正在重新上线，请稍后重试',
                  });
                }
              }
              existing.pendingChallenges.clear();
            }

            if (msg.resumeIfActive === true && existing.activeClientWs && existing.activeClientWs.readyState === 1) {
              const resumedCode = genCode();
              existing.code = resumedCode;
              existing.expiresAt = Date.now() + PAIR_CODE_TTL_MS;
              existing.hostWs = ws;
              existing.protoVersion = Math.max(2, protoVersion);
              existing.hostLabel = String(msg.hostLabel || existing.hostLabel || 'AirDesk Desktop').slice(0, 64);
              existing.audioEnabled = Boolean(msg.audioEnabled);
              if (msg.capabilities && typeof msg.capabilities === 'object') {
                existing.hostCapabilities = normalizeSessionCapabilities(msg.capabilities, false);
              }
              const resumedEncoders = normalizeVideoEncoders(msg.hostVideoEncoders);
              if (resumedEncoders) {
                existing.hostVideoEncoders = resumedEncoders;
              }
              const resumedPlatform = normalizeHostPlatform(msg.hostPlatform);
              if (resumedPlatform) {
                existing.hostPlatform = resumedPlatform;
              }
              const resumedMachNative = normalizeHostMachNative(msg.hostMachNative);
              if (resumedMachNative) {
                existing.hostMachNative = resumedMachNative;
              }
              existing.failedAttempts = 0;
              roomsByCode.set(resumedCode, existing);
              roomsByHostId.delete(hostId);
              roomsByHostId.set(hostId, existing);
              socketRoom.set(ws, { room: existing, role: 'host' });
              sendWs(existing.activeClientWs, { type: 'session:signaling_resumed', role: 'host' });
              const iceServers = await getIceServersAsync();
              if (ws.readyState !== 1) return;
              sendWs(ws, {
                type: 'host:created',
                code: resumedCode,
                expiresAt: existing.expiresAt,
                iceServers,
                hostId,
                protoVersion: existing.protoVersion,
                resumedActiveClient: true,
                ...(relayMaxBitrateKbps !== null ? { relayMaxBitrateKbps } : {}),
              });
              return;
            }

            clearClientGraceTimer(existing);
            if (existing.activeClientWs) {
              const oldClient = existing.activeClientWs;
              existing.activeClientWs = null;
              socketRoom.delete(oldClient);
              sendWs(oldClient, { type: 'session:closed', reason: '电脑端正在重新上线' });
            }
          } else if (roomsByHostId.size >= maxHostRegistry) {
            // Security (B3-7): only evict offline rooms (or the room this host socket is abandoning); never evict another online host.
            const abandoningRoom = initialPrevMeta && initialPrevMeta.role === 'host' ? initialPrevMeta.room : null;
            let evictKey = null;
            for (const [k, r] of roomsByHostId.entries()) {
              if (!r.hostWs || r.hostWs.readyState !== 1 || (abandoningRoom && r === abandoningRoom)) {
                evictKey = k;
                break;
              }
            }
            if (evictKey !== null) {
              roomsByHostId.delete(evictKey);
            } else {
              sendWs(ws, {
                type: 'error',
                code: 'REGISTRY_FULL',
                retryable: true,
                message: '中继服务器在线主机数已达上限，请稍后再试',
              });
              try {
                ws.close(4029, 'registry full');
              } catch {}
              return;
            }
          }
        }

        const prevMeta = socketRoom.get(ws);
        if (prevMeta && prevMeta.role === 'host' && prevMeta.room) {
          cleanupHostRoom(prevMeta.room, '电脑端正在重新上线');
          socketRoom.delete(ws);
        }
        const code = genCode();
        const room = {
          code,
          expiresAt: Date.now() + PAIR_CODE_TTL_MS,
          hostWs: ws,
          hostId: hostId || null,
          hostSecret: hostId ? hostSecret : null,
          protoVersion: hostId ? Math.max(2, protoVersion) : 1,
          hostLabel: String(msg.hostLabel || 'AirDesk Desktop').slice(0, 64),
          audioEnabled: Boolean(msg.audioEnabled),
          hostCapabilities:
            msg.capabilities && typeof msg.capabilities === 'object'
              ? normalizeSessionCapabilities(msg.capabilities, false)
              : null,
          hostVideoEncoders: normalizeVideoEncoders(msg.hostVideoEncoders),
          hostPlatform: normalizeHostPlatform(msg.hostPlatform),
          hostMachNative: normalizeHostMachNative(msg.hostMachNative),
          activeSessionCapabilities: null,
          pendingClientWs: null,
          pendingClientMeta: null,
          pendingVerifies: new Map(),
          pendingChallenges: new Map(),
          activeClientWs: null,
          activeSessionToken: null,
          hostGraceTimer: null,
          clientGraceTimer: null,
          failedAttempts: 0,
          trustedTokens: hostId ? null : new Map(),
        };
        roomsByCode.set(code, room);
        if (hostId) {
          roomsByHostId.delete(hostId);
          roomsByHostId.set(hostId, room);
        }
        socketRoom.set(ws, { room, role: 'host' });
        const iceServers = await getIceServersAsync();
        if (ws.readyState !== 1) return;
        const createdReply = {
          type: 'host:created',
          code,
          expiresAt: room.expiresAt,
          iceServers,
          ...(relayMaxBitrateKbps !== null ? { relayMaxBitrateKbps } : {}),
        };
        if (hostId) {
          createdReply.hostId = hostId;
          createdReply.protoVersion = room.protoVersion;
        }
        sendWs(ws, createdReply);
        return;
      }

      if (msg.type === 'client:join') {
        if (isIpRateLimited(maskedIp)) {
          sendWs(ws, { type: 'error', message: '尝试次数过多，请 1 分钟后再试' });
          return;
        }
        const targetHostId = typeof msg.hostId === 'string' ? msg.hostId.trim() : '';
        const requestedEngineMode = normalizeEngineMode(msg.engineMode);
        if (msg.authMode === 'password') {
          if (!targetHostId || !HOST_ID_RE.test(targetHostId)) {
            checkAndRecordIpFailure(maskedIp);
            sendWs(ws, { type: 'error', code: 'INVALID_HOST_ID', message: '请输入有效的主机 ID' });
            return;
          }
          const room = roomsByHostId.get(targetHostId);
          if (!room || !room.hostWs || room.hostWs.readyState !== 1) {
            checkAndRecordIpFailure(maskedIp);
            sendWs(ws, {
              type: 'error',
              code: 'HOST_OFFLINE',
              retryable: true,
              message: '目标电脑暂不在线（等待恢复）',
            });
            return;
          }
          for (const [cid, pending] of room.pendingChallenges.entries()) {
            if (!pending.ws || pending.ws.readyState !== 1) {
              room.pendingChallenges.delete(cid);
              detachPendingClose(pending);
              if (pending.ws) wsPendingChallenge.delete(pending.ws);
            }
          }
          const sameIpOtherPending = Array.from(room.pendingChallenges.values()).filter(
            (p) => p.ipMasked === maskedIp && p.ws !== ws
          ).length;
          if (sameIpOtherPending >= 1 || room.pendingChallenges.size >= MAX_PENDING_VERIFIES_PER_ROOM) {
            sendWs(ws, {
              type: 'error',
              retryable: true,
              message: '电脑端正在处理过多验证请求，请稍后再试',
            });
            return;
          }
          const prevChal = wsPendingChallenge.get(ws);
          if (prevChal && prevChal.room && prevChal.room.pendingChallenges) {
            const oldEntry = prevChal.room.pendingChallenges.get(prevChal.challengeId);
            prevChal.room.pendingChallenges.delete(prevChal.challengeId);
            detachPendingClose(oldEntry);
          }
          const challengeId = crypto.randomUUID();
          const clientMeta = {
            deviceLabel: String(msg.deviceLabel || '远程移动设备').slice(0, 64),
            platformHint: String(msg.platformHint || 'Mobile').slice(0, 32),
            ipMasked: maskedIp,
            engineMode: requestedEngineMode,
          };
          const onChallengeClose = () => {
            room.pendingChallenges.delete(challengeId);
            wsPendingChallenge.delete(ws);
          };
          room.pendingChallenges.set(challengeId, {
            ws,
            onClose: onChallengeClose,
            deviceLabel: clientMeta.deviceLabel,
            platformHint: clientMeta.platformHint,
            ipMasked: maskedIp,
            mediaMode: msg.mediaMode === 'data_only' ? 'data_only' : 'av',
            engineMode: requestedEngineMode,
            createdAt: Date.now(),
            nonceIssued: false,
            responseSent: false,
          });
          wsPendingChallenge.set(ws, { room, challengeId });
          ws.once('close', onChallengeClose);
          sendWs(room.hostWs, {
            type: 'host:password_challenge_request',
            challengeId,
            client: clientMeta,
          });
          return;
        }
        if (typeof msg.sessionToken === 'string' && msg.sessionToken.length >= 16 && targetHostId) {
          const room = roomsByHostId.get(targetHostId);
          if (!room || !room.hostWs || room.hostWs.readyState !== 1) {
            sendWs(ws, {
              type: 'error',
              code: 'HOST_OFFLINE',
              retryable: true,
              message: '目标电脑暂不在线（等待恢复）',
            });
            return;
          }
          for (const [vid, pending] of room.pendingVerifies.entries()) {
            if (!pending.ws || pending.ws.readyState !== 1) {
              room.pendingVerifies.delete(vid);
              detachPendingClose(pending);
            }
          }
          if (room.pendingVerifies.size >= MAX_PENDING_VERIFIES_PER_ROOM) {
            sendWs(ws, {
              type: 'error',
              retryable: true,
              message: '电脑端正在处理过多验证请求，请稍后再试',
            });
            return;
          }
          const verifyId = crypto.randomUUID();
          const attachExisting = msg.attachExisting === true;
          const clientMeta = {
            deviceLabel: String(msg.deviceLabel || '远程移动设备').slice(0, 64),
            platformHint: String(msg.platformHint || 'Mobile').slice(0, 32),
            ipMasked: maskedIp,
            engineMode: requestedEngineMode,
          };
          const onVerifyClose = () => {
            room.pendingVerifies.delete(verifyId);
          };
          room.pendingVerifies.set(verifyId, {
            ws,
            onClose: onVerifyClose,
            sessionToken: msg.sessionToken,
            attachExisting,
            mediaMode: msg.mediaMode === 'data_only' ? 'data_only' : 'av',
            engineMode: requestedEngineMode,
            deviceLabel: clientMeta.deviceLabel,
            platformHint: clientMeta.platformHint,
            ipMasked: maskedIp,
            createdAt: Date.now(),
          });
          ws.once('close', onVerifyClose);
          sendWs(room.hostWs, {
            type: 'host:verify_token',
            verifyId,
            sessionToken: msg.sessionToken,
            attachExisting,
            client: clientMeta,
          });
          return;
        }
        if (typeof msg.sessionToken === 'string' && msg.sessionToken.length >= 16) {
          let matchedRoom = null;
          let tokenRecord = null;
          const nowTs = Date.now();
          for (const candidateRoom of new Set(roomsByCode.values())) {
            const rec = candidateRoom.trustedTokens && candidateRoom.trustedTokens.get(msg.sessionToken);
            if (rec && rec.expiresAt > nowTs) {
              matchedRoom = candidateRoom;
              tokenRecord = rec;
              break;
            }
          }
          if (!matchedRoom || !tokenRecord) {
            checkAndRecordIpFailure(maskedIp);
            sendWs(ws, {
              type: 'error',
              code: 'TOKEN_INVALID',
              message: '自动重连凭证已过期，请重新输入 6 位配对码',
            });
            return;
          }
          if (matchedRoom.activeClientWs && matchedRoom.activeClientWs !== ws) {
            const staleWs = matchedRoom.activeClientWs;
            matchedRoom.activeClientWs = null;
            socketRoom.delete(staleWs);
            try {
              staleWs.close();
            } catch {}
          }
          matchedRoom.activeClientWs = ws;
          matchedRoom.activeSessionToken = msg.sessionToken;
          matchedRoom.activeSessionEphemeral = false;
          const reconnectedCaps = normalizeSessionCapabilities(
            matchedRoom.hostCapabilities || matchedRoom.activeSessionCapabilities,
            false
          );
          matchedRoom.activeSessionCapabilities = reconnectedCaps;
          socketRoom.set(ws, { room: matchedRoom, role: 'client' });
          tokenRecord.expiresAt = nowTs + TRUSTED_TOKEN_TTL_MS;
          tokenRecord.lastSeenAt = nowTs;
          tokenRecord.ipMasked = maskedIp;
          if (msg.deviceLabel) tokenRecord.deviceLabel = String(msg.deviceLabel).slice(0, 64);
          if (msg.platformHint) tokenRecord.platformHint = String(msg.platformHint).slice(0, 32);

          const iceServers = await getIceServersAsync();
          if (ws.readyState !== 1) return;
          sendWs(ws, {
            type: 'client:approved',
            protoVersion: 2,
            mode: tokenRecord.mode,
            ephemeral: false,
            capabilities: reconnectedCaps,
            mediaMode: msg.mediaMode === 'data_only' ? 'data_only' : 'av',
            engineMode: requestedEngineMode,
            ...(relayMaxBitrateKbps !== null ? { relayMaxBitrateKbps } : {}),
            ...(matchedRoom.hostVideoEncoders ? { hostVideoEncoders: matchedRoom.hostVideoEncoders } : {}),
            ...(matchedRoom.hostPlatform ? { hostPlatform: matchedRoom.hostPlatform } : {}),
            ...(matchedRoom.hostMachNative ? { hostMachNative: matchedRoom.hostMachNative } : {}),
            hostLabel: matchedRoom.hostLabel,
            audioEnabled: Boolean(matchedRoom.audioEnabled),
            sessionToken: msg.sessionToken,
            iceServers,
            reconnected: true,
          });
          sendWs(matchedRoom.hostWs, {
            type: 'host:client_reconnected',
            mode: tokenRecord.mode,
            deviceLabel: tokenRecord.deviceLabel,
            ipMasked: maskedIp,
            engineMode: requestedEngineMode,
          });
          return;
        }

        const clean = String(msg.code || '').replace(/\D/g, '');
        const room = roomsByCode.get(clean);
        if (!room) {
          checkAndRecordIpFailure(maskedIp);
          sendWs(ws, { type: 'error', message: '配对码无效或已过期，请核对电脑端最新 6 位码' });
          return;
        }

        if (Date.now() > room.expiresAt) {
          rotateCode(room, 'ttl_expired');
          sendWs(ws, { type: 'error', message: '配对码已过期，请使用电脑端最新 6 位码' });
          return;
        }

        if (room.activeClientWs || room.pendingClientWs) {
          sendWs(ws, { type: 'error', message: '该电脑当前已有设备正在连接' });
          return;
        }

        room.failedAttempts = 0;
        room.pendingClientWs = ws;
        const requestedSessionKind = msg.sessionKind === 'ephemeral' ? 'ephemeral' : 'persistent';
        const requestedMediaMode = msg.mediaMode === 'data_only' ? 'data_only' : 'av';
        room.pendingClientMeta = {
          deviceLabel: String(msg.deviceLabel || '远程移动设备').slice(0, 64),
          platformHint: String(msg.platformHint || 'Mobile').slice(0, 32),
          ipMasked: maskedIp,
          sessionKind: requestedSessionKind,
          mediaMode: requestedMediaMode,
          engineMode: requestedEngineMode,
        };
        socketRoom.set(ws, { room, role: 'client' });
        sendWs(ws, { type: 'client:waiting_approval', hostLabel: room.hostLabel });
        sendWs(room.hostWs, {
          type: 'host:approval_request',
          engineMode: requestedEngineMode,
          client: {
            clientId: crypto.randomUUID(),
            deviceLabel: room.pendingClientMeta.deviceLabel,
            platformHint: room.pendingClientMeta.platformHint,
            ipMasked: maskedIp,
            sessionKind: requestedSessionKind,
            mediaMode: requestedMediaMode,
            engineMode: requestedEngineMode,
            requestedAt: Date.now(),
          },
        });
        return;
      }

      if (msg.type === 'client:password_response') {
        const entry = wsPendingChallenge.get(ws);
        if (!entry || !entry.room || !entry.room.pendingChallenges) return;
        if (msg.challengeId !== entry.challengeId) return;
        const pending = entry.room.pendingChallenges.get(entry.challengeId);
        if (!pending || pending.ws !== ws || !pending.nonceIssued || pending.responseSent) return;
        pending.responseSent = true;
        if (!entry.room.hostWs || entry.room.hostWs.readyState !== 1) {
          entry.room.pendingChallenges.delete(entry.challengeId);
          wsPendingChallenge.delete(ws);
          sendWs(ws, {
            type: 'error',
            code: 'HOST_OFFLINE',
            retryable: true,
            message: '目标电脑暂不在线（等待恢复）',
          });
          return;
        }
        sendWs(entry.room.hostWs, {
          type: 'host:password_verify',
          challengeId: entry.challengeId,
          proof: typeof msg.proof === 'string' ? msg.proof : '',
          client: {
            deviceLabel: pending.deviceLabel,
            platformHint: pending.platformHint,
            ipMasked: pending.ipMasked,
            engineMode: pending.engineMode || 'cruise',
          },
        });
        return;
      }

      const meta = socketRoom.get(ws);
      if (!meta) return;
      const { room, role } = meta;

      if (role === 'host' && msg.type === 'host:update_config') {
        if (typeof msg.audioEnabled === 'boolean') {
          room.audioEnabled = msg.audioEnabled;
        }
        const updatedEncoders = normalizeVideoEncoders(msg.hostVideoEncoders);
        if (updatedEncoders) {
          room.hostVideoEncoders = updatedEncoders;
        }
        const updatedPlatform = normalizeHostPlatform(msg.hostPlatform);
        if (updatedPlatform) {
          room.hostPlatform = updatedPlatform;
        }
        const updatedMachNative = normalizeHostMachNative(msg.hostMachNative);
        if (updatedMachNative) {
          room.hostMachNative = updatedMachNative;
        }
        if (msg.capabilities && typeof msg.capabilities === 'object') {
          room.hostCapabilities = normalizeSessionCapabilities(msg.capabilities, false);
          if (room.activeSessionCapabilities && !room.activeSessionEphemeral) {
            room.activeSessionCapabilities = normalizeSessionCapabilities(msg.capabilities, false);
          }
        }
        if (msg.activeMode === 'full_control' || msg.activeMode === 'view_only') {
          if (room.trustedTokens && room.activeSessionToken && room.trustedTokens.has(room.activeSessionToken)) {
            room.trustedTokens.get(room.activeSessionToken).mode = msg.activeMode;
          }
        }
        if (msg.revokeAllTokens === true) {
          if (room.trustedTokens) room.trustedTokens.clear();
          room.activeSessionToken = null;
        }
        return;
      }

      if (role === 'host' && msg.type === 'host:password_challenge_reply') {
        const challengeId = typeof msg.challengeId === 'string' ? msg.challengeId : '';
        const pending = room.pendingChallenges && room.pendingChallenges.get(challengeId);
        if (!pending) return;
        if (!pending.ws || pending.ws.readyState !== 1) {
          room.pendingChallenges.delete(challengeId);
          detachPendingClose(pending);
          wsPendingChallenge.delete(pending.ws);
          return;
        }
        if (msg.ok !== true) {
          room.pendingChallenges.delete(challengeId);
          detachPendingClose(pending);
          wsPendingChallenge.delete(pending.ws);
          if (msg.code === 'PASSWORD_LOCKED' || msg.code === 'PASSWORD_DISABLED') {
            checkAndRecordIpFailure(pending.ipMasked);
          }
          sendWs(pending.ws, {
            type: 'error',
            code: msg.code || 'PASSWORD_AUTH_UNAVAILABLE',
            message: msg.message || '无法发起访问密码验证',
          });
          return;
        }
        pending.nonceIssued = true;
        pending.responseSent = false;
        sendWs(pending.ws, {
          type: 'client:password_challenge',
          challengeId,
          hostId: room.hostId,
          hostLabel: room.hostLabel,
          nonce: msg.nonce,
          salt: msg.salt,
          kdf: msg.kdf || 'scrypt',
          n: msg.n || 16384,
          r: msg.r || 8,
          p: msg.p || 1,
          dkLen: msg.dkLen || 32,
        });
        return;
      }

      if (role === 'host' && msg.type === 'host:password_verified') {
        const challengeId = typeof msg.challengeId === 'string' ? msg.challengeId : '';
        const pending = room.pendingChallenges && room.pendingChallenges.get(challengeId);
        if (!pending) return;
        room.pendingChallenges.delete(challengeId);
        detachPendingClose(pending);
        wsPendingChallenge.delete(pending.ws);
        if (!pending.ws || pending.ws.readyState !== 1) return;

        if (msg.approved !== true) {
          checkAndRecordIpFailure(pending.ipMasked);
          room.failedAttempts = (room.failedAttempts || 0) + 1;
          if (room.failedAttempts >= 5) {
            rotateCode(room, 'too_many_failed_attempts');
          }
          sendWs(pending.ws, {
            type: 'error',
            code: msg.code || 'PASSWORD_INVALID',
            message: msg.message || '访问密码校验失败',
          });
          return;
        }

        // B3-11: fetch ICE servers BEFORE binding room.activeClientWs
        const iceServers = await getIceServersAsync();
        if (!pending.ws || pending.ws.readyState !== 1 || !room.hostWs || room.hostWs.readyState !== 1) return;

        clearClientGraceTimer(room);
        // Only kick previous active client after password approval and confirmed OPEN socket
        if (room.activeClientWs && room.activeClientWs !== pending.ws) {
          const staleWs = room.activeClientWs;
          room.activeClientWs = null;
          socketRoom.delete(staleWs);
          try {
            staleWs.close();
          } catch {}
        }
        room.activeClientWs = pending.ws;
        room.activeSessionToken = msg.sessionToken || null;
        room.activeSessionEphemeral = false;
        socketRoom.set(pending.ws, { room, role: 'client' });

        const approvedMode = msg.mode === 'full_control' ? 'full_control' : 'view_only';
        const capabilities = normalizeSessionCapabilities(msg.capabilities || room.hostCapabilities, false);
        room.activeSessionCapabilities = capabilities;
        const pwEncoders = normalizeVideoEncoders(msg.hostVideoEncoders);
        if (pwEncoders) room.hostVideoEncoders = pwEncoders;
        const pwPlatform = normalizeHostPlatform(msg.hostPlatform);
        if (pwPlatform) room.hostPlatform = pwPlatform;
        const pwMachNative = normalizeHostMachNative(msg.hostMachNative);
        if (pwMachNative) room.hostMachNative = pwMachNative;
        const approvedEngineMode = normalizeEngineMode(pending.engineMode);
        const approvedPayload = {
          type: 'client:approved',
          protoVersion: 2,
          mode: approvedMode,
          ephemeral: false,
          capabilities,
          mediaMode: pending.mediaMode === 'data_only' ? 'data_only' : 'av',
          engineMode: approvedEngineMode,
          ...(relayMaxBitrateKbps !== null ? { relayMaxBitrateKbps } : {}),
          ...(room.hostVideoEncoders ? { hostVideoEncoders: room.hostVideoEncoders } : {}),
          ...(room.hostPlatform ? { hostPlatform: room.hostPlatform } : {}),
          ...(room.hostMachNative ? { hostMachNative: room.hostMachNative } : {}),
          hostLabel: room.hostLabel,
          audioEnabled: Boolean(room.audioEnabled),
          sessionToken: msg.sessionToken,
          iceServers,
        };
        if (room.hostId) approvedPayload.hostId = room.hostId;
        const safeMac = sanitizeOptionalMac(msg.macAddress);
        if (safeMac) approvedPayload.macAddress = safeMac;
        sendWs(pending.ws, approvedPayload);
        sendWs(room.hostWs, {
          type: 'host:client_reconnected',
          mode: approvedMode,
          deviceLabel: pending.deviceLabel,
          ipMasked: pending.ipMasked,
          engineMode: approvedEngineMode,
        });
        return;
      }

      if (role === 'host' && msg.type === 'host:token_verified') {
        const verifyId = typeof msg.verifyId === 'string' ? msg.verifyId : '';
        const pending = room.pendingVerifies && room.pendingVerifies.get(verifyId);
        if (!pending) return;
        room.pendingVerifies.delete(verifyId);
        detachPendingClose(pending);
        if (!pending.ws || pending.ws.readyState !== 1) return;

        if (msg.approved !== true) {
          checkAndRecordIpFailure(pending.ipMasked);
          room.failedAttempts = (room.failedAttempts || 0) + 1;
          if (room.failedAttempts >= 5) {
            rotateCode(room, 'too_many_failed_attempts');
          }
          sendWs(pending.ws, {
            type: 'error',
            code: 'TOKEN_INVALID',
            message: msg.reason || '自动重连凭证已过期或已被撤销，请重新输入 6 位配对码',
          });
          return;
        }

        // B3-11: fetch ICE servers BEFORE binding room.activeClientWs
        const iceServers = await getIceServersAsync();
        if (!pending.ws || pending.ws.readyState !== 1 || !room.hostWs || room.hostWs.readyState !== 1) return;

        clearClientGraceTimer(room);
        const isReattach = Boolean(pending.attachExisting && msg.reattached === true);
        if (room.activeClientWs && room.activeClientWs !== pending.ws) {
          const staleWs = room.activeClientWs;
          room.activeClientWs = null;
          socketRoom.delete(staleWs);
          if (!isReattach) {
            sendWs(staleWs, { type: 'session:closed', reason: '另一台已信任设备已接管连接' });
          }
          try {
            staleWs.close();
          } catch {}
        }
        room.activeClientWs = pending.ws;
        room.activeSessionToken = pending.sessionToken;
        room.activeSessionEphemeral = false;
        socketRoom.set(pending.ws, { room, role: 'client' });

        const approvedMode = msg.mode === 'full_control' ? 'full_control' : 'view_only';
        const capabilities = normalizeSessionCapabilities(msg.capabilities || room.hostCapabilities, false);
        room.activeSessionCapabilities = capabilities;
        const tokEncoders = normalizeVideoEncoders(msg.hostVideoEncoders);
        if (tokEncoders) room.hostVideoEncoders = tokEncoders;
        const tokPlatform = normalizeHostPlatform(msg.hostPlatform);
        if (tokPlatform) room.hostPlatform = tokPlatform;
        const tokMachNative = normalizeHostMachNative(msg.hostMachNative);
        if (tokMachNative) room.hostMachNative = tokMachNative;
        const approvedEngineMode = normalizeEngineMode(pending.engineMode);
        const approvedPayload = {
          type: 'client:approved',
          protoVersion: 2,
          mode: approvedMode,
          ephemeral: false,
          capabilities,
          mediaMode: pending.mediaMode === 'data_only' ? 'data_only' : 'av',
          engineMode: approvedEngineMode,
          ...(relayMaxBitrateKbps !== null ? { relayMaxBitrateKbps } : {}),
          ...(room.hostVideoEncoders ? { hostVideoEncoders: room.hostVideoEncoders } : {}),
          ...(room.hostPlatform ? { hostPlatform: room.hostPlatform } : {}),
          ...(room.hostMachNative ? { hostMachNative: room.hostMachNative } : {}),
          hostLabel: room.hostLabel,
          audioEnabled: Boolean(room.audioEnabled),
          sessionToken: pending.sessionToken,
          iceServers,
          reconnected: true,
          reattached: isReattach,
        };
        if (room.hostId) approvedPayload.hostId = room.hostId;
        const safeMac = sanitizeOptionalMac(msg.macAddress);
        if (safeMac) approvedPayload.macAddress = safeMac;
        sendWs(pending.ws, approvedPayload);
        sendWs(room.hostWs, {
          type: isReattach ? 'host:client_reattached' : 'host:client_reconnected',
          mode: approvedMode,
          deviceLabel: pending.deviceLabel,
          ipMasked: pending.ipMasked,
          engineMode: approvedEngineMode,
        });
        return;
      }

      if (role === 'host' && msg.type === 'host:approval_decision') {
        const pending = room.pendingClientWs;
        const pendingMeta = room.pendingClientMeta || {};
        room.pendingClientWs = null;
        room.pendingClientMeta = null;
        if (!pending) return;

        if (!msg.approved) {
          sendWs(pending, { type: 'client:rejected', reason: '电脑端已拒绝本次连接请求' });
          socketRoom.delete(pending);
          return;
        }

        // B3-11: fetch ICE servers BEFORE binding room.activeClientWs
        const iceServers = await getIceServersAsync();
        if (!pending || pending.readyState !== 1 || !room.hostWs || room.hostWs.readyState !== 1) {
          socketRoom.delete(pending);
          return;
        }

        clearClientGraceTimer(room);
        if (room.activeClientWs && room.activeClientWs !== pending) {
          const staleWs = room.activeClientWs;
          room.activeClientWs = null;
          socketRoom.delete(staleWs);
          sendWs(staleWs, { type: 'session:closed', reason: '另一台设备已获得授权并接管连接' });
          try {
            staleWs.close();
          } catch {}
        }
        room.activeClientWs = pending;
        socketRoom.set(pending, { room, role: 'client' });
        const approvedMode = msg.mode || 'view_only';
        const isEphemeral = msg.ephemeral === true || pendingMeta.sessionKind === 'ephemeral';
        const approvedMediaMode = pendingMeta.mediaMode === 'data_only' ? 'data_only' : 'av';
        const approvedEngineMode = normalizeEngineMode(pendingMeta.engineMode);
        const approvedHostHz =
          Number.isFinite(Number(msg.hostDisplayFrequency)) && Number(msg.hostDisplayFrequency) > 0
            ? Math.round(Number(msg.hostDisplayFrequency))
            : null;
        const capabilities = normalizeSessionCapabilities(msg.capabilities, isEphemeral);
        room.activeSessionCapabilities = capabilities;
        const decisionEncoders = normalizeVideoEncoders(msg.hostVideoEncoders);
        if (decisionEncoders) room.hostVideoEncoders = decisionEncoders;
        const decisionPlatform = normalizeHostPlatform(msg.hostPlatform);
        if (decisionPlatform) room.hostPlatform = decisionPlatform;
        const decisionMachNative = normalizeHostMachNative(msg.hostMachNative);
        if (decisionMachNative) room.hostMachNative = decisionMachNative;
        if (isEphemeral) {
          room.activeSessionToken = null;
          room.activeSessionEphemeral = true;
          rotateCode(room, 'ephemeral_consumed');
          const approvedPayload = {
            type: 'client:approved',
            protoVersion: 2,
            mode: approvedMode,
            ephemeral: true,
            capabilities,
            mediaMode: approvedMediaMode,
            engineMode: approvedEngineMode,
            ...(approvedHostHz !== null ? { hostDisplayFrequency: approvedHostHz } : {}),
            ...(relayMaxBitrateKbps !== null ? { relayMaxBitrateKbps } : {}),
            ...(room.hostVideoEncoders ? { hostVideoEncoders: room.hostVideoEncoders } : {}),
          ...(room.hostPlatform ? { hostPlatform: room.hostPlatform } : {}),
          ...(room.hostMachNative ? { hostMachNative: room.hostMachNative } : {}),
            hostLabel: room.hostLabel,
            audioEnabled: Boolean(room.audioEnabled),
            iceServers,
          };
          if (room.hostId) approvedPayload.hostId = room.hostId;
          sendWs(pending, approvedPayload);
          return;
        }
        const sessionToken =
          typeof msg.sessionToken === 'string' && msg.sessionToken.length >= 16
            ? msg.sessionToken
            : crypto.randomBytes(16).toString('hex');
        room.activeSessionToken = sessionToken;
        room.activeSessionEphemeral = false;
        if (room.trustedTokens) {
          const nowTs = Date.now();
          room.trustedTokens.set(sessionToken, {
            mode: approvedMode,
            deviceLabel: pendingMeta.deviceLabel || '远程移动设备',
            platformHint: pendingMeta.platformHint || 'Mobile',
            ipMasked: pendingMeta.ipMasked || 'WAN',
            createdAt: nowTs,
            lastSeenAt: nowTs,
            expiresAt: nowTs + TRUSTED_TOKEN_TTL_MS,
          });
        }

        const approvedPayload = {
          type: 'client:approved',
          protoVersion: 2,
          mode: approvedMode,
          ephemeral: false,
          capabilities,
          mediaMode: approvedMediaMode,
          ...(approvedHostHz !== null ? { hostDisplayFrequency: approvedHostHz } : {}),
          engineMode: approvedEngineMode,
          ...(relayMaxBitrateKbps !== null ? { relayMaxBitrateKbps } : {}),
          ...(room.hostVideoEncoders ? { hostVideoEncoders: room.hostVideoEncoders } : {}),
          ...(room.hostPlatform ? { hostPlatform: room.hostPlatform } : {}),
          ...(room.hostMachNative ? { hostMachNative: room.hostMachNative } : {}),
          hostLabel: room.hostLabel,
          audioEnabled: Boolean(room.audioEnabled),
          sessionToken,
          iceServers,
        };
        if (room.hostId) approvedPayload.hostId = room.hostId;
        const safeMac = sanitizeOptionalMac(msg.macAddress);
        if (safeMac) approvedPayload.macAddress = safeMac;
        sendWs(pending, approvedPayload);
        return;
      }

      if (role === 'host' && msg.type === 'host:emergency_stop') {
        if (room.trustedTokens) room.trustedTokens.clear();
        room.activeSessionToken = null;
        room.activeSessionCapabilities = {
          fileTransfer: false,
          clipboardSync: false,
          agentBridge: 'off',
          agentWssFallback: false,
        };
        if (room.activeClientWs) {
          sendWs(room.activeClientWs, {
            type: 'session:permission_updated',
            controlEnabled: false,
            reason: '电脑端已触发物理急停 (Ctrl+Alt+Esc)，已切换至只读观看模式',
          });
        }
        return;
      }

      if (msg.type === 'rtc:offer' || msg.type === 'rtc:answer' || msg.type === 'rtc:ice') {
        const peer = role === 'host' ? room.activeClientWs : room.hostWs;
        if (peer) sendWs(peer, msg);
        return;
      }

      if (msg.type === 'session:engine_switch') {
        const isApprovedClient =
          Boolean(room.hostWs && room.activeClientWs) &&
          role === 'client' &&
          ws === room.activeClientWs;
        if (!isApprovedClient) {
          sendWs(ws, { type: 'error', message: 'Forbidden: session:engine_switch requires an active paired client' });
          return;
        }
        const nextMode = normalizeEngineMode(msg.engineMode);
        sendWs(room.hostWs, {
          type: 'session:engine_switch',
          engineMode: nextMode,
          ...(msg.machConfig && typeof msg.machConfig === 'object' && !Array.isArray(msg.machConfig) ? { machConfig: msg.machConfig } : {}),
          ...(msg.force === true ? { force: true } : {}),
          ...(typeof msg.reason === 'string' && msg.reason ? { reason: msg.reason.slice(0, 128) } : {}),
        });
        return;
      }

      if (msg.type === 'session:engine_ready') {
        const isApprovedHost =
          Boolean(room.hostWs && room.activeClientWs) &&
          role === 'host' &&
          ws === room.hostWs;
        if (!isApprovedHost) {
          sendWs(ws, { type: 'error', message: 'Forbidden: session:engine_ready requires an active paired host' });
          return;
        }
        const nextMode = normalizeEngineMode(msg.engineMode);
        const readyEncoders = normalizeVideoEncoders(msg.hostVideoEncoders);
        if (readyEncoders) room.hostVideoEncoders = readyEncoders;
        const readyPlatform = normalizeHostPlatform(msg.hostPlatform);
        if (readyPlatform) room.hostPlatform = readyPlatform;
        const readyMachNative = normalizeHostMachNative(msg.hostMachNative);
        if (readyMachNative) room.hostMachNative = readyMachNative;
        sendWs(room.activeClientWs, {
          type: 'session:engine_ready',
          engineMode: nextMode,
          ok: msg.ok !== false,
          ...(relayMaxBitrateKbps !== null ? { relayMaxBitrateKbps } : {}),
          ...(Number.isFinite(Number(msg.hostDisplayFrequency)) && Number(msg.hostDisplayFrequency) > 0
            ? { hostDisplayFrequency: Math.round(Number(msg.hostDisplayFrequency)) }
            : {}),
          ...(room.hostVideoEncoders ? { hostVideoEncoders: room.hostVideoEncoders } : {}),
          ...(room.hostPlatform ? { hostPlatform: room.hostPlatform } : {}),
          ...(room.hostMachNative ? { hostMachNative: room.hostMachNative } : {}),
          ...(msg.busyMcp === true ? { busyMcp: true } : {}),
          ...(typeof msg.reason === 'string' && msg.reason ? { reason: msg.reason.slice(0, 160) } : {}),
        });
        return;
      }

      if (msg.type === 'agent:e2ee_init' || msg.type === 'agent:e2ee_frame') {
        const isApprovedPair =
          Boolean(room.hostWs && room.activeClientWs) &&
          (role === 'host' ? ws === room.hostWs : ws === room.activeClientWs);
        if (!isApprovedPair) {
          sendWs(ws, { type: 'error', message: 'Forbidden: agent E2EE channel requires an approved session' });
          return;
        }
        if (room.activeSessionEphemeral) {
          sendWs(ws, { type: 'error', message: 'Forbidden: agent E2EE channel is disabled for ephemeral sessions' });
          return;
        }
        if (!room.activeSessionCapabilities || room.activeSessionCapabilities.agentWssFallback !== true) {
          sendWs(ws, { type: 'error', message: 'Forbidden: agentWssFallback capability is not enabled for this session' });
          return;
        }
        const peer = role === 'host' ? room.activeClientWs : room.hostWs;
        if (msg.type === 'agent:e2ee_init') {
          const jwk = msg.pubKeyJwk;
          const validJwk =
            jwk &&
            typeof jwk === 'object' &&
            jwk.kty === 'EC' &&
            jwk.crv === 'P-256' &&
            typeof jwk.x === 'string' &&
            jwk.x.length >= 32 &&
            jwk.x.length <= 128 &&
            typeof jwk.y === 'string' &&
            jwk.y.length >= 32 &&
            jwk.y.length <= 128;
          const validSalt = typeof msg.saltB64 === 'string' && msg.saltB64.length >= 16 && msg.saltB64.length <= 64;
          if (!validJwk || !validSalt) {
            sendWs(ws, { type: 'error', message: 'Invalid agent:e2ee_init payload' });
            return;
          }
          const hasValidAuthTag =
            msg.authVersion === 2 &&
            typeof msg.authTag === 'string' &&
            msg.authTag.length >= 32 &&
            msg.authTag.length <= 128;
          if (peer) {
            sendWs(peer, {
              type: 'agent:e2ee_init',
              pubKeyJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
              saltB64: msg.saltB64,
              ...(hasValidAuthTag ? { authVersion: 2, authTag: msg.authTag } : {}),
            });
          }
          return;
        }
        // agent:e2ee_frame
        const seq = Number(msg.seq);
        if (!Number.isSafeInteger(seq) || seq <= 0) {
          sendWs(ws, { type: 'error', message: 'Invalid agent:e2ee_frame seq' });
          return;
        }
        if (typeof msg.ivB64 !== 'string' || msg.ivB64.length < 12 || msg.ivB64.length > 32) {
          sendWs(ws, { type: 'error', message: 'Invalid agent:e2ee_frame ivB64' });
          return;
        }
        if (typeof msg.ctB64 !== 'string' || !msg.ctB64 || msg.ctB64.length > MAX_AGENT_E2EE_CT_B64_CHARS) {
          sendWs(ws, { type: 'error', message: 'agent:e2ee_frame exceeds size limit' });
          return;
        }
        const direction = role === 'host' ? 'host->client' : 'client->host';
        if (!consumeAgentE2eeToken(room, direction)) {
          sendWs(ws, { type: 'error', message: 'agent:e2ee_frame rate limit exceeded' });
          return;
        }
        if (peer) {
          sendWs(peer, {
            type: 'agent:e2ee_frame',
            seq,
            ivB64: msg.ivB64,
            ctB64: msg.ctB64,
          });
        }
        return;
      }

      if (msg.type === 'session:close') {
        clearHostGraceTimer(room);
        clearClientGraceTimer(room);
        const peer = role === 'host' ? room.activeClientWs || room.pendingClientWs : room.hostWs;
        if (peer) {
          sendWs(peer, {
            type: role === 'host' ? 'session:closed' : 'host:client_disconnected',
            reason: msg.reason || '对方已断开连接',
          });
        }
        if (role === 'host') {
          if (room.activeClientWs) {
            const activeWs = room.activeClientWs;
            room.activeClientWs = null;
            room.activeSessionToken = null;
            room.activeSessionEphemeral = false;
            socketRoom.delete(activeWs);
            try {
              activeWs.close();
            } catch {}
          }
          if (room.pendingClientWs) {
            const pendingWs = room.pendingClientWs;
            room.pendingClientWs = null;
            room.pendingClientMeta = null;
            socketRoom.delete(pendingWs);
            try {
              pendingWs.close();
            } catch {}
          }
        } else {
          if (room.activeClientWs === ws) {
            room.activeClientWs = null;
            room.activeSessionToken = null;
            room.activeSessionEphemeral = false;
          }
          if (room.pendingClientWs === ws) {
            room.pendingClientWs = null;
            room.pendingClientMeta = null;
          }
          socketRoom.delete(ws);
        }
      }
    });

    ws.on('close', () => {
      if (ws._trackedIp) {
        const remaining = (wsCountByIp.get(ws._trackedIp) || 1) - 1;
        if (remaining <= 0) wsCountByIp.delete(ws._trackedIp);
        else wsCountByIp.set(ws._trackedIp, remaining);
        ws._trackedIp = '';
      }
      const meta = socketRoom.get(ws);
      if (!meta) return;
      socketRoom.delete(ws);
      const { room, role } = meta;
      if (role === 'host') {
        if (room.hostWs !== ws) return;
        room.hostWs = null;
        if (room.code) roomsByCode.delete(room.code);
        if (room.pendingClientWs) {
          const pendingWs = room.pendingClientWs;
          room.pendingClientWs = null;
          room.pendingClientMeta = null;
          socketRoom.delete(pendingWs);
          sendWs(pendingWs, { type: 'session:closed', reason: '电脑端已关闭共享' });
        }
        if (room.pendingVerifies && room.pendingVerifies.size > 0) {
          for (const pending of room.pendingVerifies.values()) {
            detachPendingClose(pending);
            if (pending.ws && pending.ws.readyState === 1) {
              sendWs(pending.ws, {
                type: 'error',
                code: 'HOST_OFFLINE',
                retryable: true,
                message: '目标电脑暂不在线（等待恢复）',
              });
            }
          }
          room.pendingVerifies.clear();
        }
        if (room.pendingChallenges && room.pendingChallenges.size > 0) {
          for (const pending of room.pendingChallenges.values()) {
            detachPendingClose(pending);
            if (pending.ws) wsPendingChallenge.delete(pending.ws);
            if (pending.ws && pending.ws.readyState === 1) {
              sendWs(pending.ws, {
                type: 'error',
                code: 'HOST_OFFLINE',
                retryable: true,
                message: '目标电脑暂不在线（等待恢复）',
              });
            }
          }
          room.pendingChallenges.clear();
        }
        if (room.hostId && room.activeClientWs && room.activeClientWs.readyState === 1) {
          clearHostGraceTimer(room);
          room.hostGraceTimer = setTimeout(() => {
            finalizeHostDisconnect(room, '电脑端连接超时');
          }, gracePeriodMs);
        } else {
          finalizeHostDisconnect(room, '电脑端已关闭共享');
        }
      } else {
        const wasActive = room.activeClientWs === ws;
        const wasPending = room.pendingClientWs === ws;
        if (wasActive) {
          room.activeClientWs = null;
          const hadEphemeral = Boolean(room.activeSessionEphemeral);
          room.activeSessionEphemeral = false;
          if (room.hostId && !hadEphemeral && room.activeSessionToken && room.hostWs && room.hostWs.readyState === 1) {
            clearClientGraceTimer(room);
            room.clientGraceTimer = setTimeout(() => {
              finalizeClientDisconnect(room, '控制设备连接超时');
            }, gracePeriodMs);
          } else {
            finalizeClientDisconnect(room, '控制设备已断开');
          }
        } else if (wasPending) {
          room.pendingClientWs = null;
          room.pendingClientMeta = null;
          sendWs(room.hostWs, { type: 'host:pending_cancelled', reason: '请求连接的设备已断开' });
        }
      }
    });
  });

  const pingInterval = setInterval(() => {
    const now = Date.now();
    for (const client of wss.clients) {
      if (client.isAlive === false || now - (client.lastActivityAt || 0) > 75000) {
        try {
          client.terminate();
        } catch {}
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {}
    }
  }, 30000);

  async function close() {
    clearInterval(maintenanceTimer);
    clearInterval(pingInterval);
    for (const room of new Set([...roomsByCode.values(), ...roomsByHostId.values()])) {
      clearHostGraceTimer(room);
      clearClientGraceTimer(room);
    }
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {}
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, wss, roomsByCode, roomsByHostId, close, getIceServers, getIceServersAsync };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = parseIntSafe(process.env.PORT, 47820);
  const host = process.env.HOST || '0.0.0.0';
  const relay = createRelayServer();
  relay.server.listen(port, host, () => {
    console.log(`[airdesk-relay-server] listening on http://${host}:${port} (ws path: /ws/signaling)`);
    if (!String(process.env.RELAY_ACCESS_KEY || '').trim()) {
      console.warn(
        '[SECURITY WARNING] RELAY_ACCESS_KEY is empty! Any host on the network can create rooms and query /api/ice without authentication. Set RELAY_ACCESS_KEY before exposing to public networks.'
      );
    }
  });
}

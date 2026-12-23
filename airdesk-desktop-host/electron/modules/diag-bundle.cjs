/**
 * AirDesk v0.17.0 Redacted Diagnostics Bundle Builder (zero external dependencies).
 *
 * Collects safe, redacted host diagnostics for issue reporting without leaking
 * any access keys, API tokens, session tokens, password hashes, encrypted blobs,
 * share tokens, or full public IPv6 suffixes.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { redactSensitiveText } = require('./agent-audit.cjs');

const EXTRA_REDACTION_PATTERNS = [
  [/\benc:v1:[A-Za-z0-9+/=_-]{4,}/gi, '[REDACTED_ENC]'],
  [/\badk_[A-Za-z0-9._~+/=-]{4,}/gi, '[REDACTED_ADK]'],
  [/airdesk-relay:\/\/[^\s"'`<>)}\]]+/gi, 'airdesk-relay://[REDACTED]'],
  [/(\bRELAY_ACCESS_KEY\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,&;]+)/gi, '$1[REDACTED]'],
  [
    /(\b(?:api[_-]?token|session[_-]?token|host[_-]?secret|access[_-]?key|cf[_-]?api[_-]?token|cloudflareTurnApiToken|turn[_-]?secret|cookie|set-cookie)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,&;]+)/gi,
    '$1[REDACTED]',
  ],
  [
    /("(?:accessKey|apiToken|cloudflareTurnApiToken|sessionToken|hostSecret|passwordHash|passwordSalt|turnSecret|cookie|authorization|privateKey|credential|token|secret|localHostToken)"\s*:\s*)"[^"]*"/gi,
    '$1"[REDACTED]"',
  ],
];

const SENSITIVE_KEY_RE =
  /^(?:accessKey|apiToken|cloudflareTurnApiToken|sessionToken|hostSecret|passwordHash|passwordSalt|secret|token|cookie|setCookie|authorization|turnSecret|privateKey|credential|localHostToken|airdeskMcpToken)$/i;

const SAFE_HOST_SETTINGS_WHITELIST = Object.freeze([
  'trustTtl',
  'trustTtlOption',
  'autoHostOnStartup',
  'enableLocalLanAlongsideRelay',
  'agentBridgeMode',
  'agentAllowedRoots',
  'agentAllowWssFallback',
  'allowRemotePrivacyCurtain',
  'autoStartOnBoot',
  'preferHevc',
  'defaultFps',
  'defaultBitrateKbps',
  'audioEnabled',
  'managedRelayPort',
  'managedRelayAutoStart',
]);

const PROXY_TUN_NAME_RE =
  /(?:clash|mihomo|sing-?box|v2ray|xray|wintun|utun|tun\d|tap-?windows|meta|shadowsocks|nekoray|flclash|hiddify|proxy)/i;

function redactDiagText(raw, maxLen = 1024) {
  let out = redactSensitiveText(raw, Math.max(maxLen * 2, 2048));
  for (const [re, replacement] of EXTRA_REDACTION_PATTERNS) {
    out = out.replace(re, replacement);
  }
  if (out.length > maxLen) {
    return out.slice(0, maxLen) + '...(truncated)';
  }
  return out;
}

function deepSanitizeObject(value, depth = 0) {
  if (depth > 12) return '[TRUNCATED_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactDiagText(value, 2048);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepSanitizeObject(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        continue;
      }
      out[k] = deepSanitizeObject(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function sanitizeHostSettings(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const key of SAFE_HOST_SETTINGS_WHITELIST) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const val = raw[key];
    if (key === 'agentAllowedRoots' && Array.isArray(val)) {
      out[key] = val.slice(0, 16).map((p) => redactDiagText(String(p || ''), 256));
    } else if (typeof val === 'string') {
      out[key] = redactDiagText(val, 128);
    } else if (typeof val === 'boolean' || typeof val === 'number') {
      out[key] = val;
    }
  }
  return out;
}

function sanitizeManagedRelayStatus(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      running: false,
      host: '127.0.0.1',
      port: 0,
      hasAccessKey: false,
      hasCloudflareTurn: false,
      hasSavedCloudflareTurn: false,
      turnPendingRestart: false,
      cloudflareTurnKeyPreview: '',
      turnProvider: 'none',
      startedAt: 0,
    };
  }
  return {
    running: Boolean(raw.running),
    host: typeof raw.host === 'string' ? redactDiagText(raw.host, 64) : '127.0.0.1',
    port: Number.isInteger(raw.port) ? raw.port : 0,
    hasAccessKey: Boolean(raw.hasAccessKey || raw.accessKey),
    hasCloudflareTurn: Boolean(raw.hasCloudflareTurn),
    hasSavedCloudflareTurn: Boolean(raw.hasSavedCloudflareTurn),
    turnPendingRestart: Boolean(raw.turnPendingRestart),
    cloudflareTurnKeyPreview:
      typeof raw.cloudflareTurnKeyPreview === 'string'
        ? redactDiagText(raw.cloudflareTurnKeyPreview, 32)
        : '',
    turnProvider: typeof raw.turnProvider === 'string' ? redactDiagText(raw.turnProvider, 32) : 'none',
    startedAt: Number.isFinite(raw.startedAt) ? raw.startedAt : 0,
  };
}

function sanitizeTailscaleStatus(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const occupiedPorts = Array.isArray(raw.occupiedPorts)
    ? raw.occupiedPorts.filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)
    : [];
  return {
    ok: Boolean(raw.ok),
    available: Boolean(raw.available),
    code: typeof raw.code === 'string' ? redactDiagText(raw.code, 64) : '',
    managedPort: Number.isInteger(raw.managedPort) ? raw.managedPort : 0,
    occupiedPorts,
    port443Occupied: Boolean(raw.port443Occupied),
    ownedFunnelPort: Number.isInteger(raw.ownedFunnelPort) ? raw.ownedFunnelPort : null,
    recommendedPort: Number.isInteger(raw.recommendedPort) ? raw.recommendedPort : null,
    hasActivePublicUrl: Boolean(raw.activePublicUrl),
    hasDnsName: Boolean(raw.dnsName),
    error: typeof raw.error === 'string' ? redactDiagText(raw.error, 256) : '',
  };
}

function isIpv4Tailscale(addr) {
  const parts = String(addr || '').split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isIpv4ProxyBench(addr) {
  const parts = String(addr || '').split('.').map(Number);
  return parts.length === 4 && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

function isIpv4PrivateLan(addr) {
  const parts = String(addr || '').split('.').map(Number);
  if (parts.length !== 4) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

function maskPublicIpv6(addr) {
  const clean = String(addr || '').split('%')[0];
  const groups = clean.split(':').filter((g) => g.length > 0);
  const prefix = groups.slice(0, 3).join(':');
  return prefix ? `${prefix}::/48 [REDACTED]` : '[REDACTED_IPV6]';
}

function summarizeNetworkInterfaces(ifaces = os.networkInterfaces()) {
  const summary = [];
  if (!ifaces || typeof ifaces !== 'object') return summary;
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!Array.isArray(entries)) continue;
    const isProxyName = PROXY_TUN_NAME_RE.test(name);
    const isTsName = /tailscale/i.test(name);
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const family = entry.family === 6 || entry.family === 'IPv6' ? 'IPv6' : 'IPv4';
      const addr = String(entry.address || '');
      let kind = 'other';
      let maskedAddress = '';
      if (family === 'IPv4') {
        if (isProxyName || isIpv4ProxyBench(addr)) {
          kind = 'proxy_tun';
          maskedAddress = addr.split('.').slice(0, 2).join('.') + '.x.x';
        } else if (isTsName || isIpv4Tailscale(addr)) {
          kind = 'tailscale';
          maskedAddress = '100.x.x.x';
        } else if (isIpv4PrivateLan(addr)) {
          kind = 'lan';
          maskedAddress = addr.split('.').slice(0, 2).join('.') + '.x.x';
        } else {
          kind = 'public_ipv4';
          maskedAddress = addr.split('.').slice(0, 2).join('.') + '.x.x';
        }
      } else {
        const lower = addr.toLowerCase();
        if (lower.startsWith('fe80:')) {
          continue; // skip link-local noise
        }
        if (isProxyName) {
          kind = 'proxy_tun';
          maskedAddress = '[REDACTED_IPV6]';
        } else if (isTsName || lower.startsWith('fd7a:115c:a1e0:')) {
          kind = 'tailscale';
          maskedAddress = 'fd7a:115c:a1e0::/48 [REDACTED]';
        } else if (lower.startsWith('fc') || lower.startsWith('fd')) {
          kind = 'lan';
          maskedAddress = maskPublicIpv6(addr);
        } else {
          kind = 'public_ipv6';
          maskedAddress = maskPublicIpv6(addr);
        }
      }
      summary.push({
        name: redactDiagText(name, 64),
        family,
        kind,
        maskedAddress,
      });
    }
  }
  return summary;
}

function tailRedactedLogLines(filePath, maxLines = 100) {
  if (!filePath) return [];
  try {
    if (!fs.existsSync(filePath)) return [];
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return [];
    const maxBytes = 256 * 1024;
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const fd = fs.openSync(filePath, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return lines.slice(-maxLines).map((line) => redactDiagText(line, 1024));
  } catch {
    return [];
  }
}

function formatDiagBundleFilename(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const hms = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `airdesk-diag-${ymd}-${hms}.json`;
}

const ALLOWED_PROXY_TUN_SEVERITIES = new Set([
  'none',
  'ok',
  'warn_lan',
  'warn_ipv6',
  'warn_stun',
  'warn_both',
  'unknown',
]);

const ALLOWED_PROXY_CLIENT_IDS = new Set([
  'clash-verge-rev',
  'mihomo-party',
  'flclash',
  'sing-box',
  'v2rayn',
]);

function sanitizeProxyTunSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const routes = raw.routes && typeof raw.routes === 'object' ? raw.routes : {};
  const boolOrNull = (entry) =>
    entry && typeof entry === 'object' && typeof entry.bypassed === 'boolean' ? entry.bypassed : null;
  const safeSeverity =
    typeof raw.severity === 'string' && ALLOWED_PROXY_TUN_SEVERITIES.has(raw.severity)
      ? raw.severity
      : 'unknown';
  const detectedClientIds = Array.isArray(raw.detectedClients)
    ? raw.detectedClients
        .map((c) => (c && typeof c.id === 'string' ? c.id.trim() : ''))
        .filter((id) => id && ALLOWED_PROXY_CLIENT_IDS.has(id))
    : [];
  return {
    supported: Boolean(raw.supported),
    tunDetected: Boolean(raw.tunDetected),
    hasTailscale: Boolean(raw.hasTailscale),
    hasPublicIpv6: Boolean(raw.hasPublicIpv6),
    severity: safeSeverity,
    routes: {
      lanBypassed: boolOrNull(routes.lan),
      tailscaleBypassed: boolOrNull(routes.tailscale),
      cnIpv6Bypassed: boolOrNull(routes.cnIpv6),
      stunIpv6Bypassed: boolOrNull(routes.stunIpv6),
    },
    detectedClientIds,
  };
}

function buildDiagnosticBundle({
  appVersion = '0.0.0',
  userDataDir = '',
  hostSettings = null,
  managedRelayStatus = null,
  tailscaleStatus = null,
  proxyTunStatus = null,
  agentAuditEntries = null,
  streamingDiagnostics = null,
  networkInterfaces = null,
  now = new Date(),
} = {}) {
  let effectiveHostSettings = hostSettings;
  if (!effectiveHostSettings && userDataDir) {
    try {
      const settingsPath = path.join(userDataDir, 'host-settings.json');
      if (fs.existsSync(settingsPath)) {
        effectiveHostSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      }
    } catch {
      effectiveHostSettings = {};
    }
  }

  let recentAudit = Array.isArray(agentAuditEntries) ? agentAuditEntries.slice(-20) : [];
  if (recentAudit.length === 0 && userDataDir) {
    const auditLines = tailRedactedLogLines(path.join(userDataDir, 'agent-audit.jsonl'), 20);
    recentAudit = auditLines.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
  }

  const rawBundle = {
    schemaVersion: 1,
    generatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    app: {
      version: String(appVersion || '0.0.0'),
      electron: process.versions && process.versions.electron ? process.versions.electron : '',
      node: process.versions && process.versions.node ? process.versions.node : '',
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
    },
    hostSettings: sanitizeHostSettings(effectiveHostSettings),
    networkInterfaces: summarizeNetworkInterfaces(networkInterfaces || os.networkInterfaces()),
    managedRelay: sanitizeManagedRelayStatus(managedRelayStatus),
    tailscaleFunnel: sanitizeTailscaleStatus(tailscaleStatus),
    proxyTunSummary: sanitizeProxyTunSummary(proxyTunStatus),
    agentAuditRecent: recentAudit,
    streaming: {
      encoder: streamingDiagnostics && streamingDiagnostics.encoder ? streamingDiagnostics.encoder : null,
      machNative: streamingDiagnostics && streamingDiagnostics.machNative ? streamingDiagnostics.machNative : null,
      machTimeline: Array.isArray(streamingDiagnostics && streamingDiagnostics.machTimeline)
        ? streamingDiagnostics.machTimeline.slice(-120)
        : [],
      mainLoop: streamingDiagnostics && streamingDiagnostics.mainLoop ? streamingDiagnostics.mainLoop : null,
      input: streamingDiagnostics && streamingDiagnostics.input ? streamingDiagnostics.input : null,
      telemetryRecent: userDataDir
        ? tailRedactedLogLines(path.join(userDataDir, 'stream-telemetry.jsonl'), 200)
        : [],
    },
    logs: {
      mainProcessErrors: userDataDir
        ? tailRedactedLogLines(path.join(userDataDir, 'main-process-errors.log'), 100)
        : [],
      mainFreezeDiag: userDataDir
        ? tailRedactedLogLines(path.join(userDataDir, 'main-freeze-diag.log'), 100)
        : [],
    },
  };

  // Final safety net: recursively strip any sensitive keys & redact all string leaves
  return deepSanitizeObject(rawBundle);
}

module.exports = {
  SAFE_HOST_SETTINGS_WHITELIST,
  redactDiagText,
  deepSanitizeObject,
  sanitizeHostSettings,
  sanitizeManagedRelayStatus,
  sanitizeTailscaleStatus,
  sanitizeProxyTunSummary,
  summarizeNetworkInterfaces,
  tailRedactedLogLines,
  formatDiagBundleFilename,
  buildDiagnosticBundle,
};

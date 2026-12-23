/**
 * AirDesk v0.13 Agent Bridge Audit Logger (zero external dependencies).
 *
 * Writes redacted JSONL records to `<userDataDir>/agent-audit.jsonl` with
 * size-based rotation (5MB per file, up to 3 rotated archives).
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ROTATIONS = 3;
const DEFAULT_MAX_MEMORY_ENTRIES = 20;

const REDACTION_PATTERNS = [
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/\b(Authorization\s*:\s*)(?:Basic|Bearer|Token)\s+[^\s,'";]+/gi, '$1[REDACTED]'],
  [/(--?(?:password|passwd|pwd|token|secret|api[-_]?key|access[-_]?key)\s*[=\s]\s*)(?:"[^"]*"|'[^']*'|[^\s&;]+)/gi, '$1[REDACTED]'],
  [/(\b(?:password|passwd|secret|token|api_key|apikey|access_key|localHostToken|AIRDESK_MCP_TOKEN|x-airdesk-token|x-airdesk-pin)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,&;]+)/gi, '$1[REDACTED]'],
  [/airdesk-relay:\/\/[^\s"'`<>)}\]]+/gi, 'airdesk-relay://[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@'],
  [/([A-Za-z]:\\{1,2}Users\\{1,2})[^\\/\s"'`]+/gi, '$1[USER]'],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_KEY]'],
];

function redactSensitiveText(raw, maxLen = 512) {
  let out = String(raw == null ? '' : raw);
  for (const [re, replacement] of REDACTION_PATTERNS) {
    out = out.replace(re, replacement);
  }
  if (out.length > maxLen) {
    return out.slice(0, maxLen) + '...(truncated)';
  }
  return out;
}

function createAgentAuditLogger({
  userDataDir,
  fileName = 'agent-audit.jsonl',
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxRotations = DEFAULT_MAX_ROTATIONS,
  maxMemoryEntries = DEFAULT_MAX_MEMORY_ENTRIES,
} = {}) {
  const logPath = userDataDir ? path.join(userDataDir, fileName) : '';
  const memoryCap = Math.max(1, Math.min(200, Number(maxMemoryEntries) || DEFAULT_MAX_MEMORY_ENTRIES));
  const memoryRing = [];
  const subscribers = new Set();

  function pushMemory(record) {
    memoryRing.push(record);
    if (memoryRing.length > memoryCap) {
      memoryRing.splice(0, memoryRing.length - memoryCap);
    }
  }

  function rotateIfNeeded() {
    if (!logPath) return;
    try {
      if (!fs.existsSync(logPath)) return;
      const st = fs.statSync(logPath);
      if (st.size < maxFileBytes) return;
      for (let i = maxRotations; i >= 1; i -= 1) {
        const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
        const dst = `${logPath}.${i}`;
        if (fs.existsSync(src)) {
          try {
            if (fs.existsSync(dst)) fs.unlinkSync(dst);
          } catch {}
          fs.renameSync(src, dst);
        }
      }
    } catch {
      // Best-effort rotation
    }
  }

  function log(entry = {}) {
    const record = {
      ts: new Date().toISOString(),
      reqId: String(entry.reqId || '').slice(0, 64),
      caller: redactSensitiveText(entry.caller || 'unknown', 96),
      mode: String(entry.mode || 'off').slice(0, 16),
      tool: String(entry.tool || '').slice(0, 64),
      target: redactSensitiveText(entry.target || '', 512),
      ok: Boolean(entry.ok),
      exitCode: typeof entry.exitCode === 'number' ? entry.exitCode : null,
      durationMs: typeof entry.durationMs === 'number' ? Math.max(0, Math.round(entry.durationMs)) : 0,
      truncated: Boolean(entry.truncated),
      errorCode: entry.errorCode ? String(entry.errorCode).slice(0, 64) : null,
      error: entry.error ? redactSensitiveText(entry.error, 256) : null,
    };
    pushMemory(record);
    if (logPath) {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        rotateIfNeeded();
        fs.appendFileSync(logPath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
      } catch {
        // Never crash host execution because of audit write failure
      }
    }
    for (const cb of subscribers) {
      try {
        cb(record);
      } catch {
        // Never break audit logging due to subscriber failure
      }
    }
    return record;
  }

  function getRecentInMemory(limit = memoryCap) {
    const cap = Math.max(1, Math.min(memoryCap, Number(limit) || memoryCap));
    return memoryRing.slice(-cap);
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  }

  function readRecent(limit = 50) {
    if (!logPath || !fs.existsSync(logPath)) return [];
    const cap = Math.max(1, Math.min(500, Number(limit) || 50));
    try {
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
      return lines
        .slice(-cap)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  return {
    logPath,
    log,
    readRecent,
    getRecentInMemory,
    subscribe,
  };
}

module.exports = {
  redactSensitiveText,
  createAgentAuditLogger,
};

/**
 * AirDesk v0.13 Host-side AI Agent Bridge Executor (zero external dependencies).
 *
 * Implements the 9 MVP primitives with strict security guardrails:
 * - Readonly tier: sys_info, list_dir, read_file (line-paginated), remote_screenshot
 * - Full tier: edit_file, write_file, exec, start_job, get_job_output, stop_job
 * - Path safety: empty agentAllowedRoots defaults strictly to os.homedir();
 *   explicit ["*"] allows full disk; sensitive paths (.ssh, .aws, .gnupg, .kube,
 *   .docker/config.json, .git-credentials, AirDesk userDataDir) are ALWAYS blocked
 *   even in readonly mode; non-existent targets walk up to nearest existing ancestor
 *   for fs.realpathSync to defeat symlink escapes without ENOENT.
 * - Process tree termination: Windows `taskkill /PID <pid> /T /F`, POSIX `-pid` SIGKILL.
 * - Bounded output collectors that keep draining pipes after cap to prevent deadlocks.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { redactSensitiveText } = require('./agent-audit.cjs');

const READONLY_TOOLS = new Set(['sys_info', 'list_dir', 'read_file', 'remote_screenshot']);
const CONFIRM_REQUIRED_TOOLS = new Set(['edit_file', 'write_file', 'exec', 'start_job']);
const FULL_ONLY_TOOLS = new Set([
  'edit_file',
  'write_file',
  'exec',
  'start_job',
  'get_job_output',
  'stop_job',
]);

const DEFAULT_CONFIRM_TIMEOUT_MS = 25 * 1000;
const MAX_CONFIRM_QUEUE_SIZE = 4;
const MAX_APPROVAL_TARGET_CHARS = 16384;
const MAX_DIFF_PREVIEW_LINES = 80;
const MAX_DIFF_PREVIEW_READ_BYTES = 2 * 1024 * 1024;

const AGENT_WORKSPACE_PRESETS = Object.freeze({
  readonly_inspect: Object.freeze({
    id: 'readonly_inspect',
    label: '只读巡检（仅查代码与截图，零写入风险）',
    mode: 'readonly',
    allowedCommandPrefixes: [],
  }),
  project_confirm: Object.freeze({
    id: 'project_confirm',
    label: '项目协作审批（限定目录 + 写/执行逐条 Diff 审批 · 推荐）',
    mode: 'confirm',
    allowedCommandPrefixes: [],
  }),
  project_build: Object.freeze({
    id: 'project_build',
    label: '项目白名单构建（限定目录 + 仅放行常用构建/测试命令）',
    mode: 'full',
    allowedCommandPrefixes: ['npm', 'npx', 'node', 'pnpm', 'yarn', 'git', 'flutter', 'dart', 'dotnet', 'cmake', 'pytest', 'python', 'cargo', 'go'],
  }),
  full_dev: Object.freeze({
    id: 'full_dev',
    label: '极客全权开发（完整文件读写 + 完整 Shell）',
    mode: 'full',
    allowedCommandPrefixes: [],
  }),
});

function resolveAgentWorkspacePreset(presetId, { projectDir = '', homeDir = os.homedir() } = {}) {
  const preset = AGENT_WORKSPACE_PRESETS[presetId] || AGENT_WORKSPACE_PRESETS.project_confirm;
  const cleanDir = typeof projectDir === 'string' ? projectDir.trim() : '';
  const allowedRoots = cleanDir ? [cleanDir] : [];
  return {
    presetId: preset.id,
    mode: preset.mode,
    allowedRoots,
    allowedCommandPrefixes: [...preset.allowedCommandPrefixes],
    effectiveRootHint: cleanDir || homeDir,
  };
}

const HIGH_RISK_COMMAND_RULES = [
  { id: 'recursive_delete', label: '递归强制删除', re: /\b(?:rm\s+-[^\n]*r[^\n]*f|rm\s+-[^\n]*f[^\n]*r|remove-item\b[^\n]*-recurse|del\s+\/s|rmdir\s+\/s|rd\s+\/s)\b/i },
  { id: 'pipe_to_shell', label: '远程下载并管道执行', re: /\b(?:curl|wget|iwr|invoke-webrequest|invoke-restmethod)\b[^\n|]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|invoke-expression)\b/i },
  { id: 'encoded_ps', label: 'Base64 混淆命令', re: /\b(?:powershell|pwsh)\b[^\n]*\s-(?:e|enc|encodedcommand)\b/i },
  { id: 'registry_or_disk', label: '系统注册表/磁盘操作', re: /\b(?:reg\s+delete|bcdedit|diskpart|format\s+[a-z]:|mkfs\b|dd\s+if=)\b/i },
  { id: 'privilege_or_account', label: '权限/账户/防火墙改动', re: /\b(?:net\s+user|net\s+localgroup|icacls\b|takeown\b|chmod\s+777|chown\s+-R|netsh\s+advfirewall|sudo\s+)\b/i },
  { id: 'power_or_kill', label: '关机/重启/强杀进程', re: /\b(?:shutdown\b|restart-computer|stop-computer|taskkill\s+\/f)\b/i },
];

function analyzeCommandRisk(command) {
  const raw = typeof command === 'string' ? command : '';
  const flags = [];
  for (const rule of HIGH_RISK_COMMAND_RULES) {
    if (rule.re.test(raw)) {
      flags.push({ id: rule.id, label: rule.label });
    }
  }
  if (raw.length > 320) {
    flags.push({ id: 'long_command', label: `超长命令 (${raw.length} 字符)` });
  }
  if (/(?:&&|\|\||;|\|)/.test(raw)) {
    const chainCount = (raw.match(/(?:&&|\|\||;|\|)/g) || []).length;
    if (chainCount >= 2) {
      flags.push({ id: 'chained_shell', label: `多段串联命令 (${chainCount + 1} 段)` });
    }
  }
  const hasSevere = flags.some((f) => f.id !== 'long_command' && f.id !== 'chained_shell');
  return {
    level: hasSevere || flags.length >= 2 ? 'high' : flags.length > 0 ? 'warn' : 'normal',
    flags,
  };
}

function validateCommandAgainstAllowlist(command, allowedPrefixes) {
  if (!Array.isArray(allowedPrefixes) || allowedPrefixes.length === 0) {
    return { ok: true };
  }
  const trimmed = typeof command === 'string' ? command.trim() : '';
  if (!trimmed) {
    return { ok: false, reason: 'Empty command' };
  }
  // Reject shell chaining / subshell / redirection metacharacters when command allowlist is active
  if (/[;&|`\r\n]|\$\(|>\s*|<\s*/.test(trimmed)) {
    return {
      ok: false,
      reason: 'Command allowlist mode disallows shell chaining, pipes, subshells, or redirection',
    };
  }
  const firstTokenRaw = trimmed.split(/\s+/)[0] || '';
  const firstToken = path.basename(firstTokenRaw.replace(/^["']|["']$/g, '')).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
  const normalizedSet = new Set(
    allowedPrefixes
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => p.trim().replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase())
  );
  if (!normalizedSet.has(firstToken)) {
    return {
      ok: false,
      reason: `Command "${firstToken || firstTokenRaw}" is not in allowed command whitelist (${Array.from(normalizedSet).join(', ')})`,
    };
  }
  return { ok: true, matchedPrefix: firstToken };
}

function buildLineDiffPreview({ tool, filePath = '', oldText = '', newText = '', content = '', maxLines = MAX_DIFF_PREVIEW_LINES } = {}) {
  const cap = Math.max(10, Math.min(200, Number(maxLines) || MAX_DIFF_PREVIEW_LINES));
  const lines = [];
  let addedLines = 0;
  let removedLines = 0;
  let truncated = false;
  let isNewFile = false;

  const pushLine = (prefix, text) => {
    const safeText = redactSensitiveText(String(text || ''), 400);
    if (lines.length < cap) {
      lines.push({ kind: prefix === '+' ? 'add' : prefix === '-' ? 'del' : 'meta', text: `${prefix}${safeText}` });
    } else {
      truncated = true;
    }
  };

  if (tool === 'edit_file') {
    let startLine = 1;
    let matches = 0;
    const safeOldText = typeof oldText === 'string' ? oldText : '';
    try {
      if (safeOldText.length > 0 && filePath && fs.existsSync(filePath)) {
        const st = fs.statSync(filePath);
        if (st.isFile() && st.size <= MAX_DIFF_PREVIEW_READ_BYTES) {
          const original = fs.readFileSync(filePath, 'utf8');
          const idx = original.indexOf(safeOldText);
          if (idx >= 0) {
            startLine = original.slice(0, idx).split(/\r?\n/).length;
            let pos = 0;
            while ((pos = original.indexOf(safeOldText, pos)) !== -1) {
              matches += 1;
              pos += safeOldText.length;
            }
          }
        }
      }
    } catch {}
    const oldArr = String(oldText || '').split(/\r?\n/);
    const newArr = String(newText || '').split(/\r?\n/);
    pushLine('@@ ', `L${startLine} (-${oldArr.length} / +${newArr.length}${matches > 1 ? `, ${matches} 处匹配` : ''}) @@`);
    for (const l of oldArr) {
      removedLines += 1;
      pushLine('-', l);
    }
    for (const l of newArr) {
      addedLines += 1;
      pushLine('+', l);
    }
    return { filePath, isNewFile: false, addedLines, removedLines, truncated, lines };
  }

  if (tool === 'write_file') {
    const nextArr = String(content || '').split(/\r?\n/);
    let prevArr = null;
    let skippedLargeOriginal = false;
    try {
      if (filePath && fs.existsSync(filePath)) {
        const st = fs.statSync(filePath);
        if (st.isFile()) {
          if (st.size <= MAX_DIFF_PREVIEW_READ_BYTES) {
            prevArr = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
          } else {
            skippedLargeOriginal = true;
          }
        }
      }
    } catch {}

    if (skippedLargeOriginal) {
      pushLine('@@ ', `覆写大文件 (>2MB，跳过原文件 Diff，新内容 ${nextArr.length} 行) @@`);
      for (const l of nextArr) {
        addedLines += 1;
        pushLine('+', l);
      }
      return { filePath, isNewFile: false, addedLines, removedLines, truncated, lines };
    }

    if (!prevArr) {
      isNewFile = true;
      pushLine('@@ ', `新文件 (+${nextArr.length} 行) @@`);
      for (const l of nextArr) {
        addedLines += 1;
        pushLine('+', l);
      }
      return { filePath, isNewFile, addedLines, removedLines, truncated, lines };
    }

    let prefixLen = 0;
    const minLen = Math.min(prevArr.length, nextArr.length);
    while (prefixLen < minLen && prevArr[prefixLen] === nextArr[prefixLen]) {
      prefixLen += 1;
    }
    let suffixLen = 0;
    while (
      suffixLen < minLen - prefixLen &&
      prevArr[prevArr.length - 1 - suffixLen] === nextArr[nextArr.length - 1 - suffixLen]
    ) {
      suffixLen += 1;
    }
    const delSlice = prevArr.slice(prefixLen, prevArr.length - suffixLen);
    const addSlice = nextArr.slice(prefixLen, nextArr.length - suffixLen);
    pushLine('@@ ', `L${prefixLen + 1} (-${delSlice.length} / +${addSlice.length}) @@`);
    if (delSlice.length === 0 && addSlice.length === 0) {
      pushLine(' ', '(内容无变化)');
    } else {
      for (const l of delSlice) {
        removedLines += 1;
        pushLine('-', l);
      }
      for (const l of addSlice) {
        addedLines += 1;
        pushLine('+', l);
      }
    }
    return { filePath, isNewFile: false, addedLines, removedLines, truncated, lines };
  }

  return null;
}

function normalizeScreenshotCrop(crop, imgWidth, imgHeight) {
  if (!crop || typeof crop !== 'object') return null;
  const w = Math.floor(Number(imgWidth) || 0);
  const h = Math.floor(Number(imgHeight) || 0);
  if (w < 16 || h < 16) return null;
  const rawX = Number(crop.x);
  const rawY = Number(crop.y);
  const rawW = Number(crop.width);
  const rawH = Number(crop.height);
  if (![rawX, rawY, rawW, rawH].every((n) => Number.isFinite(n))) return null;
  if (rawW <= 0 || rawH <= 0) return null;

  const isNorm =
    typeof crop.normalized === 'boolean'
      ? crop.normalized
      : rawX >= 0 && rawY >= 0 && rawX <= 1 && rawY <= 1 && rawW <= 1 && rawH <= 1;

  let x = isNorm ? Math.round(rawX * w) : Math.round(rawX);
  let y = isNorm ? Math.round(rawY * h) : Math.round(rawY);
  let cw = isNorm ? Math.round(rawW * w) : Math.round(rawW);
  let ch = isNorm ? Math.round(rawH * h) : Math.round(rawH);

  x = Math.max(0, Math.min(w - 16, x));
  y = Math.max(0, Math.min(h - 16, y));
  cw = Math.max(16, Math.min(w - x, cw));
  ch = Math.max(16, Math.min(h - y, ch));
  return { x, y, width: cw, height: ch };
}

const DEFAULT_READ_BYTES = 32 * 1024;
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 30 * 1000;
const MAX_EXEC_TIMEOUT_MS = 120 * 1000;
const DEFAULT_EXEC_OUTPUT_BYTES = 32 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_JOB_TIMEOUT_MS = 600 * 1000;
const MAX_JOB_TIMEOUT_MS = 3600 * 1000;
const MAX_JOB_BUFFER_BYTES = 256 * 1024;
const MAX_CONCURRENT_JOBS = 4;
const DEFAULT_LIST_DEPTH = 1;
const MAX_LIST_DEPTH = 3;
const DEFAULT_LIST_ENTRIES = 200;
const MAX_LIST_ENTRIES = 1000;

function makeErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeComparePath(p, platform = process.platform) {
  const resolved = path.resolve(p);
  const trimmed =
    resolved.length > 1 && /[\\/]$/.test(resolved) && !/^[a-zA-Z]:[\\/]$/.test(resolved)
      ? resolved.slice(0, -1)
      : resolved;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isPathInsideOrEqual(targetNorm, rootNorm, platform = process.platform) {
  if (targetNorm === rootNorm) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = rootNorm.endsWith(sep) ? rootNorm : rootNorm + sep;
  return targetNorm.startsWith(prefix);
}

/**
 * Resolves `targetPath` safely through symlinks even when the target file or
 * nested parent directories do not yet exist (walks up to the nearest existing
 * ancestor, calls fs.realpathSync on that ancestor, then re-joins remaining segments).
 */
function resolvePathWithAncestorRealpath(inputPath) {
  const abs = path.resolve(String(inputPath || ''));
  try {
    return fs.realpathSync(abs);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  const tailSegments = [];
  let cursor = abs;
  while (true) {
    const parent = path.dirname(cursor);
    tailSegments.unshift(path.basename(cursor));
    if (parent === cursor) {
      // Reached filesystem root without finding an existing ancestor
      return abs;
    }
    cursor = parent;
    try {
      const realAncestor = fs.realpathSync(cursor);
      return path.join(realAncestor, ...tailSegments);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
  }
}

function buildSensitiveDenyPaths({ homeDir = os.homedir(), userDataDir = '' } = {}) {
  const candidates = [
    path.join(homeDir, '.ssh'),
    path.join(homeDir, '.aws'),
    path.join(homeDir, '.gnupg'),
    path.join(homeDir, '.kube'),
    path.join(homeDir, '.docker', 'config.json'),
    path.join(homeDir, '.git-credentials'),
    path.join(homeDir, '.npmrc'),
    path.join(homeDir, '.netrc'),
    path.join(homeDir, '.env'),
    path.join(homeDir, '.config', 'gh', 'hosts.yml'),
    path.join(homeDir, '.cursor', 'mcp.json'),
    path.join(homeDir, 'AppData', 'Local', 'Google', 'Chrome', 'User Data'),
    path.join(homeDir, 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data'),
    path.join(homeDir, 'AppData', 'Roaming', 'Mozilla', 'Firefox', 'Profiles'),
    path.join(homeDir, 'AppData', 'Roaming', 'Microsoft', 'Protect'),
    path.join(homeDir, 'AppData', 'Local', 'Microsoft', 'Credentials'),
    path.join(homeDir, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json'),
  ];
  if (userDataDir) {
    candidates.push(userDataDir);
  }
  const normalized = [];
  for (const raw of candidates) {
    try {
      normalized.push(normalizeComparePath(resolvePathWithAncestorRealpath(raw)));
    } catch {
      normalized.push(normalizeComparePath(raw));
    }
  }
  return normalized;
}

function resolveAndValidatePath(
  rawPath,
  { allowedRoots = [], homeDir = os.homedir(), userDataDir = '', platform = process.platform } = {}
) {
  const str = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!str) {
    throw makeErr('INVALID_PATH', 'Path is required');
  }
  const expanded =
    str === '~'
      ? homeDir
      : str.startsWith('~/') || str.startsWith('~\\')
        ? path.join(homeDir, str.slice(2))
        : str;

  const realTarget = resolvePathWithAncestorRealpath(expanded);
  const targetNorm = normalizeComparePath(realTarget, platform);

  // 1. Sensitive path deny-list is ALWAYS enforced (both readonly and full, even with ["*"])
  const denyPaths = buildSensitiveDenyPaths({ homeDir, userDataDir });
  for (const denyNorm of denyPaths) {
    if (isPathInsideOrEqual(targetNorm, denyNorm, platform)) {
      throw makeErr('PATH_SENSITIVE_DENIED', 'Access to sensitive credential directory is blocked');
    }
  }

  // 2. Allowed roots: empty strictly defaults to [homeDir]; explicit ["*"] allows full disk
  const roots = Array.isArray(allowedRoots) ? allowedRoots.filter((r) => typeof r === 'string' && r.trim()) : [];
  if (roots.includes('*')) {
    return realTarget;
  }
  const effectiveRoots = roots.length > 0 ? roots : [homeDir];
  for (const root of effectiveRoots) {
    const expandedRoot =
      root === '~'
        ? homeDir
        : root.startsWith('~/') || root.startsWith('~\\')
          ? path.join(homeDir, root.slice(2))
          : root;
    const realRoot = resolvePathWithAncestorRealpath(expandedRoot);
    const rootNorm = normalizeComparePath(realRoot, platform);
    if (isPathInsideOrEqual(targetNorm, rootNorm, platform)) {
      return realTarget;
    }
  }

  throw makeErr('PATH_OUT_OF_BOUNDS', `Path is outside allowed roots: ${str}`);
}

/**
 * Bounded UTF-8 output collector. Keeps draining incoming chunks after hitting
 * `maxBytes` so child processes never deadlock on full stdout/stderr pipes.
 */
function createBoundedOutputCollector(maxBytes = DEFAULT_EXEC_OUTPUT_BYTES) {
  const cap = Math.max(1024, Math.min(MAX_EXEC_OUTPUT_BYTES, Number(maxBytes) || DEFAULT_EXEC_OUTPUT_BYTES));
  const chunks = [];
  let storedBytes = 0;
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      totalBytes += buf.length;
      if (storedBytes >= cap) {
        truncated = true;
        return;
      }
      const remaining = cap - storedBytes;
      if (buf.length <= remaining) {
        chunks.push(buf);
        storedBytes += buf.length;
      } else {
        chunks.push(buf.subarray(0, remaining));
        storedBytes += remaining;
        truncated = true;
      }
    },
    result() {
      return {
        text: Buffer.concat(chunks).toString('utf8'),
        totalBytes,
        returnedBytes: storedBytes,
        truncated,
      };
    },
  };
}

function killProcessTree(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      return;
    } catch {
      // Fallback to direct kill if process already exited or taskkill unavailable
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return;
  } catch {}
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

const ESSENTIAL_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'SYSTEMDRIVE',
  'NODE_ENV',
]);
const SENSITIVE_ENV_KEY_RE = /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL)/i;

function buildSanitizedChildEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (ESSENTIAL_ENV_KEYS.has(k.toUpperCase()) || !SENSITIVE_ENV_KEY_RE.test(k)) {
      out[k] = v;
    }
  }
  return out;
}

function spawnShellCommand(command, { cwd, platform = process.platform } = {}) {
  const env = buildSanitizedChildEnv(process.env);
  if (platform === 'win32') {
    return spawn(command, {
      cwd,
      env,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return spawn('/bin/sh', ['-c', command], {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function atomicWriteTextFile(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function createAgentExecutor({
  getPolicy,
  userDataDir = '',
  homeDir = os.homedir(),
  auditLogger = null,
  captureScreenshot = null,
  onStatusChanged = null,
  requestToolApproval = null,
  confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
  maxConfirmQueue = MAX_CONFIRM_QUEUE_SIZE,
  maxReadSourceBytes = MAX_READ_SOURCE_BYTES,
  maxWriteBytes = MAX_WRITE_BYTES,
  platform = process.platform,
} = {}) {
  const activeExecChildren = new Set(); // Set<{ child, pid }>
  const activeTools = new Map(); // reqId -> { reqId, tool, target, startedAt }
  const jobs = new Map(); // jobId -> { id, command, cwd, pid, child, status, exitCode, startedAt, finishedAt, chunks, totalBytes, baseOffset, timer }
  const effectiveConfirmTimeoutMs = Math.max(100, Math.min(120 * 1000, Number(confirmTimeoutMs) || DEFAULT_CONFIRM_TIMEOUT_MS));
  const effectiveMaxConfirmQueue = Math.max(1, Math.min(16, Number(maxConfirmQueue) || MAX_CONFIRM_QUEUE_SIZE));
  const approvalQueue = [];
  let activeApproval = null;
  let paused = false;
  let pauseReason = '';

  function readPolicy() {
    const raw = typeof getPolicy === 'function' ? getPolicy() : {};
    const mode =
      raw && (raw.mode === 'readonly' || raw.mode === 'confirm' || raw.mode === 'full')
        ? raw.mode
        : 'off';
    const allowedRoots = Array.isArray(raw && raw.allowedRoots) ? raw.allowedRoots : [];
    const allowedCommandPrefixes = Array.isArray(raw && raw.allowedCommandPrefixes)
      ? raw.allowedCommandPrefixes
      : [];
    return { mode, allowedRoots, allowedCommandPrefixes };
  }

  function setPaused(nextPaused, reason = '') {
    paused = Boolean(nextPaused);
    pauseReason = paused ? String(reason || 'manual_pause') : '';
    emitStatus();
    return { paused, pauseReason };
  }

  function isPaused() {
    return paused;
  }

  function cancelPendingApprovals(reason = 'cancelled') {
    let cancelledCount = 0;
    const queued = approvalQueue.splice(0, approvalQueue.length);
    for (const item of queued) {
      cancelledCount += 1;
      item.settleReject(makeErr('CONFIRM_CANCELLED', `Approval cancelled (${reason})`));
    }
    if (activeApproval) {
      cancelledCount += 1;
      const cur = activeApproval;
      activeApproval = null;
      try {
        cur.itemAbort.abort();
      } catch {}
      cur.settleReject(makeErr('CONFIRM_CANCELLED', `Approval cancelled (${reason})`));
      if (typeof cur.finish === 'function') cur.finish();
    }
    return cancelledCount;
  }

  function pumpApprovalQueue() {
    if (activeApproval || approvalQueue.length === 0) return;
    const item = approvalQueue.shift();
    if (!item || item.settled) {
      pumpApprovalQueue();
      return;
    }
    activeApproval = item;
    let timedOut = false;
    let finished = false;
    let timer = null;

    const finishItem = () => {
      if (finished) return;
      finished = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (activeApproval === item) {
        activeApproval = null;
      }
      pumpApprovalQueue();
    };
    item.finish = finishItem;

    timer = setTimeout(() => {
      timedOut = true;
      try {
        item.itemAbort.abort();
      } catch {}
      item.settleReject(makeErr('CONFIRM_TIMEOUT', 'Host approval timed out'));
      finishItem();
    }, effectiveConfirmTimeoutMs);

    Promise.resolve()
      .then(() =>
        requestToolApproval({
          confirmId: item.confirmId,
          reqId: item.reqId,
          tool: item.tool,
          target: item.target,
          targetTruncated: item.targetTruncated,
          detail: item.detail,
          risk: item.risk,
          diffPreview: item.diffPreview,
          caller: item.caller,
          timeoutMs: effectiveConfirmTimeoutMs,
          signal: item.itemAbort.signal,
        })
      )
      .then((res) => {
        if (item.settled) return;
        if (res && res.approved === true) {
          item.settleResolve();
          return;
        }
        const code = res && typeof res.code === 'string' ? res.code : '';
        if (timedOut || code === 'CONFIRM_TIMEOUT') {
          item.settleReject(makeErr('CONFIRM_TIMEOUT', (res && res.reason) || 'Host approval timed out'));
          return;
        }
        if (code === 'CONFIRM_CANCELLED') {
          item.settleReject(makeErr('CONFIRM_CANCELLED', (res && res.reason) || 'Host approval cancelled'));
          return;
        }
        item.settleReject(
          makeErr('CONFIRM_DENIED', (res && res.reason) || 'Host user denied tool execution')
        );
      })
      .catch((err) => {
        if (item.settled) return;
        if (timedOut) {
          item.settleReject(makeErr('CONFIRM_TIMEOUT', 'Host approval timed out'));
        } else if (err && err.code) {
          item.settleReject(err);
        } else {
          item.settleReject(makeErr('CONFIRM_DENIED', (err && err.message) || 'Approval failed'));
        }
      })
      .finally(finishItem);
  }

  function enqueueToolApproval({ reqId, tool, target, detail, risk = null, diffPreview = null, caller, signal }) {
    if (typeof requestToolApproval !== 'function') {
      return Promise.reject(
        makeErr('CONFIRM_UNAVAILABLE', 'Host interactive approval handler is unavailable')
      );
    }
    if (signal && signal.aborted) {
      return Promise.reject(makeErr('CONFIRM_CANCELLED', 'Approval request was cancelled'));
    }
    const pendingCount = (activeApproval ? 1 : 0) + approvalQueue.length;
    if (pendingCount >= effectiveMaxConfirmQueue) {
      return Promise.reject(
        makeErr(
          'CONFIRM_QUEUE_FULL',
          `Approval queue full (max ${effectiveMaxConfirmQueue} pending requests)`
        )
      );
    }

    return new Promise((resolve, reject) => {
      const confirmId = 'cfm_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
      const itemAbort = new AbortController();
      const rawTargetStr = String(target || '');
      const fullTarget = redactSensitiveText(rawTargetStr, MAX_APPROVAL_TARGET_CHARS);
      const item = {
        confirmId,
        reqId: String(reqId || ''),
        tool: String(tool || ''),
        target: fullTarget,
        targetTruncated: rawTargetStr.length > MAX_APPROVAL_TARGET_CHARS,
        detail: redactSensitiveText(detail || '', 1024),
        risk,
        diffPreview,
        caller: redactSensitiveText(caller || 'remote', 96),
        itemAbort,
        settled: false,
        settleResolve: () => {},
        settleReject: () => {},
      };

      const onCallerAbort = () => {
        const idx = approvalQueue.indexOf(item);
        if (idx >= 0) approvalQueue.splice(idx, 1);
        try {
          itemAbort.abort();
        } catch {}
        item.settleReject(makeErr('CONFIRM_CANCELLED', 'Approval cancelled by caller'));
        if (typeof item.finish === 'function') item.finish();
      };

      const cleanupSignal = () => {
        if (signal && typeof signal.removeEventListener === 'function') {
          try {
            signal.removeEventListener('abort', onCallerAbort);
          } catch {}
        }
      };

      item.settleResolve = () => {
        if (item.settled) return;
        item.settled = true;
        cleanupSignal();
        resolve();
      };
      item.settleReject = (err) => {
        if (item.settled) return;
        item.settled = true;
        cleanupSignal();
        reject(err);
      };

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }

      approvalQueue.push(item);
      pumpApprovalQueue();
    });
  }

  function getStatus() {
    let runningJobs = 0;
    const runningJobSummaries = [];
    for (const j of jobs.values()) {
      if (j.status === 'running') {
        runningJobs += 1;
        runningJobSummaries.push({
          jobId: j.id,
          command: redactSensitiveText(j.command || '', 120),
          startedAt: j.startedAt,
        });
      }
    }
    const { mode } = readPolicy();
    return {
      mode,
      paused,
      pauseReason,
      activeExecs: activeExecChildren.size,
      runningJobs,
      totalJobs: jobs.size,
      pendingApprovals: (activeApproval ? 1 : 0) + approvalQueue.length,
      activeTools: Array.from(activeTools.values()).slice(0, 8),
      runningJobSummaries: runningJobSummaries.slice(0, 4),
    };
  }

  function emitStatus() {
    if (typeof onStatusChanged === 'function') {
      try {
        onStatusChanged(getStatus());
      } catch {}
    }
  }

  function killAll(reason = 'emergency_stop') {
    cancelPendingApprovals(reason);
    let killed = 0;
    for (const entry of Array.from(activeExecChildren)) {
      activeExecChildren.delete(entry);
      if (entry.pid) {
        killProcessTree(entry.pid, platform);
        killed += 1;
      }
    }
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        if (job.timer) {
          clearTimeout(job.timer);
          job.timer = null;
        }
        job.status = 'killed';
        job.finishedAt = Date.now();
        job.killReason = reason;
        if (job.pid) {
          killProcessTree(job.pid, platform);
          killed += 1;
        }
      }
    }
    emitStatus();
    return { killed, reason };
  }

  async function handleSysInfo(policy) {
    const effectiveRoots =
      policy.allowedRoots.includes('*')
        ? ['*']
        : policy.allowedRoots.length > 0
          ? policy.allowedRoots
          : [homeDir];
    return {
      platform,
      arch: process.arch,
      hostname: os.hostname(),
      release: os.release(),
      cpus: os.cpus().length,
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      uptimeSec: Math.round(os.uptime()),
      homeDir,
      allowedRoots: effectiveRoots,
      agentMode: policy.mode,
      status: getStatus(),
    };
  }

  async function handleListDir(args, policy) {
    const targetPath = resolveAndValidatePath(args.path || homeDir, {
      allowedRoots: policy.allowedRoots,
      homeDir,
      userDataDir,
      platform,
    });
    const maxDepth = Math.max(1, Math.min(MAX_LIST_DEPTH, Number(args.depth) || DEFAULT_LIST_DEPTH));
    const maxEntries = Math.max(
      1,
      Math.min(MAX_LIST_ENTRIES, Number(args.maxEntries) || DEFAULT_LIST_ENTRIES)
    );
    const denyPaths = buildSensitiveDenyPaths({ homeDir, userDataDir });
    const entries = [];
    let truncated = false;

    function walk(dir, depth) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      let items;
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        const full = path.join(dir, item.name);
        const norm = normalizeComparePath(full, platform);
        if (denyPaths.some((d) => isPathInsideOrEqual(norm, d, platform))) {
          continue;
        }
        let size = null;
        if (item.isFile()) {
          try {
            size = fs.statSync(full).size;
          } catch {}
        }
        entries.push({
          name: item.name,
          path: full,
          type: item.isDirectory() ? 'dir' : item.isSymbolicLink() ? 'symlink' : 'file',
          size,
        });
        if (item.isDirectory() && depth < maxDepth) {
          walk(full, depth + 1);
        }
      }
    }

    const st = fs.statSync(targetPath);
    if (!st.isDirectory()) {
      throw makeErr('NOT_A_DIRECTORY', 'Target path is not a directory');
    }
    walk(targetPath, 1);
    return { path: targetPath, entries, count: entries.length, truncated };
  }

  async function handleReadFile(args, policy) {
    const targetPath = resolveAndValidatePath(args.path, {
      allowedRoots: policy.allowedRoots,
      homeDir,
      userDataDir,
      platform,
    });
    const st = fs.statSync(targetPath);
    if (!st.isFile()) {
      throw makeErr('NOT_A_FILE', 'Target path is not a regular file');
    }
    if (st.size > maxReadSourceBytes) {
      throw makeErr(
        'FILE_TOO_LARGE',
        `File size (${st.size} bytes) exceeds read_file source limit (${maxReadSourceBytes} bytes)`
      );
    }
    const maxBytes = Math.max(
      1024,
      Math.min(MAX_READ_BYTES, Number(args.maxBytes) || DEFAULT_READ_BYTES)
    );
    const rawText = fs.readFileSync(targetPath, 'utf8');
    const lines = rawText.split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = Math.max(1, Number(args.startLine) || 1);
    const requestedEnd = args.endLine ? Math.min(totalLines, Math.max(startLine, Number(args.endLine))) : totalLines;

    const selected = [];
    let usedBytes = 0;
    let truncated = false;
    let actualEndLine = startLine - 1;
    for (let ln = startLine; ln <= requestedEnd; ln += 1) {
      const lineStr = lines[ln - 1];
      const lineBytes = Buffer.byteLength(lineStr, 'utf8') + (selected.length > 0 ? 1 : 0);
      if (usedBytes + lineBytes > maxBytes) {
        if (selected.length === 0) {
          // Single line exceeds maxBytes: return UTF-8 prefix safely
          selected.push(Buffer.from(lineStr, 'utf8').subarray(0, maxBytes).toString('utf8'));
          usedBytes = maxBytes;
          actualEndLine = ln;
        }
        truncated = true;
        break;
      }
      selected.push(lineStr);
      usedBytes += lineBytes;
      actualEndLine = ln;
    }

    return {
      path: targetPath,
      totalLines,
      startLine,
      endLine: actualEndLine,
      content: selected.join('\n'),
      returnedBytes: usedBytes,
      truncated: truncated || actualEndLine < totalLines,
    };
  }

  async function handleRemoteScreenshot(args) {
    if (typeof captureScreenshot !== 'function') {
      throw makeErr('SCREENSHOT_UNAVAILABLE', 'Screenshot provider not configured');
    }
    const maxWidth = Math.max(320, Math.min(1920, Number(args.maxWidth) || 1280));
    const quality = Math.max(30, Math.min(95, Number(args.quality) || 75));
    const displayId = typeof args.displayId === 'string' ? args.displayId : '';
    const crop = args.crop && typeof args.crop === 'object' ? args.crop : null;
    return captureScreenshot({ displayId, maxWidth, quality, crop });
  }

  async function handleEditFile(args, policy) {
    const targetPath = resolveAndValidatePath(args.path, {
      allowedRoots: policy.allowedRoots,
      homeDir,
      userDataDir,
      platform,
    });
    const oldText = typeof args.oldText === 'string' ? args.oldText : '';
    const newText = typeof args.newText === 'string' ? args.newText : null;
    if (!oldText || newText === null) {
      throw makeErr('INVALID_ARGS', 'edit_file requires non-empty oldText and string newText');
    }
    const expectedMatches = Math.max(1, Number(args.expectedMatches) || 1);
    const st = fs.statSync(targetPath);
    if (!st.isFile()) {
      throw makeErr('NOT_A_FILE', 'Target path is not a regular file');
    }
    if (st.size > maxWriteBytes) {
      throw makeErr(
        'FILE_TOO_LARGE',
        `Source file size (${st.size} bytes) exceeds edit_file limit (${maxWriteBytes} bytes)`
      );
    }
    const original = fs.readFileSync(targetPath, 'utf8');
    let matchCount = 0;
    let idx = 0;
    while ((idx = original.indexOf(oldText, idx)) !== -1) {
      matchCount += 1;
      idx += oldText.length;
    }
    if (matchCount !== expectedMatches) {
      throw makeErr(
        'EDIT_MATCH_MISMATCH',
        `Expected ${expectedMatches} match(es) for oldText, found ${matchCount}`
      );
    }
    const updated = original.split(oldText).join(newText);
    const updatedBytes = Buffer.byteLength(updated, 'utf8');
    if (updatedBytes > maxWriteBytes) {
      throw makeErr('FILE_TOO_LARGE', `Resulting file exceeds ${maxWriteBytes} bytes`);
    }
    atomicWriteTextFile(targetPath, updated);
    return { path: targetPath, matchesReplaced: matchCount, bytes: updatedBytes };
  }

  async function handleWriteFile(args, policy) {
    const targetPath = resolveAndValidatePath(args.path, {
      allowedRoots: policy.allowedRoots,
      homeDir,
      userDataDir,
      platform,
    });
    if (typeof args.content !== 'string') {
      throw makeErr('INVALID_ARGS', 'write_file requires string content');
    }
    const bytes = Buffer.byteLength(args.content, 'utf8');
    if (bytes > maxWriteBytes) {
      throw makeErr('FILE_TOO_LARGE', `write_file content exceeds ${maxWriteBytes} bytes`);
    }
    const mode = args.mode === 'create_only' ? 'create_only' : 'overwrite';
    if (mode === 'create_only' && fs.existsSync(targetPath)) {
      throw makeErr('FILE_EXISTS', 'Target file already exists (mode=create_only)');
    }
    if (args.createDirs) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    }
    atomicWriteTextFile(targetPath, args.content);
    return { path: targetPath, bytes };
  }

  async function handleExec(args, policy, signal) {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command) {
      throw makeErr('INVALID_ARGS', 'exec requires a non-empty command');
    }
    const cmdCheck = validateCommandAgainstAllowlist(command, policy.allowedCommandPrefixes);
    if (!cmdCheck.ok) {
      throw makeErr('COMMAND_NOT_ALLOWED', cmdCheck.reason);
    }
    const cwd = resolveAndValidatePath(args.cwd || homeDir, {
      allowedRoots: policy.allowedRoots,
      homeDir,
      userDataDir,
      platform,
    });
    const timeoutMs = Math.max(
      1000,
      Math.min(MAX_EXEC_TIMEOUT_MS, Number(args.timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS)
    );
    const maxOutputBytes = Math.max(
      1024,
      Math.min(MAX_EXEC_OUTPUT_BYTES, Number(args.maxOutputBytes) || DEFAULT_EXEC_OUTPUT_BYTES)
    );

    const stdoutCol = createBoundedOutputCollector(maxOutputBytes);
    const stderrCol = createBoundedOutputCollector(maxOutputBytes);
    const child = spawnShellCommand(command, { cwd, platform });
    const entry = { child, pid: child.pid };
    activeExecChildren.add(entry);
    emitStatus();

    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let cancelled = false;

      const finish = (cb) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch {}
        }
        activeExecChildren.delete(entry);
        emitStatus();
        cb();
      };

      const onAbort = () => {
        cancelled = true;
        if (entry.pid) killProcessTree(entry.pid, platform);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        timedOut = true;
        if (entry.pid) killProcessTree(entry.pid, platform);
      }, timeoutMs);

      child.stdout.on('data', (chunk) => stdoutCol.push(chunk));
      child.stderr.on('data', (chunk) => stderrCol.push(chunk));

      child.on('error', (err) => {
        finish(() => reject(makeErr('EXEC_SPAWN_ERROR', err.message)));
      });

      child.on('close', (code) => {
        const out = stdoutCol.result();
        const err = stderrCol.result();
        const truncated = out.truncated || err.truncated;
        finish(() => {
          if (cancelled) {
            reject(makeErr('CANCELLED', 'Command execution cancelled'));
            return;
          }
          resolve({
            cwd,
            exitCode: typeof code === 'number' ? code : -1,
            timedOut,
            stdout: out.text,
            stderr: err.text,
            stdoutTotalBytes: out.totalBytes,
            stderrTotalBytes: err.totalBytes,
            truncated,
            hint: truncated
              ? 'Output exceeded cap and was truncated; redirect to a file and paginate with read_file.'
              : null,
          });
        });
      });
    });
  }

  function appendJobOutput(job, chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    job.chunks.push(buf);
    job.bufferedBytes += buf.length;
    job.totalBytes += buf.length;
    while (job.bufferedBytes > MAX_JOB_BUFFER_BYTES && job.chunks.length > 0) {
      const removed = job.chunks.shift();
      job.bufferedBytes -= removed.length;
      job.baseOffset += removed.length;
    }
  }

  async function handleStartJob(args, policy) {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command) {
      throw makeErr('INVALID_ARGS', 'start_job requires a non-empty command');
    }
    const cmdCheck = validateCommandAgainstAllowlist(command, policy.allowedCommandPrefixes);
    if (!cmdCheck.ok) {
      throw makeErr('COMMAND_NOT_ALLOWED', cmdCheck.reason);
    }
    let runningCount = 0;
    for (const j of jobs.values()) {
      if (j.status === 'running') runningCount += 1;
    }
    if (runningCount >= MAX_CONCURRENT_JOBS) {
      throw makeErr('TOO_MANY_JOBS', `Max ${MAX_CONCURRENT_JOBS} concurrent jobs reached`);
    }
    const cwd = resolveAndValidatePath(args.cwd || homeDir, {
      allowedRoots: policy.allowedRoots,
      homeDir,
      userDataDir,
      platform,
    });
    const timeoutMs = Math.max(
      1000,
      Math.min(MAX_JOB_TIMEOUT_MS, Number(args.timeoutMs) || DEFAULT_JOB_TIMEOUT_MS)
    );

    const jobId = 'job_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
    const child = spawnShellCommand(command, { cwd, platform });
    const job = {
      id: jobId,
      command,
      cwd,
      pid: child.pid,
      child,
      status: 'running',
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
      chunks: [],
      bufferedBytes: 0,
      totalBytes: 0,
      baseOffset: 0,
      timer: null,
    };

    job.timer = setTimeout(() => {
      if (job.status === 'running') {
        job.status = 'timed_out';
        job.finishedAt = Date.now();
        if (job.pid) killProcessTree(job.pid, platform);
        emitStatus();
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => appendJobOutput(job, chunk));
    child.stderr.on('data', (chunk) => appendJobOutput(job, chunk));
    child.on('error', (err) => {
      if (job.timer) clearTimeout(job.timer);
      job.status = 'error';
      job.finishedAt = Date.now();
      appendJobOutput(job, `\n[spawn error] ${err.message}\n`);
      emitStatus();
    });
    child.on('close', (code) => {
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      if (job.status === 'running') {
        job.status = 'exited';
      }
      job.exitCode = typeof code === 'number' ? code : -1;
      job.finishedAt = Date.now();
      emitStatus();
    });

    jobs.set(jobId, job);
    // Keep at most 24 finished jobs in history
    if (jobs.size > 28) {
      for (const [oldId, oldJob] of jobs.entries()) {
        if (oldJob.status !== 'running') {
          jobs.delete(oldId);
          if (jobs.size <= 24) break;
        }
      }
    }
    emitStatus();
    return { jobId, pid: child.pid, cwd, status: job.status, timeoutMs };
  }

  async function handleGetJobOutput(args) {
    const jobId = typeof args.jobId === 'string' ? args.jobId : '';
    const job = jobs.get(jobId);
    if (!job) {
      throw makeErr('JOB_NOT_FOUND', `Job not found: ${jobId}`);
    }
    const maxBytes = Math.max(
      1024,
      Math.min(MAX_READ_BYTES, Number(args.maxBytes) || DEFAULT_READ_BYTES)
    );
    const fullBuf = Buffer.concat(job.chunks);
    const reqOffset = Math.max(job.baseOffset, Number(args.offset) || 0);
    const relStart = Math.min(fullBuf.length, Math.max(0, reqOffset - job.baseOffset));
    const relEnd = Math.min(fullBuf.length, relStart + maxBytes);
    const slice = fullBuf.subarray(relStart, relEnd);
    const nextOffset = job.baseOffset + relEnd;
    return {
      jobId: job.id,
      status: job.status,
      exitCode: job.exitCode,
      offset: job.baseOffset + relStart,
      nextOffset,
      totalBytes: job.totalBytes,
      baseOffset: job.baseOffset,
      hasMore: nextOffset < job.totalBytes,
      output: slice.toString('utf8'),
    };
  }

  async function handleStopJob(args) {
    const jobId = typeof args.jobId === 'string' ? args.jobId : '';
    const job = jobs.get(jobId);
    if (!job) {
      throw makeErr('JOB_NOT_FOUND', `Job not found: ${jobId}`);
    }
    if (job.status === 'running') {
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      job.status = 'killed';
      job.finishedAt = Date.now();
      if (job.pid) {
        killProcessTree(job.pid, platform);
      }
      emitStatus();
    }
    return { jobId: job.id, status: job.status, exitCode: job.exitCode };
  }

  async function execute({ reqId = '', tool = '', args = {}, caller = 'remote', signal = null } = {}) {
    const startedAt = Date.now();
    const policy = readPolicy();
    let effectivePolicy = policy;
    const safeArgs = args && typeof args === 'object' ? args : {};
    const targetHint = safeArgs.command || safeArgs.path || safeArgs.jobId || '';

    const recordAudit = (ok, resultOrErr) => {
      if (!auditLogger) return;
      auditLogger.log({
        reqId,
        caller,
        mode: policy.mode,
        tool,
        target: targetHint,
        ok,
        exitCode: ok && resultOrErr && typeof resultOrErr.exitCode === 'number' ? resultOrErr.exitCode : null,
        durationMs: Date.now() - startedAt,
        truncated: Boolean(ok && resultOrErr && resultOrErr.truncated),
        errorCode: !ok && resultOrErr && resultOrErr.code ? resultOrErr.code : null,
        error: !ok && resultOrErr ? resultOrErr.message : null,
      });
    };

    try {
      if (policy.mode === 'off') {
        throw makeErr('AGENT_BRIDGE_DISABLED', 'AI Agent Bridge is disabled on host');
      }
      if (!READONLY_TOOLS.has(tool) && !FULL_ONLY_TOOLS.has(tool)) {
        throw makeErr('UNKNOWN_TOOL', `Unknown agent tool: ${tool}`);
      }
      if (FULL_ONLY_TOOLS.has(tool) && policy.mode !== 'full' && policy.mode !== 'confirm') {
        throw makeErr(
          'PERMISSION_DENIED',
          `Tool "${tool}" requires full or confirm mode (current mode: ${policy.mode})`
        );
      }
      if (paused && FULL_ONLY_TOOLS.has(tool) && tool !== 'stop_job' && tool !== 'get_job_output') {
        throw makeErr(
          'AGENT_PAUSED',
          `AI execution is paused by host user (${pauseReason || 'manual_pause'})`
        );
      }

      if (policy.mode === 'confirm' && CONFIRM_REQUIRED_TOOLS.has(tool)) {
        // Red Line 1: ALWAYS validate path / sensitive-directory denylist BEFORE prompting user!
        let approvalTarget = targetHint;
        let approvalDetail = '';
        let approvalRisk = null;
        let approvalDiff = null;
        if (tool === 'write_file' || tool === 'edit_file') {
          if (tool === 'edit_file') {
            if (
              typeof safeArgs.oldText !== 'string' ||
              safeArgs.oldText.length === 0 ||
              typeof safeArgs.newText !== 'string'
            ) {
              throw makeErr('INVALID_ARGS', 'edit_file requires non-empty oldText and string newText');
            }
          } else if (typeof safeArgs.content !== 'string') {
            throw makeErr('INVALID_ARGS', 'write_file requires string content');
          }
          const validatedPath = resolveAndValidatePath(safeArgs.path, {
            allowedRoots: policy.allowedRoots,
            homeDir,
            userDataDir,
            platform,
          });
          approvalTarget = validatedPath;
          approvalDetail =
            tool === 'write_file'
              ? `写入文件 (${Buffer.byteLength(String(safeArgs.content || ''), 'utf8')} bytes)`
              : `局部修改文件`;
          approvalDiff = buildLineDiffPreview({
            tool,
            filePath: validatedPath,
            oldText: safeArgs.oldText,
            newText: safeArgs.newText,
            content: safeArgs.content,
          });
        } else if (tool === 'exec' || tool === 'start_job') {
          const cmd = typeof safeArgs.command === 'string' ? safeArgs.command.trim() : '';
          if (!cmd) {
            throw makeErr('INVALID_ARGS', `${tool} requires a non-empty command`);
          }
          const cmdCheck = validateCommandAgainstAllowlist(cmd, policy.allowedCommandPrefixes);
          if (!cmdCheck.ok) {
            throw makeErr('COMMAND_NOT_ALLOWED', cmdCheck.reason);
          }
          const validatedCwd = resolveAndValidatePath(safeArgs.cwd || homeDir, {
            allowedRoots: policy.allowedRoots,
            homeDir,
            userDataDir,
            platform,
          });
          approvalTarget = cmd;
          approvalDetail = `工作目录：${validatedCwd}`;
          approvalRisk = analyzeCommandRisk(cmd);
        }

        await enqueueToolApproval({
          reqId,
          tool,
          target: approvalTarget,
          detail: approvalDetail,
          risk: approvalRisk,
          diffPreview: approvalDiff,
          caller,
          signal,
        });

        // Re-check effective policy after user approval in case channel was cut or allowedRoots narrowed during prompt
        const postPolicy = readPolicy();
        if (postPolicy.mode !== 'confirm' && postPolicy.mode !== 'full') {
          throw makeErr('CONFIRM_CANCELLED', 'AI Agent Bridge mode changed during approval');
        }
        if (paused) {
          throw makeErr('AGENT_PAUSED', 'AI execution was paused during approval');
        }
        effectivePolicy = postPolicy;
      }

      const trackKey = reqId || `tool_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      activeTools.set(trackKey, {
        reqId: trackKey,
        tool,
        target: redactSensitiveText(targetHint || '', 120),
        startedAt,
      });
      emitStatus();
      let result;
      try {
        if (tool === 'sys_info') result = await handleSysInfo(effectivePolicy);
        else if (tool === 'list_dir') result = await handleListDir(safeArgs, effectivePolicy);
        else if (tool === 'read_file') result = await handleReadFile(safeArgs, effectivePolicy);
        else if (tool === 'remote_screenshot') result = await handleRemoteScreenshot(safeArgs);
        else if (tool === 'edit_file') result = await handleEditFile(safeArgs, effectivePolicy);
        else if (tool === 'write_file') result = await handleWriteFile(safeArgs, effectivePolicy);
        else if (tool === 'exec') result = await handleExec(safeArgs, effectivePolicy, signal);
        else if (tool === 'start_job') result = await handleStartJob(safeArgs, effectivePolicy);
        else if (tool === 'get_job_output') result = await handleGetJobOutput(safeArgs);
        else if (tool === 'stop_job') result = await handleStopJob(safeArgs);
      } finally {
        activeTools.delete(trackKey);
        emitStatus();
      }

      recordAudit(true, result);
      return result;
    } catch (err) {
      recordAudit(false, err);
      throw err;
    }
  }

  return {
    execute,
    killAll,
    cancelPendingApprovals,
    setPaused,
    isPaused,
    getStatus,
  };
}

module.exports = {
  READONLY_TOOLS,
  CONFIRM_REQUIRED_TOOLS,
  FULL_ONLY_TOOLS,
  DEFAULT_CONFIRM_TIMEOUT_MS,
  MAX_CONFIRM_QUEUE_SIZE,
  AGENT_WORKSPACE_PRESETS,
  resolveAgentWorkspacePreset,
  analyzeCommandRisk,
  validateCommandAgainstAllowlist,
  buildLineDiffPreview,
  normalizeScreenshotCrop,
  resolvePathWithAncestorRealpath,
  resolveAndValidatePath,
  buildSensitiveDenyPaths,
  createBoundedOutputCollector,
  killProcessTree,
  createAgentExecutor,
};

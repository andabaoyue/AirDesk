export const VIEWER_PRESET_GROUPS = Object.freeze([
  {
    id: 'lan',
    label: '局域网 / 高速宽带',
    presetIds: ['lan_ultra', 'lan_2k', 'smooth'],
  },
  {
    id: 'wan',
    label: '异地公网 / 蜂窝',
    presetIds: ['wan_game', 'office', 'wan_eco'],
  },
]);

export const VIEWER_SCENE_PRESETS = Object.freeze({
  lan_ultra: {
    id: 'lan_ultra',
    group: 'lan',
    label: '原画极致 (原生 60fps · 35M · 0ms)',
    resolution: 'native',
    fps: 60,
    maxBitrateKbps: 35000,
    contentHint: 'detail',
    latencyMode: 'ultra_low',
  },
  lan_2k: {
    id: 'lan_2k',
    group: 'lan',
    label: '2K 高帧 (2K 60fps · 24M · 0ms)',
    resolution: '1440p',
    fps: 60,
    maxBitrateKbps: 24000,
    contentHint: 'detail',
    latencyMode: 'ultra_low',
  },
  smooth: {
    id: 'smooth',
    group: 'lan',
    label: '1080p 高帧 (1080p 60fps · 16M · 0ms)',
    resolution: '1080p',
    fps: 60,
    maxBitrateKbps: 16000,
    contentHint: 'detail',
    latencyMode: 'ultra_low',
  },
  wan_game: {
    id: 'wan_game',
    group: 'wan',
    label: '异地高帧 (1080p 60fps · 12M · 10ms)',
    resolution: '1080p',
    fps: 60,
    maxBitrateKbps: 12000,
    contentHint: 'detail',
    latencyMode: 'wan_low',
  },
  office: {
    id: 'office',
    group: 'wan',
    label: '异地办公 (1080p 60fps · 8M · 20ms)',
    resolution: '1080p',
    fps: 60,
    maxBitrateKbps: 8000,
    contentHint: 'detail',
    latencyMode: 'balanced',
  },
  wan_eco: {
    id: 'wan_eco',
    group: 'wan',
    label: '弱网 / 蜂窝省流 (720p 30fps · 4M · 20ms)',
    resolution: '720p',
    fps: 30,
    maxBitrateKbps: 4000,
    contentHint: 'detail',
    latencyMode: 'balanced',
  },
});

export function normalizeSignalingWsUrl({ mode = 'direct', ip = '', port = 47820, relayUrl = '' } = {}) {
  if (mode === 'relay') {
    const raw = String(relayUrl || '').trim();
    if (!raw) return '';
    let candidate = raw;
    if (/^https:\/\//i.test(candidate)) {
      candidate = 'wss://' + candidate.slice('https://'.length);
    } else if (/^http:\/\//i.test(candidate)) {
      candidate = 'ws://' + candidate.slice('http://'.length);
    } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
      candidate = 'wss://' + candidate;
    }
    try {
      const parsed = new URL(candidate);
      if ((parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') || !parsed.hostname) {
        return '';
      }
      if (!parsed.pathname || parsed.pathname === '/') {
        parsed.pathname = '/ws/signaling';
      } else {
        const trimmedPath = parsed.pathname.replace(/\/+$/, '');
        parsed.pathname = trimmedPath || '/ws/signaling';
      }
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return '';
    }
  }
  const cleanIp = String(ip || '').trim().replace(/^\[|\]$/g, '');
  if (!cleanIp) return '';
  const p = Number(port);
  const validPort = Number.isInteger(p) && p > 0 && p <= 65535 ? p : 47820;
  const hostPart = cleanIp.includes(':') ? `[${cleanIp}]` : cleanIp;
  return `ws://${hostPart}:${validPort}/ws/signaling`;
}

export function buildViewerJoinPayload({
  deviceLabel,
  platformHint = 'Desktop Viewer',
  pinCode = '',
  sessionToken = '',
  hostId = '',
  authMode = '',
  sessionKind = '',
  mediaMode = '',
  attachExisting = false,
  engineMode = '',
  clientCapabilities = null,
} = {}) {
  const payload = {
    type: 'client:join',
    protoVersion: 2,
    deviceLabel: String(deviceLabel || 'AirDesk Desktop').slice(0, 64),
    platformHint: String(platformHint || 'Desktop Viewer').slice(0, 32),
  };
  if (mediaMode === 'data_only') {
    payload.mediaMode = 'data_only';
  }
  if (engineMode === 'mach' || engineMode === 'cruise') {
    payload.engineMode = engineMode;
  }
  if (clientCapabilities && typeof clientCapabilities === 'object') {
    payload.clientCapabilities = clientCapabilities;
  }
  const cleanToken = String(sessionToken || '').trim();
  const cleanHostId = String(hostId || '').trim();
  const isEphemeral = sessionKind === 'ephemeral';
  if (isEphemeral) {
    payload.sessionKind = 'ephemeral';
    payload.code = String(pinCode || '').replace(/\D/g, '');
    if (cleanHostId) payload.hostId = cleanHostId;
    return payload;
  }
  if (sessionKind === 'persistent') {
    payload.sessionKind = 'persistent';
  }
  if (authMode === 'password') {
    payload.authMode = 'password';
    if (cleanHostId) payload.hostId = cleanHostId;
  } else if (cleanToken) {
    payload.sessionToken = cleanToken;
    if (cleanHostId) payload.hostId = cleanHostId;
    if (attachExisting) payload.attachExisting = true;
  } else {
    payload.code = String(pinCode || '').replace(/\D/g, '');
  }
  return payload;
}

export function mapMouseButton(buttonIndex) {
  if (buttonIndex === 0) return 'left';
  if (buttonIndex === 1) return 'middle';
  if (buttonIndex === 2) return 'right';
  if (buttonIndex === 3) return 'x1';
  if (buttonIndex === 4) return 'x2';
  return null;
}

/**
 * Parses the local display-switch hotkey family: Ctrl+Alt+Shift+1..9 (0-based index 0..8)
 * and Ctrl+Alt+Shift+0 (cycle next, returns -1).
 * Works with both Electron before-input-event objects and DOM KeyboardEvent objects.
 */
export function parseViewerDisplaySwitchHotkey(input) {
  if (!input || typeof input !== 'object') return null;
  const isKeyDown =
    input.type === undefined || input.type === 'keyDown' || input.type === 'keydown';
  if (!isKeyDown) return null;
  const ctrl = !!(input.control || input.ctrlKey);
  const alt = !!(input.alt || input.altKey);
  const shift = !!(input.shift || input.shiftKey);
  const meta = !!(input.meta || input.metaKey);
  if (!ctrl || !alt || !shift || meta) return null;

  const code = typeof input.code === 'string' ? input.code : '';
  const digitMatch = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (digitMatch) {
    const d = Number(digitMatch[1]);
    return { targetIndex: d === 0 ? -1 : d - 1, digit: d };
  }
  const key = typeof input.key === 'string' ? input.key : '';
  if (/^[0-9]$/.test(key)) {
    const d = Number(key);
    return { targetIndex: d === 0 ? -1 : d - 1, digit: d };
  }
  return null;
}

/**
 * Matches the local Pointer Lock toggle hotkey: Ctrl+Alt+Shift+L (keydown).
 * Works with both Electron before-input-event objects and DOM KeyboardEvent objects.
 */
export function isViewerPointerLockHotkey(input) {
  if (!input || typeof input !== 'object') return false;
  if (input.repeat === true || input.isAutoRepeat === true) return false;
  const isKeyDown =
    input.type === undefined || input.type === 'keyDown' || input.type === 'keydown';
  if (!isKeyDown) return false;
  const ctrl = !!(input.control || input.ctrlKey);
  const alt = !!(input.alt || input.altKey);
  const shift = !!(input.shift || input.shiftKey);
  const meta = !!(input.meta || input.metaKey);
  if (!ctrl || !alt || !shift || meta) return false;
  const code = typeof input.code === 'string' ? input.code : '';
  if (code === 'KeyL') return true;
  const key = typeof input.key === 'string' ? input.key : '';
  return key.toLowerCase() === 'l';
}

export function computeNormalizedPoint({
  clientX,
  clientY,
  rect,
  videoWidth,
  videoHeight,
  scaleMode = 'contain',
}) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const mode = scaleMode === 'cover' || scaleMode === 'native' ? scaleMode : 'contain';
  let renderX = rect.left;
  let renderY = rect.top;
  let renderW = rect.width;
  let renderH = rect.height;

  if (mode !== 'native' && videoWidth > 0 && videoHeight > 0) {
    const videoRatio = videoWidth / videoHeight;
    const boxRatio = rect.width / rect.height;
    if (mode === 'cover') {
      if (boxRatio > videoRatio) {
        renderH = rect.width / videoRatio;
        renderY = rect.top + (rect.height - renderH) / 2;
      } else if (boxRatio < videoRatio) {
        renderW = rect.height * videoRatio;
        renderX = rect.left + (rect.width - renderW) / 2;
      }
    } else {
      if (boxRatio > videoRatio) {
        renderW = rect.height * videoRatio;
        renderX = rect.left + (rect.width - renderW) / 2;
      } else if (boxRatio < videoRatio) {
        renderH = rect.width / videoRatio;
        renderY = rect.top + (rect.height - renderH) / 2;
      }
    }
  }

  if (renderW <= 0 || renderH <= 0) return null;
  const x = Math.min(1, Math.max(0, (clientX - renderX) / renderW));
  const y = Math.min(1, Math.max(0, (clientY - renderY) / renderH));
  return { x: Number(x.toFixed(5)), y: Number(y.toFixed(5)) };
}

export function clampWheelDelta(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return 0;
  return Math.max(-500, Math.min(500, Math.round(n)));
}

// Convert DOM WheelEvent delta into Host wheel detents (1.0 detent = 120 Windows WHEEL_DELTA).
// Preserves DOM sign convention: dy > 0 = scroll down, dx > 0 = scroll right.
export function normalizeWheelDelta(delta, deltaMode = 0) {
  const n = Number(delta);
  if (!Number.isFinite(n) || n === 0) return 0;
  let detents;
  if (deltaMode === 1) {
    detents = n / 3;
  } else if (deltaMode === 2) {
    detents = n * 3;
  } else {
    detents = n / 100;
  }
  const clamped = Math.max(-20, Math.min(20, detents));
  const rounded = Math.round(clamped * 100) / 100;
  if (rounded === 0) {
    return clamped > 0 ? 0.05 : -0.05;
  }
  return rounded;
}

const MODIFIER_KEY_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);

export function isModifierKeyCode(code) {
  return typeof code === 'string' && MODIFIER_KEY_CODES.has(code);
}

export const VIEWER_DC_LABELS = Object.freeze({
  reliable: 'ctrl-reliable',
  unreliable: 'input-unreliable',
  file: 'file-transfer',
  agent: 'agent-rpc',
  machVideo: 'mach-video',
});

export const VIEWER_LATENCY_MODES = Object.freeze({
  ultra_low: {
    id: 'ultra_low',
    label: '极速低延迟 (0ms 缓冲)',
    contentHint: '',
    playoutDelayHintSec: 0,
  },
  wan_low: {
    id: 'wan_low',
    label: '异地低延迟 (10ms 缓冲)',
    contentHint: '',
    playoutDelayHintSec: 0.01,
  },
  balanced: {
    id: 'balanced',
    label: '均衡流畅 (20ms 缓冲)',
    contentHint: '',
    playoutDelayHintSec: 0.02,
  },
  sharp_text: {
    id: 'sharp_text',
    label: '文字锐利 (35ms 缓冲)',
    contentHint: 'detail',
    playoutDelayHintSec: 0.035,
  },
});

const VALID_RESOLUTIONS = new Set(['720p', '1080p', '1440p', 'native']);

export function normalizeResolution(raw, fallback = '1080p') {
  if (raw === '900p') return '1080p';
  if (VALID_RESOLUTIONS.has(raw)) return raw;
  return fallback;
}

export function buildViewerPolicyPayload({
  preset = 'office',
  resolution = '',
  fps = 0,
  maxBitrateKbps = 0,
  latencyMode = 'balanced',
  engineMode = '',
  startBitrateKbps = 0,
  minBitrateKbps = 0,
  lockNativeResolution = undefined,
  codecPreference = '',
  staticFrameBoost = undefined,
  cruiseSmartCodec = '',
} = {}) {
  const isMach = engineMode === 'mach';
  const finalLockNative = isMach ? lockNativeResolution !== false : Boolean(lockNativeResolution);
  const base = VIEWER_SCENE_PRESETS[preset] || VIEWER_SCENE_PRESETS.office;
  const lat = isMach
    ? VIEWER_LATENCY_MODES.ultra_low
    : VIEWER_LATENCY_MODES[latencyMode] || VIEWER_LATENCY_MODES.balanced;
  const finalRes = isMach && finalLockNative ? 'native' : normalizeResolution(resolution, base.resolution);
  const parsedFps = Number(fps);
  const finalFps = isMach
    ? parsedFps === 120 || parsedFps === 90 || parsedFps === 60
      ? parsedFps
      : 60
    : parsedFps === 60 || parsedFps === 30
      ? parsedFps
      : base.fps;
  const parsedBitrate = Number(maxBitrateKbps);
  const maxAllowedBitrate = isMach ? 120000 : 35000;
  const finalBitrate =
    Number.isFinite(parsedBitrate) && parsedBitrate >= 1000 && parsedBitrate <= maxAllowedBitrate
      ? Math.round(parsedBitrate)
      : isMach
        ? 60000
        : base.maxBitrateKbps;

  const payload = {
    t: 'policy',
    preset: isMach ? 'lan_ultra' : base.id,
    resolution: finalRes,
    fps: finalFps,
    maxBitrateKbps: finalBitrate,
    playoutDelayHintSec: lat.playoutDelayHintSec,
  };
  if (isMach) {
    payload.engineMode = 'mach';
    if (Number.isFinite(Number(startBitrateKbps)) && Number(startBitrateKbps) >= 1000) {
      payload.startBitrateKbps = Math.round(Number(startBitrateKbps));
    }
    if (Number.isFinite(Number(minBitrateKbps)) && Number(minBitrateKbps) >= 500) {
      payload.minBitrateKbps = Math.round(Number(minBitrateKbps));
    }
    if (finalLockNative) {
      payload.lockNativeResolution = true;
    }
    if (
      codecPreference === 'auto' ||
      codecPreference === 'hevc' ||
      codecPreference === 'h264' ||
      codecPreference === 'av1'
    ) {
      payload.codecPreference = codecPreference;
    }
  } else if (engineMode === 'cruise') {
    payload.engineMode = 'cruise';
    if (typeof staticFrameBoost === 'boolean') {
      payload.staticFrameBoost = staticFrameBoost;
    }
    if (cruiseSmartCodec === 'auto_hevc' || cruiseSmartCodec === 'h264_only') {
      payload.cruiseSmartCodec = cruiseSmartCodec;
    }
  }
  if (lat.contentHint) {
    payload.contentHint = lat.contentHint;
  }
  return payload;
}

export function isViewerEscapeCombo(input) {
  if (!input || typeof input !== 'object') return false;
  return Boolean(input.control && input.alt && input.shift && input.code === 'KeyF');
}

export function shouldCaptureViewerHotkey(input, captureActive = false) {
  if (!captureActive || !input || typeof input !== 'object') return false;
  if (isViewerEscapeCombo(input)) return false;
  const code = String(input.code || '');
  if (!code) return false;
  if (code === 'MetaLeft' || code === 'MetaRight' || code === 'F11') return true;
  if (input.alt && (code === 'Tab' || code === 'F4' || code === 'Escape')) return true;
  if (input.control && (code === 'KeyW' || code === 'KeyR' || code === 'Tab')) return true;
  return false;
}

export const VALID_CURSOR_SHAPES = Object.freeze([
  'default',
  'text',
  'pointer',
  'wait',
  'progress',
  'crosshair',
  'move',
  'not-allowed',
  'ew-resize',
  'ns-resize',
  'nesw-resize',
  'nwse-resize',
  'none',
]);

const CURSOR_SHAPE_SET = new Set(VALID_CURSOR_SHAPES);

export const REL_SENSITIVITY_MIN = 0.2;
export const REL_SENSITIVITY_MAX = 3;

export function normalizeRelSensitivity(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return 1;
    return Math.round(Math.max(REL_SENSITIVITY_MIN, Math.min(REL_SENSITIVITY_MAX, raw)) * 100) / 100;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (!Number.isFinite(n)) return 1;
    return Math.round(Math.max(REL_SENSITIVITY_MIN, Math.min(REL_SENSITIVITY_MAX, n)) * 100) / 100;
  }
  return 1;
}

export const POINTER_LOCK_ENTRY_GUARD_MS = 120;
export const POINTER_LOCK_ENTRY_SPIKE_PX = 120;
export const POINTER_LOCK_MAX_EVENT_DELTA_PX = 320;

export function filterPointerLockDelta({ movementX, movementY, sinceLockMs = 9999 } = {}) {
  const mx = Number(movementX);
  const my = Number(movementY);
  if (!Number.isFinite(mx) || !Number.isFinite(my) || (mx === 0 && my === 0)) {
    return { dx: 0, dy: 0, dropped: true };
  }
  // Chromium/Electron on Windows can emit a one-frame bogus recenter jump right after
  // entering Pointer Lock; discard huge single-event jumps during the initial settle window.
  if (
    Number.isFinite(sinceLockMs) &&
    sinceLockMs >= 0 &&
    sinceLockMs < POINTER_LOCK_ENTRY_GUARD_MS &&
    (Math.abs(mx) > POINTER_LOCK_ENTRY_SPIKE_PX || Math.abs(my) > POINTER_LOCK_ENTRY_SPIKE_PX)
  ) {
    return { dx: 0, dy: 0, dropped: true };
  }
  const dx = Math.max(-POINTER_LOCK_MAX_EVENT_DELTA_PX, Math.min(POINTER_LOCK_MAX_EVENT_DELTA_PX, mx));
  const dy = Math.max(-POINTER_LOCK_MAX_EVENT_DELTA_PX, Math.min(POINTER_LOCK_MAX_EVENT_DELTA_PX, my));
  return { dx, dy, dropped: false };
}

export function normalizeCursorShape(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return CURSOR_SHAPE_SET.has(s) ? s : 'default';
}

const ALLOWED_SNAPSHOT_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_SNAPSHOT_B64_CHARS = 8 * 1024 * 1024;
const BASE64_STRICT_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function buildSafeSnapshotDataUrl(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const mime = typeof payload.mimeType === 'string' ? payload.mimeType.trim().toLowerCase() : '';
  if (!ALLOWED_SNAPSHOT_MIMES.has(mime)) return '';
  const rawB64 = typeof payload.dataBase64 === 'string' ? payload.dataBase64.replace(/\s+/g, '') : '';
  if (!rawB64 || rawB64.length > MAX_SNAPSHOT_B64_CHARS || rawB64.length % 4 !== 0) return '';
  if (!BASE64_STRICT_RE.test(rawB64)) return '';
  return `data:${mime};base64,${rawB64}`;
}

export const RELAY_SHARE_PREFIX = 'airdesk-relay://v1/';
const MAX_RELAY_SHARE_TOKEN_LEN = 2048;

function isLocalOrPrivateHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  const m100 = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true;
  return false;
}

function validateRelayShareUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 512) return '';
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return '';
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'https:' || proto === 'wss:') {
    return parsed.hostname ? parsed.toString().replace(/\/+$/, '') : '';
  }
  if ((proto === 'http:' || proto === 'ws:') && isLocalOrPrivateHost(parsed.hostname)) {
    return parsed.toString().replace(/\/+$/, '');
  }
  return '';
}

function utf8ToBase64Url(str) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'utf8').toString('base64url');
  }
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToUtf8(b64url) {
  if (!/^[A-Za-z0-9_-]+$/.test(b64url)) {
    throw new Error('invalid base64url');
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(b64url, 'base64url').toString('utf8');
  }
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function encodeRelayShareToken({ url, accessKey = '', hostId = '', label = '', role = 'viewer' } = {}) {
  const cleanUrl = validateRelayShareUrl(url);
  if (!cleanUrl) {
    throw new Error('无效的公网中继地址（仅支持 https:// 或 wss://，以及局域网/本机调试地址）');
  }
  const targetRole = role === 'host' ? 'host' : 'viewer';
  const payload = {
    v: 1,
    role: targetRole,
    url: cleanUrl,
  };
  const cleanLabel = String(label || '').trim().slice(0, 64);
  if (cleanLabel) payload.label = cleanLabel;
  if (targetRole === 'viewer') {
    const cleanHostId = String(hostId || '').trim().slice(0, 64);
    if (cleanHostId) payload.hostId = cleanHostId;
  } else {
    const cleanKey = String(accessKey || '').trim().slice(0, 256);
    if (cleanKey) payload.accessKey = cleanKey;
  }
  const encoded = `${RELAY_SHARE_PREFIX}${utf8ToBase64Url(JSON.stringify(payload))}`;
  if (encoded.length > MAX_RELAY_SHARE_TOKEN_LEN) {
    throw new Error('分享口令长度超出限制');
  }
  return encoded;
}

export function decodeRelayShareToken(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return { ok: false, code: 'EMPTY', error: '分享口令为空' };
  }
  if (trimmed.length > MAX_RELAY_SHARE_TOKEN_LEN) {
    return { ok: false, code: 'TOO_LONG', error: '分享口令长度超出安全上限' };
  }
  if (!trimmed.startsWith(RELAY_SHARE_PREFIX)) {
    return { ok: false, code: 'INVALID_PREFIX', error: '无效的分享口令格式（必须以 airdesk-relay://v1/ 开头）' };
  }
  const b64Part = trimmed.slice(RELAY_SHARE_PREFIX.length);
  let parsed;
  try {
    parsed = JSON.parse(base64UrlToUtf8(b64Part));
  } catch {
    return { ok: false, code: 'MALFORMED_PAYLOAD', error: '分享口令内容已损坏，无法解析' };
  }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) {
    return { ok: false, code: 'UNSUPPORTED_VERSION', error: '不支持的分享口令版本' };
  }
  const role = parsed.role === 'host' ? 'host' : parsed.role === 'viewer' ? 'viewer' : '';
  if (!role) {
    return { ok: false, code: 'INVALID_ROLE', error: '分享口令缺少有效的角色标识 (host/viewer)' };
  }
  const cleanUrl = validateRelayShareUrl(parsed.url);
  if (!cleanUrl) {
    return { ok: false, code: 'INVALID_URL', error: '分享口令中的中继地址不合法或存在安全风险' };
  }
  return {
    ok: true,
    role,
    url: cleanUrl,
    accessKey: role === 'host' && typeof parsed.accessKey === 'string' ? parsed.accessKey.trim().slice(0, 256) : '',
    hostId: typeof parsed.hostId === 'string' ? parsed.hostId.trim().slice(0, 64) : '',
    label: typeof parsed.label === 'string' ? parsed.label.trim().slice(0, 64) : '',
  };
}

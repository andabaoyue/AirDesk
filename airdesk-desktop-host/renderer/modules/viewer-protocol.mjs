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
    label: '2K 高帧 (2K 60fps · 20M · 0ms)',
    resolution: '1440p',
    fps: 60,
    maxBitrateKbps: 20000,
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
    label: '异地高帧 (1080p 60fps · 8M · 15ms)',
    resolution: '1080p',
    fps: 60,
    maxBitrateKbps: 8000,
    contentHint: 'detail',
    latencyMode: 'wan_low',
  },
  office: {
    id: 'office',
    group: 'wan',
    label: '异地办公 (1080p 30fps · 6M · 30ms)',
    resolution: '1080p',
    fps: 30,
    maxBitrateKbps: 6000,
    contentHint: 'detail',
    latencyMode: 'balanced',
  },
  wan_eco: {
    id: 'wan_eco',
    group: 'wan',
    label: '弱网 / 蜂窝省流 (720p 30fps · 2.5M · 30ms)',
    resolution: '720p',
    fps: 30,
    maxBitrateKbps: 2500,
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
  return null;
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
    label: '异地低延迟 (15ms 缓冲)',
    contentHint: '',
    playoutDelayHintSec: 0.015,
  },
  balanced: {
    id: 'balanced',
    label: '均衡流畅 (30ms 缓冲)',
    contentHint: '',
    playoutDelayHintSec: 0.03,
  },
  sharp_text: {
    id: 'sharp_text',
    label: '文字锐利 (50ms 缓冲)',
    contentHint: 'detail',
    playoutDelayHintSec: 0.05,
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
} = {}) {
  const base = VIEWER_SCENE_PRESETS[preset] || VIEWER_SCENE_PRESETS.office;
  const lat = VIEWER_LATENCY_MODES[latencyMode] || VIEWER_LATENCY_MODES.balanced;
  const finalRes = normalizeResolution(resolution, base.resolution);
  const parsedFps = Number(fps);
  const finalFps = parsedFps === 60 || parsedFps === 30 ? parsedFps : base.fps;
  const parsedBitrate = Number(maxBitrateKbps);
  const finalBitrate =
    Number.isFinite(parsedBitrate) && parsedBitrate >= 1000 && parsedBitrate <= 35000
      ? Math.round(parsedBitrate)
      : base.maxBitrateKbps;

  const payload = {
    t: 'policy',
    preset: base.id,
    resolution: finalRes,
    fps: finalFps,
    maxBitrateKbps: finalBitrate,
    playoutDelayHintSec: lat.playoutDelayHintSec,
  };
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

export function normalizeCursorShape(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return CURSOR_SHAPE_SET.has(s) ? s : 'default';
}

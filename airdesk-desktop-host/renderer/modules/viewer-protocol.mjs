export const VIEWER_SCENE_PRESETS = Object.freeze({
  office: {
    id: 'office',
    label: '流畅办公 (1080p 30fps · 8M)',
    resolution: '1080p',
    fps: 30,
    maxBitrateKbps: 8000,
    contentHint: 'detail',
  },
  smooth: {
    id: 'smooth',
    label: '高帧丝滑 (1080p 60fps · 16M)',
    resolution: '1080p',
    fps: 60,
    maxBitrateKbps: 16000,
    contentHint: 'motion',
  },
  lan_ultra: {
    id: 'lan_ultra',
    label: '原画低延迟 (原生 60fps · 35M)',
    resolution: 'native',
    fps: 60,
    maxBitrateKbps: 35000,
    contentHint: 'motion',
  },
  wan_eco: {
    id: 'wan_eco',
    label: '异地省流 (720p 30fps · 2.5M)',
    resolution: '720p',
    fps: 30,
    maxBitrateKbps: 2500,
    contentHint: 'motion',
  },
});

export function normalizeSignalingWsUrl({ mode = 'direct', ip = '', port = 47820, relayUrl = '' } = {}) {
  if (mode === 'relay') {
    const clean = String(relayUrl || '').trim().replace(/\/+$/, '');
    if (!clean) return '';
    if (clean.startsWith('wss://') || clean.startsWith('ws://')) return clean;
    if (clean.startsWith('https://')) return 'wss://' + clean.slice('https://'.length);
    if (clean.startsWith('http://')) return 'ws://' + clean.slice('http://'.length);
    return 'wss://' + clean;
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
  attachExisting = false,
} = {}) {
  const payload = {
    type: 'client:join',
    protoVersion: 2,
    deviceLabel: String(deviceLabel || 'AirDesk Desktop').slice(0, 64),
    platformHint: String(platformHint || 'Desktop Viewer').slice(0, 32),
  };
  const cleanToken = String(sessionToken || '').trim();
  const cleanHostId = String(hostId || '').trim();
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
}) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  let renderX = rect.left;
  let renderY = rect.top;
  let renderW = rect.width;
  let renderH = rect.height;

  if (videoWidth > 0 && videoHeight > 0) {
    const videoRatio = videoWidth / videoHeight;
    const boxRatio = rect.width / rect.height;
    if (boxRatio > videoRatio) {
      renderW = rect.height * videoRatio;
      renderX = rect.left + (rect.width - renderW) / 2;
    } else if (boxRatio < videoRatio) {
      renderH = rect.width / videoRatio;
      renderY = rect.top + (rect.height - renderH) / 2;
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

// AirDesk v0.28.0 — Mach Phase 2 dual-end capability negotiation pure module

export const MACH_PIPELINES = Object.freeze({
  NATIVE: 'mach_native',
  WEBRTC: 'mach_webrtc',
});

export function normalizeHostMachNative(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const vendorRaw = typeof raw.vendor === 'string' ? raw.vendor.trim().toLowerCase() : '';
  const vendor =
    vendorRaw === 'nvidia' || vendorRaw === 'amd' || vendorRaw === 'intel' || vendorRaw === 'software'
      ? vendorRaw
      : 'unknown';
  const apis = Array.isArray(raw.captureApis)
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
    captureApis: apis,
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

export function negotiateMachPipeline({
  hostCaps = null,
  clientCaps = null,
  machPrefs = null,
  hostPlatform = 'win32',
  routeIsRelay = false,
  relayMaxBitrateKbps = null,
} = {}) {
  const prefs = machPrefs && typeof machPrefs === 'object' ? machPrefs : {};
  const pipelinePref = prefs.pipelinePref === 'webrtc_only' ? 'webrtc_only' : 'auto';
  const chromaPref = prefs.chromaPref === '444' || prefs.chromaPref === '420' ? prefs.chromaPref : 'auto';

  const fallback = (reason) => ({
    accepted: false,
    pipeline: MACH_PIPELINES.WEBRTC,
    codec: 'h264',
    chroma: '420',
    bitDepth: 8,
    captureApi: '',
    fallbackReason: reason,
  });

  if (pipelinePref === 'webrtc_only') {
    return fallback('user_webrtc_compat');
  }
  if (hostPlatform && hostPlatform !== 'win32') {
    return fallback('host_non_windows');
  }
  const h = normalizeHostMachNative(hostCaps);
  if (!h || !h.supported) {
    return fallback('host_native_unavailable');
  }
  if (!clientCaps || typeof clientCaps !== 'object' || clientCaps.supported !== true) {
    return fallback('client_native_unavailable');
  }
  // On low-cap public relays (< 10 Mbps), WebRTC GCC/NACK is safer than unordered DC
  if (routeIsRelay && Number.isFinite(Number(relayMaxBitrateKbps)) && Number(relayMaxBitrateKbps) < 10000) {
    return fallback('relay_cap_too_low');
  }

  const captureApi = h.captureApis.includes('dxgi_dd')
    ? 'dxgi_dd'
    : h.captureApis.includes('wgc')
    ? 'wgc'
    : 'dxgi_dd';

  const allow444 = chromaPref !== '420';
  const require444 = chromaPref === '444';
  const cp = clientCaps.profiles && typeof clientCaps.profiles === 'object' ? clientCaps.profiles : null;
  const hp = hostCaps && hostCaps.profiles && typeof hostCaps.profiles === 'object' ? hostCaps.profiles : null;
  // B2-6: Prefer exact profile matrix when present so 4:2:0 10-bit + 4:4:4 8-bit never falsely selects 4:4:4 10-bit.
  const hasProfile = (profiles, top, profileKey, fallbackOk) =>
    profiles && typeof profiles[profileKey] === 'boolean' ? profiles[profileKey] : fallbackOk(top);

  const candidates = [
    ...(allow444
      ? [
          {
            codec: 'hevc',
            chroma: '444',
            bitDepth: 10,
            ok:
              hasProfile(hp, h, 'hevc444_10', (x) => x.hevc444 && x.hevc10) &&
              hasProfile(cp, clientCaps, 'hevc444_10', (x) => x.hevc444 === true && x.hevc10 === true),
          },
          {
            codec: 'hevc',
            chroma: '444',
            bitDepth: 8,
            ok:
              hasProfile(hp, h, 'hevc444_8', (x) => x.hevc444) &&
              hasProfile(cp, clientCaps, 'hevc444_8', (x) => x.hevc444 === true),
          },
          {
            codec: 'av1',
            chroma: '444',
            bitDepth: 8,
            ok:
              hasProfile(hp, h, 'av1444', (x) => x.av1444) &&
              hasProfile(cp, clientCaps, 'av1444', (x) => x.av1444 === true),
          },
          {
            codec: 'h264',
            chroma: '444',
            bitDepth: 8,
            ok:
              hasProfile(hp, h, 'h264444', (x) => x.h264444) &&
              hasProfile(cp, clientCaps, 'h264444', (x) => x.h264444 === true),
          },
        ]
      : []),
    ...(!require444
      ? [
          {
            codec: 'hevc',
            chroma: '420',
            bitDepth: 10,
            ok:
              hasProfile(hp, h, 'hevc420_10', (x) => x.hevc420 && x.hevc10) &&
              hasProfile(cp, clientCaps, 'hevc420_10', (x) => x.hevc420 === true && x.hevc10 === true),
          },
          {
            codec: 'hevc',
            chroma: '420',
            bitDepth: 8,
            ok:
              hasProfile(hp, h, 'hevc420_8', (x) => x.hevc420) &&
              hasProfile(cp, clientCaps, 'hevc420_8', (x) => x.hevc420 === true),
          },
          {
            codec: 'av1',
            chroma: '420',
            bitDepth: 8,
            ok:
              hasProfile(hp, h, 'av1420', (x) => x.av1420) &&
              hasProfile(cp, clientCaps, 'av1420', (x) => x.av1420 === true),
          },
          {
            codec: 'h264',
            chroma: '420',
            bitDepth: 8,
            ok:
              hasProfile(hp, h, 'h264420', (x) => x.h264420) &&
              hasProfile(cp, clientCaps, 'h264420', (x) => x.h264420 === true),
          },
        ]
      : []),
  ];

  const match = candidates.find((c) => c.ok);
  if (!match) {
    return fallback(require444 ? 'no_444_hw_codec' : 'no_common_hw_codec');
  }

  return {
    accepted: true,
    pipeline: MACH_PIPELINES.NATIVE,
    codec: match.codec,
    chroma: match.chroma,
    bitDepth: match.bitDepth,
    captureApi,
    fallbackReason: '',
  };
}

export function formatMachPipelineBadge({
  pipeline = MACH_PIPELINES.WEBRTC,
  chroma = '420',
  bitDepth = 8,
} = {}) {
  if (pipeline !== MACH_PIPELINES.NATIVE) {
    return 'Mach WebRTC (4:2:0)';
  }
  const chromaLabel = chroma === '444' ? '4:4:4' : '4:2:0';
  return bitDepth === 10
    ? `Mach Native (${chromaLabel} · 10-bit)`
    : `Mach Native (${chromaLabel})`;
}

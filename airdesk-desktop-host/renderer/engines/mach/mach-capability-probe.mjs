// AirDesk v0.28.0 — Client WebCodecs hardware decoder capability probe (isolated in engines/mach/)

const WEBCODECS_PROBE_MATRIX = Object.freeze([
  { key: 'hevc444_10', codec: 'hev1.4.10.L150.90' },
  { key: 'hevc444_8', codec: 'hev1.4.10.L150.B0' },
  { key: 'hevc420_10', codec: 'hev1.2.4.L150.B0' },
  { key: 'hevc420_8', codec: 'hev1.1.6.L150.B0' },
  { key: 'av1444', codec: 'av01.2.08M.08' },
  { key: 'av1420', codec: 'av01.0.08M.08' },
  { key: 'h264444', codec: 'avc1.F40033' },
  { key: 'h264420', codec: 'avc1.640033' },
]);

export function resolveWebCodecsCodecString({ codec = 'hevc', chroma = '420', bitDepth = 8 } = {}) {
  if (codec === 'hevc') {
    if (chroma === '444') return bitDepth === 10 ? 'hev1.4.10.L150.90' : 'hev1.4.10.L150.B0';
    return bitDepth === 10 ? 'hev1.2.4.L150.B0' : 'hev1.1.6.L150.B0';
  }
  if (codec === 'av1') {
    return chroma === '444' ? 'av01.2.08M.08' : 'av01.0.08M.08';
  }
  return chroma === '444' ? 'avc1.F40033' : 'avc1.640033';
}

export async function probeClientMachWebCodecsCaps({ VideoDecoderCtor = globalThis.VideoDecoder } = {}) {
  const empty = {
    supported: false,
    decoderKind: 'webcodecs',
    hevc444: false,
    hevc10: false,
    hevc420: false,
    av1444: false,
    av1420: false,
    h264444: false,
    h264420: false,
    profiles: {
      hevc444_10: false,
      hevc444_8: false,
      hevc420_10: false,
      hevc420_8: false,
      av1444: false,
      av1420: false,
      h264444: false,
      h264420: false,
    },
    lowLatency: false,
  };
  if (!VideoDecoderCtor || typeof VideoDecoderCtor.isConfigSupported !== 'function') {
    return empty;
  }

  const results = {};
  await Promise.all(
    WEBCODECS_PROBE_MATRIX.map(async (item) => {
      try {
        const res = await VideoDecoderCtor.isConfigSupported({
          codec: item.codec,
          hardwareAcceleration: 'prefer-hardware',
          optimizeForLatency: true,
        });
        results[item.key] = Boolean(res && res.supported);
      } catch {
        results[item.key] = false;
      }
    })
  );

  const hevc444 = Boolean(results.hevc444_10 || results.hevc444_8);
  const hevc420 = Boolean(results.hevc420_10 || results.hevc420_8);
  const hevc10 = Boolean(results.hevc444_10 || results.hevc420_10);
  const av1444 = Boolean(results.av1444);
  const av1420 = Boolean(results.av1420);
  const h264444 = Boolean(results.h264444);
  const h264420 = Boolean(results.h264420);

  return {
    supported: hevc444 || hevc420 || av1444 || av1420 || h264444 || h264420,
    decoderKind: 'webcodecs',
    hevc444,
    hevc10,
    hevc420,
    av1444,
    av1420,
    h264444,
    h264420,
    profiles: {
      hevc444_10: Boolean(results.hevc444_10),
      hevc444_8: Boolean(results.hevc444_8),
      hevc420_10: Boolean(results.hevc420_10),
      hevc420_8: Boolean(results.hevc420_8),
      av1444,
      av1420,
      h264444,
      h264420,
    },
    lowLatency: true,
  };
}

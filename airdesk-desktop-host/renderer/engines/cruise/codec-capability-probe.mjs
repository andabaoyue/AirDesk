/**
 * AirDesk Cruise Engine — Dual-End Hardware Video Codec Probe & Smart HEVC Decision.
 *
 * Isolated inside `engines/cruise/` so `navigator.mediaCapabilities.encodingInfo / decodingInfo`
 * (`type: 'webrtc'`) never collides with `protocol/verify-contracts.mjs` signaling `type:` scanning.
 *
 * Core invariant: NEVER let either side silently fall into software HEVC/AV1 encoding/decoding.
 * Verified on Electron 33.4.11 (Chromium 130):
 * - `video/H265` with WebRtcAllowH265Send/Receive reports `supported: true, powerEfficient: true`.
 * - `video/AV1` reports `powerEfficient: false` on GPUs without HW AV1 encoder.
 * - Bare `video/H264` MIME may report `powerEfficient: false`, so `h264Hw` uses WebRTC capability
 *   presence as universal safe baseline while `hevcHw` / `av1Hw` strictly require
 *   `inCapabilities && supported && powerEfficient`.
 */

function hasCodecMime(codecs, regex) {
  if (!Array.isArray(codecs)) return false;
  return codecs.some((c) => c && typeof c.mimeType === 'string' && regex.test(c.mimeType));
}

async function queryWebRtcEncodingPowerEfficient(contentType) {
  try {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaCapabilities ||
      typeof navigator.mediaCapabilities.encodingInfo !== 'function'
    ) {
      return false;
    }
    const info = await navigator.mediaCapabilities.encodingInfo({
      type: 'webrtc',
      video: {
        contentType,
        width: 1920,
        height: 1080,
        bitrate: 6000000,
        framerate: 30,
      },
    });
    return Boolean(info && info.supported === true && info.powerEfficient === true);
  } catch {
    return false;
  }
}

async function queryWebRtcDecodingPowerEfficient(contentType) {
  try {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaCapabilities ||
      typeof navigator.mediaCapabilities.decodingInfo !== 'function'
    ) {
      return false;
    }
    const info = await navigator.mediaCapabilities.decodingInfo({
      type: 'webrtc',
      video: {
        contentType,
        width: 1920,
        height: 1080,
        bitrate: 6000000,
        framerate: 30,
      },
    });
    return Boolean(info && info.supported === true && info.powerEfficient === true);
  } catch {
    return false;
  }
}

export async function probeHostHardwareVideoEncoders() {
  let codecs = [];
  try {
    if (typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.getCapabilities === 'function') {
      const caps = RTCRtpSender.getCapabilities('video');
      codecs = (caps && Array.isArray(caps.codecs)) ? caps.codecs : [];
    }
  } catch {
    codecs = [];
  }

  const hasH264 = hasCodecMime(codecs, /^video\/h264$/i);
  const hasHevc = hasCodecMime(codecs, /^video\/(h265|hevc)$/i);
  const hasAv1 = hasCodecMime(codecs, /^video\/av1$/i);

  const [hevcPowerEfficient, av1PowerEfficient] = await Promise.all([
    hasHevc ? queryWebRtcEncodingPowerEfficient('video/H265') : Promise.resolve(false),
    hasAv1 ? queryWebRtcEncodingPowerEfficient('video/AV1') : Promise.resolve(false),
  ]);

  return {
    hevcHw: Boolean(hasHevc && hevcPowerEfficient),
    av1Hw: Boolean(hasAv1 && av1PowerEfficient),
    h264Hw: hasH264 || codecs.length === 0,
  };
}

export async function probeClientHardwareVideoDecoders() {
  let codecs = [];
  try {
    if (typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function') {
      const caps = RTCRtpReceiver.getCapabilities('video');
      codecs = (caps && Array.isArray(caps.codecs)) ? caps.codecs : [];
    }
  } catch {
    codecs = [];
  }

  const hasH264 = hasCodecMime(codecs, /^video\/h264$/i);
  const hasHevc = hasCodecMime(codecs, /^video\/(h265|hevc)$/i);
  const hasAv1 = hasCodecMime(codecs, /^video\/av1$/i);

  const [hevcPowerEfficient, av1PowerEfficient] = await Promise.all([
    hasHevc ? queryWebRtcDecodingPowerEfficient('video/H265') : Promise.resolve(false),
    hasAv1 ? queryWebRtcDecodingPowerEfficient('video/AV1') : Promise.resolve(false),
  ]);

  return {
    hevcHw: Boolean(hasHevc && hevcPowerEfficient),
    av1Hw: Boolean(hasAv1 && av1PowerEfficient),
    h264Hw: hasH264 || codecs.length === 0,
  };
}

export function normalizeCodecCapabilities(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { hevcHw: false, av1Hw: false, h264Hw: true };
  }
  return {
    hevcHw: raw.hevcHw === true,
    av1Hw: raw.av1Hw === true,
    h264Hw: raw.h264Hw !== false,
  };
}

/**
 * Dual-end hardware AND Gate for Cruise Smart HEVC preference.
 */
export function resolveCruiseSmartCodec({
  smartHevcEnabled = true,
  hostEncoders = null,
  clientDecoders = null,
  runtimeHevcBlocked = false,
} = {}) {
  if (runtimeHevcBlocked) {
    return { codec: 'h264', reason: 'runtime_overload_fallback' };
  }
  if (!smartHevcEnabled) {
    return { codec: 'h264', reason: 'user_disabled' };
  }
  const host = normalizeCodecCapabilities(hostEncoders);
  if (!host.hevcHw) {
    return { codec: 'h264', reason: 'host_no_hevc_hw' };
  }
  const client = normalizeCodecCapabilities(clientDecoders);
  if (!client.hevcHw) {
    return { codec: 'h264', reason: 'client_no_hevc_hw' };
  }
  return { codec: 'hevc', reason: 'dual_hw_hevc' };
}

/**
 * Runtime HEVC encoder software/overload/bitrate-runaway circuit breaker (3 consecutive ticks = 6s).
 */
export function evaluateCruiseHevcOverload({
  activeCodec = '',
  powerEfficient = null,
  encodeMs = null,
  overloadStreak = 0,
  txKbps = null,
  targetKbps = null,
  txFps = null,
  scaleDownBy = null,
  frameWidth = null,
  sourceWidth = null,
} = {}) {
  const codecUpper = typeof activeCodec === 'string' ? activeCodec.toUpperCase() : '';
  const isHevc = codecUpper.includes('H265') || codecUpper.includes('HEVC');
  if (!isHevc) {
    return { nextStreak: 0, shouldFallbackH264: false, reason: null };
  }
  const isSoftware = powerEfficient === false;
  const isSlowEncode = typeof encodeMs === 'number' && Number.isFinite(encodeMs) && encodeMs > 28;
  const hasValidRates =
    typeof txKbps === 'number' &&
    Number.isFinite(txKbps) &&
    typeof targetKbps === 'number' &&
    Number.isFinite(targetKbps) &&
    targetKbps > 0;
  const isPerFrameRunaway =
    hasValidRates &&
    typeof txFps === 'number' &&
    Number.isFinite(txFps) &&
    txFps >= 1 &&
    txKbps > 3000 &&
    txKbps > targetKbps * 1.8 &&
    txKbps / txFps > 400;
  const isBitrateRunaway =
    (hasValidRates && txKbps > targetKbps * 2.2 && txKbps > 6000) || isPerFrameRunaway;
  const isScaleIgnored =
    hasValidRates &&
    typeof scaleDownBy === 'number' &&
    Number.isFinite(scaleDownBy) &&
    scaleDownBy > 1.05 &&
    typeof sourceWidth === 'number' &&
    Number.isFinite(sourceWidth) &&
    sourceWidth > 0 &&
    typeof frameWidth === 'number' &&
    Number.isFinite(frameWidth) &&
    frameWidth > 0 &&
    frameWidth > Math.round(sourceWidth / scaleDownBy) + 64 &&
    txKbps > targetKbps * 1.5;

  if (!isSoftware && !isSlowEncode && !isBitrateRunaway && !isScaleIgnored) {
    return { nextStreak: 0, shouldFallbackH264: false, reason: null };
  }
  const nextStreak = Math.max(0, Number(overloadStreak) || 0) + 1;
  if (nextStreak >= 3) {
    return {
      nextStreak,
      shouldFallbackH264: true,
      reason: isSoftware || isSlowEncode ? 'hevc_sw_or_overload' : 'hevc_bitrate_runaway',
    };
  }
  return { nextStreak, shouldFallbackH264: false, reason: null };
}

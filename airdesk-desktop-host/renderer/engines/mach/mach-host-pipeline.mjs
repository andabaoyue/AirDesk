// AirDesk v0.28.0 — Host-side Mach Phase 2 pipeline coordinator
// Fragments raw Sidecar frames into AMF1 packets, enforces mach-video DC backpressure,
// throttles PLI -> ForceIDR, and triggers seamless fallback to Phase 1 WebRTC on error.

import {
  AMF1_HEADER_BYTES,
  computeSafeMaxPayloadBytes,
  decodeAmf1Flags,
  fragmentMachFrame,
} from './mach-packet.mjs';

export function createMachHostPipeline({
  getDataChannel = () => null,
  getSctpMaxMessageSize = () => 16384,
  onRequestIdr = () => {},
  onReconfigureBitrate = () => {},
  onFallback = () => {},
  nowFn = () => Date.now(),
  deltaDropThresholdBytes = 256 * 1024,
  bitrateStepDownThresholdBytes = 384 * 1024,
  idrDropThresholdBytes = 1024 * 1024,
  drainResumeThresholdBytes = 128 * 1024,
  pliThrottleMs = 200,
} = {}) {
  let active = false;
  let frameSeq = 0;
  let needIdrAfterDrain = false;
  let lastPliAt = 0;
  let maxBitrateKbps = 40000;
  let currentBitrateKbps = 40000;
  let minBitrateKbps = 1500;
  let isWanPath = false;
  let baselineRttMs = null;
  let healthyRttStreak = 0;
  let lastRttAdjustAt = 0;
  let sentFrames = 0;
  let droppedDeltaFrames = 0;
  let droppedIdrFrames = 0;

  function configure({ bitrateKbps = 40000, initialBitrateKbps = null, minKbps = 1500, isWanPath: wan = false } = {}) {
    maxBitrateKbps = Math.max(1500, Math.round(Number(bitrateKbps) || 40000));
    minBitrateKbps = Math.max(1500, Math.min(maxBitrateKbps, Math.round(Number(minKbps) || 1500)));
    isWanPath = Boolean(wan);
    const initVal = Number(initialBitrateKbps);
    currentBitrateKbps =
      Number.isFinite(initVal) && initVal > 0
        ? Math.max(minBitrateKbps, Math.min(maxBitrateKbps, Math.round(initVal)))
        : maxBitrateKbps;
    baselineRttMs = null;
    healthyRttStreak = 0;
    lastRttAdjustAt = 0;
    active = true;
    needIdrAfterDrain = false;
  }

  function handleRttFeedback(rttMs) {
    if (!active) return null;
    const rtt = Number(rttMs);
    if (!Number.isFinite(rtt) || rtt <= 0) return null;
    const now = nowFn();
    if (baselineRttMs === null) {
      baselineRttMs = rtt;
    } else if (rtt < baselineRttMs) {
      baselineRttMs = Math.round(baselineRttMs * 0.7 + rtt * 0.3);
    } else {
      // Gently drift baseline upward only on slow changes so transient spikes don't mask bloat
      baselineRttMs = Math.min(baselineRttMs + 1, rtt);
    }

    const bloatThreshold = Math.max(100, baselineRttMs * 1.8);
    const recoverThreshold = Math.max(80, baselineRttMs * 1.35);

    if (rtt > bloatThreshold) {
      healthyRttStreak = 0;
      if (now - lastRttAdjustAt >= 1500 && currentBitrateKbps > minBitrateKbps) {
        lastRttAdjustAt = now;
        currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 0.7));
        onReconfigureBitrate(currentBitrateKbps);
        return { action: 'step_down', bitrateKbps: currentBitrateKbps, rttMs: rtt, baselineRttMs };
      }
      return null;
    }

    if (rtt <= recoverThreshold && currentBitrateKbps < maxBitrateKbps) {
      // On true LAN (RTT <= 12ms), ramp up aggressively so soft-start reaches full 40+ Mbps in ~3s.
      // On WAN/overlay (RTT > 12ms), require 3 healthy ticks + 4s cooldown and probe gently (+15%).
      const isFastLan = rtt <= 12 && baselineRttMs <= 12;
      healthyRttStreak += 1;
      const neededStreak = isFastLan ? 1 : 3;
      const cooldownMs = isFastLan ? 1000 : 4000;
      const factor = isFastLan ? 2.0 : 1.15;
      if (healthyRttStreak >= neededStreak && now - lastRttAdjustAt >= cooldownMs) {
        healthyRttStreak = 0;
        lastRttAdjustAt = now;
        currentBitrateKbps = Math.min(maxBitrateKbps, Math.round(currentBitrateKbps * factor));
        onReconfigureBitrate(currentBitrateKbps);
        return { action: 'step_up', bitrateKbps: currentBitrateKbps, rttMs: rtt, baselineRttMs };
      }
    } else {
      healthyRttStreak = 0;
    }
    return null;
  }

  function stop() {
    active = false;
    needIdrAfterDrain = false;
  }

  function handlePli(reason = 'pli') {
    if (!active) return false;
    const now = nowFn();
    if (now - lastPliAt < pliThrottleMs) return false;
    lastPliAt = now;
    onRequestIdr(reason);
    return true;
  }

  // Accepts a Sidecar frame buffer: [24B AMF1-meta][Annex-B NAL payload]
  function handleSidecarFrame(rawBuf) {
    if (!active) return { sent: false, reason: 'inactive' };
    const dc = getDataChannel();
    if (!dc || dc.readyState !== 'open') {
      return { sent: false, reason: 'dc_not_open' };
    }
    const bytes = rawBuf instanceof Uint8Array ? rawBuf : new Uint8Array(rawBuf || 0);
    if (bytes.byteLength <= AMF1_HEADER_BYTES) {
      return { sent: false, reason: 'too_short' };
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const flags = bytes[3];
    const meta = decodeAmf1Flags(flags);
    const ptsUs = Number(view.getBigUint64(12, true));
    const width = view.getUint16(20, true);
    const height = view.getUint16(22, true);
    const payload = bytes.subarray(AMF1_HEADER_BYTES);

    // On WAN links (e.g. 3.5 Mbps), clamp SCTP buffer thresholds to ~60-90ms of current bitrate
    // so queued packets never accumulate 200-500ms of latency behind static LAN thresholds.
    const bytesPerSec = (currentBitrateKbps * 1000) / 8;
    const effDeltaDrop = isWanPath
      ? Math.min(deltaDropThresholdBytes, Math.max(48 * 1024, Math.round(bytesPerSec * 0.08)))
      : deltaDropThresholdBytes;
    const effStepDown = isWanPath
      ? Math.min(bitrateStepDownThresholdBytes, Math.max(64 * 1024, Math.round(bytesPerSec * 0.11)))
      : bitrateStepDownThresholdBytes;
    const effDrainResume = isWanPath
      ? Math.min(drainResumeThresholdBytes, Math.max(20 * 1024, Math.round(effDeltaDrop * 0.5)))
      : drainResumeThresholdBytes;

    const buffered = Number(dc.bufferedAmount) || 0;
    if (buffered > effStepDown && currentBitrateKbps > minBitrateKbps) {
      currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 0.8));
      onReconfigureBitrate(currentBitrateKbps);
    }

    if (!meta.keyframe && buffered > effDeltaDrop) {
      droppedDeltaFrames += 1;
      needIdrAfterDrain = true;
      return { sent: false, reason: 'backpressure_drop_delta' };
    }
    if (meta.keyframe && buffered > idrDropThresholdBytes) {
      droppedIdrFrames += 1;
      needIdrAfterDrain = true;
      return { sent: false, reason: 'backpressure_drop_idr' };
    }

    if (needIdrAfterDrain) {
      if (buffered < effDrainResume) {
        handlePli('backpressure_drain');
      }
      if (!meta.keyframe) {
        droppedDeltaFrames += 1;
        return { sent: false, reason: 'awaiting_idr_after_drop' };
      }
    }

    frameSeq = (frameSeq + 1) >>> 0;
    const maxPayloadBytes = computeSafeMaxPayloadBytes(getSctpMaxMessageSize());
    const packets = fragmentMachFrame(payload, {
      frameId: frameSeq,
      ptsUs,
      width,
      height,
      flags,
      maxPayloadBytes,
    });
    if (packets.length === 0) {
      return { sent: false, reason: 'fragment_failed' };
    }

    try {
      for (let i = 0; i < packets.length; i++) {
        dc.send(packets[i]);
      }
      if (meta.keyframe) {
        needIdrAfterDrain = false;
      }
      sentFrames += 1;
      return { sent: true, frameId: frameSeq, fragments: packets.length };
    } catch (err) {
      active = false;
      onFallback('dc_send_failed');
      return { sent: false, reason: 'dc_send_failed', error: err && err.message ? err.message : String(err) };
    }
  }

  function getStats() {
    return {
      active,
      sentFrames,
      droppedDeltaFrames,
      droppedIdrFrames,
      currentBitrateKbps,
    };
  }

  return {
    configure,
    stop,
    handlePli,
    handleRttFeedback,
    handleSidecarFrame,
    getStats,
  };
}

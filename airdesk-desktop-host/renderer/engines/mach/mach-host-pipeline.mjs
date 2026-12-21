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
  let minBitrateKbps = 800;
  let isWanPath = false;
  let baselineRttMs = null;
  let healthyRttStreak = 0;
  let wanRttStreak = 0;
  let lastRttAdjustAt = 0;
  let congestionCeilingKbps = null;
  let congestionCeilingUntilAt = 0;
  let lastBackpressurePliAt = 0;
  let lastOvershootAdjustAt = 0;
  let txWindowStartAt = 0;
  let txWindowBytes = 0;
  let actualTxKbps = 0;
  let sentFrames = 0;
  let droppedDeltaFrames = 0;
  let droppedIdrFrames = 0;

  function configure({ bitrateKbps = 40000, initialBitrateKbps = null, minKbps = 800, isWanPath: wan = false } = {}) {
    maxBitrateKbps = Math.max(800, Math.round(Number(bitrateKbps) || 40000));
    minBitrateKbps = Math.max(800, Math.min(maxBitrateKbps, Math.round(Number(minKbps) || 800)));
    isWanPath = Boolean(wan);
    const initVal = Number(initialBitrateKbps);
    currentBitrateKbps =
      Number.isFinite(initVal) && initVal > 0
        ? Math.max(minBitrateKbps, Math.min(maxBitrateKbps, Math.round(initVal)))
        : maxBitrateKbps;
    baselineRttMs = null;
    healthyRttStreak = 0;
    wanRttStreak = 0;
    lastRttAdjustAt = 0;
    congestionCeilingKbps = null;
    congestionCeilingUntilAt = 0;
    lastBackpressurePliAt = 0;
    lastOvershootAdjustAt = 0;
    txWindowStartAt = nowFn();
    txWindowBytes = 0;
    actualTxKbps = 0;
    active = true;
    needIdrAfterDrain = false;
  }

  function setWanPath(wan) {
    const next = Boolean(wan);
    if (next && !isWanPath) {
      isWanPath = true;
      if (maxBitrateKbps > 12000) maxBitrateKbps = 12000;
      if (currentBitrateKbps > maxBitrateKbps) {
        currentBitrateKbps = maxBitrateKbps;
        onReconfigureBitrate(currentBitrateKbps);
      }
    }
  }

  function handleRttFeedback(rttMs) {
    if (!active) return null;
    const rtt = Number(rttMs);
    if (!Number.isFinite(rtt) || rtt <= 0) return null;
    const now = nowFn();
    if (!isWanPath) {
      if (rtt > 20) {
        wanRttStreak += 1;
        if (wanRttStreak >= 2) {
          setWanPath(true);
        }
      } else {
        wanRttStreak = 0;
      }
    }
    if (baselineRttMs === null) {
      baselineRttMs = rtt;
    } else if (rtt < baselineRttMs) {
      baselineRttMs = Math.round(baselineRttMs * 0.7 + rtt * 0.3);
    } else {
      // Very slow upward drift so initial spikes or congestion never raise the baseline
      baselineRttMs = Math.min(baselineRttMs + 0.5, rtt);
    }

    const bloatThreshold = Math.min(
      Math.max(100, baselineRttMs * 1.8),
      baselineRttMs + Math.max(35, baselineRttMs * 0.5)
    );
    const recoverThreshold = Math.max(80, baselineRttMs * 1.35);

    if (rtt > bloatThreshold) {
      healthyRttStreak = 0;
      if (now - lastRttAdjustAt >= 800 && currentBitrateKbps > minBitrateKbps) {
        lastRttAdjustAt = now;
        const stepTarget = Math.round(currentBitrateKbps * 0.65);
        const capByActual = actualTxKbps > 0 ? Math.round(actualTxKbps * 0.85) : stepTarget;
        currentBitrateKbps = Math.max(minBitrateKbps, Math.min(stepTarget, capByActual));
        congestionCeilingKbps = Math.max(
          minBitrateKbps,
          Math.round((actualTxKbps > 0 ? Math.min(currentBitrateKbps, actualTxKbps) : currentBitrateKbps) * 1.05)
        );
        congestionCeilingUntilAt = now + 20000;
        onReconfigureBitrate(currentBitrateKbps);
        return { action: 'step_down', bitrateKbps: currentBitrateKbps, rttMs: rtt, baselineRttMs };
      }
      return null;
    }

    const effectiveMaxKbps =
      congestionCeilingKbps !== null && now < congestionCeilingUntilAt
        ? Math.min(maxBitrateKbps, congestionCeilingKbps)
        : maxBitrateKbps;

    if (rtt <= recoverThreshold && currentBitrateKbps < effectiveMaxKbps) {
      // On WAN, never blind-ramp during static/idle desktop when actual throughput is far below target.
      const isFastLan = !isWanPath && rtt <= 12 && baselineRttMs <= 12;
      if (!isFastLan && sentFrames > 0 && actualTxKbps < currentBitrateKbps * 0.72) {
        healthyRttStreak = 0;
        return null;
      }
      healthyRttStreak += 1;
      const neededStreak = isFastLan ? 1 : 3;
      const cooldownMs = isFastLan ? 1000 : 4000;
      const factor = isFastLan ? 2.0 : 1.1;
      if (healthyRttStreak >= neededStreak && now - lastRttAdjustAt >= cooldownMs) {
        healthyRttStreak = 0;
        lastRttAdjustAt = now;
        currentBitrateKbps = Math.min(effectiveMaxKbps, Math.round(currentBitrateKbps * factor));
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

    // On WAN links (e.g. 3.5 Mbps), clamp SCTP buffer thresholds tightly and ensure
    // effStepDown <= effDeltaDrop so every backpressure drop also reduces encoder bitrate.
    const now = nowFn();
    const bytesPerSec = (currentBitrateKbps * 1000) / 8;
    const effDeltaDrop = isWanPath
      ? Math.min(deltaDropThresholdBytes, Math.max(48 * 1024, Math.round(bytesPerSec * 0.08)))
      : deltaDropThresholdBytes;
    const effStepDown = isWanPath
      ? Math.min(bitrateStepDownThresholdBytes, effDeltaDrop)
      : bitrateStepDownThresholdBytes;
    const effIdrDrop = isWanPath ? Math.min(idrDropThresholdBytes, 256 * 1024) : idrDropThresholdBytes;
    const effDrainResume = isWanPath
      ? Math.min(drainResumeThresholdBytes, 16 * 1024)
      : drainResumeThresholdBytes;

    const buffered = Number(dc.bufferedAmount) || 0;
    if (buffered > effStepDown && currentBitrateKbps > minBitrateKbps && (!isWanPath || now - lastRttAdjustAt >= 800)) {
      lastRttAdjustAt = now;
      currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * (isWanPath ? 0.75 : 0.8)));
      onReconfigureBitrate(currentBitrateKbps);
    }

    if (!meta.keyframe && buffered > effDeltaDrop) {
      droppedDeltaFrames += 1;
      needIdrAfterDrain = true;
      return { sent: false, reason: 'backpressure_drop_delta' };
    }
    if (meta.keyframe && buffered > effIdrDrop) {
      droppedIdrFrames += 1;
      needIdrAfterDrain = true;
      return { sent: false, reason: 'backpressure_drop_idr' };
    }

    if (needIdrAfterDrain) {
      const drainPliCooldown = isWanPath ? 1500 : pliThrottleMs;
      if (buffered < effDrainResume && now - lastBackpressurePliAt >= drainPliCooldown) {
        lastBackpressurePliAt = now;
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
      txWindowBytes += payload.byteLength;
      const winElapsedMs = now - txWindowStartAt;
      if (winElapsedMs >= 1000) {
        actualTxKbps = Math.round((txWindowBytes * 8) / winElapsedMs);
        txWindowBytes = 0;
        txWindowStartAt = now;
        // Guard against encoder VBR overshoot on WAN
        if (
          isWanPath &&
          actualTxKbps > currentBitrateKbps * 1.25 &&
          currentBitrateKbps > minBitrateKbps &&
          now - lastOvershootAdjustAt >= 1500
        ) {
          lastOvershootAdjustAt = now;
          currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 0.75));
          onReconfigureBitrate(currentBitrateKbps);
        }
      }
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
      isWanPath,
      sentFrames,
      droppedDeltaFrames,
      droppedIdrFrames,
      currentBitrateKbps,
      actualTxKbps,
      baselineRttMs,
      congestionCeilingKbps,
    };
  }

  return {
    configure,
    setWanPath,
    stop,
    handlePli,
    handleRttFeedback,
    handleSidecarFrame,
    getStats,
  };
}

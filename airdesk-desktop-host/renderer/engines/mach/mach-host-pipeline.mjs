// AirDesk v0.28.0 — Host-side Mach Phase 2 pipeline coordinator
// Fragments raw Sidecar frames into AMF1 packets, enforces mach-video DC backpressure,
// throttles PLI -> ForceIDR, runs WAN anti-bufferbloat + full-bandwidth adaptive GPU scaling,
// and triggers seamless fallback to Phase 1 WebRTC on error.

import {
  AMF1_HEADER_BYTES,
  computeSafeMaxPayloadBytes,
  decodeAmf1Flags,
  fragmentMachFrame,
} from './mach-packet.mjs';

export const MACH_SCALE_TIERS = Object.freeze([
  Object.freeze({ tier: 0, maxLongEdge: 0, downKbps: 8500, upKbps: Infinity }),
  Object.freeze({ tier: 1, maxLongEdge: 2560, downKbps: 5000, upKbps: 12000 }),
  Object.freeze({ tier: 2, maxLongEdge: 1920, downKbps: 1650, upKbps: 7500 }),
  Object.freeze({ tier: 3, maxLongEdge: 1600, downKbps: 1200, upKbps: 3000 }),
  Object.freeze({ tier: 4, maxLongEdge: 1280, downKbps: 0, upKbps: 1900 }),
]);

export function computeScaledDimensions(sourceWidth, sourceHeight, maxLongEdge = 0) {
  const srcW = Math.max(0, Math.round(Number(sourceWidth) || 0)) & ~1;
  const srcH = Math.max(0, Math.round(Number(sourceHeight) || 0)) & ~1;
  if (srcW < 64 || srcH < 64) return { width: srcW, height: srcH };
  const limit = Math.max(0, Math.round(Number(maxLongEdge) || 0)) & ~1;
  if (limit <= 0 || Math.max(srcW, srcH) <= limit) {
    return { width: srcW, height: srcH };
  }
  if (srcW >= srcH) {
    const outW = Math.max(64, limit);
    const outH = Math.max(64, Math.round((srcH * outW) / srcW) & ~1);
    return { width: outW, height: outH };
  }
  const outH = Math.max(64, limit);
  const outW = Math.max(64, Math.round((srcW * outH) / srcH) & ~1);
  return { width: outW, height: outH };
}

export function resolveInitialScaleTier({
  isWanPath = false,
  scalePolicy = 'auto',
  sourceWidth = 0,
  sourceHeight = 0,
} = {}) {
  const policy = scalePolicy === 'native' ? 'native' : 'auto';
  const srcW = Math.max(0, Math.round(Number(sourceWidth) || 0)) & ~1;
  const srcH = Math.max(0, Math.round(Number(sourceHeight) || 0)) & ~1;
  if (!isWanPath || policy === 'native' || Math.max(srcW, srcH) <= 1920) {
    return { tier: 0, width: srcW, height: srcH };
  }
  const dims = computeScaledDimensions(srcW, srcH, MACH_SCALE_TIERS[2].maxLongEdge);
  return { tier: 2, width: dims.width, height: dims.height };
}

export function createMachHostPipeline({
  getDataChannel = () => null,
  getSctpMaxMessageSize = () => 16384,
  onRequestIdr = () => {},
  onReconfigureBitrate = () => {},
  onReconfigureResolution = () => {},
  onWanPathChanged = () => {},
  onFallback = () => {},
  nowFn = () => Date.now(),
  deltaDropThresholdBytes = 256 * 1024,
  bitrateStepDownThresholdBytes = 384 * 1024,
  idrDropThresholdBytes = 1024 * 1024,
  drainResumeThresholdBytes = 128 * 1024,
  pliThrottleMs = 200,
  scaleDownHoldMs = 8000,
  scaleUpHoldMs = 15000,
  scaleCooldownMs = 20000,
} = {}) {
  let active = false;
  let frameSeq = 0;
  let needIdrAfterDrain = false;
  let lastPliAt = 0;
  let maxBitrateKbps = 40000;
  let currentBitrateKbps = 40000;
  let minBitrateKbps = 800;
  let isWanPath = false;
  let scalePolicy = 'auto';
  let sourceWidth = 0;
  let sourceHeight = 0;
  let currentScaleTier = 0;
  let currentEncodedWidth = 0;
  let currentEncodedHeight = 0;
  let downscaleSinceAt = 0;
  let upscaleSinceAt = 0;
  let upscaleWindowDropsBase = 0;
  let lastScaleChangeAt = 0;
  let baselineRttMs = null;
  let healthyRttStreak = 0;
  let bloatStreak = 0;
  let wanRttStreak = 0;
  let sessionStartAt = 0;
  let cleanSinceAt = 0;
  let cleanDropsBase = 0;
  let lastRttAdjustAt = 0;
  let congestionCeilingKbps = null;
  let congestionCeilingUntilAt = 0;
  let lastBackpressurePliAt = 0;
  let lastOvershootAdjustAt = 0;
  let lastKeyframeSentAt = 0;
  let txWindowStartAt = 0;
  let txWindowBytes = 0;
  let actualTxKbps = 0;
  let hasTxSample = false;
  let sentFrames = 0;
  let droppedDeltaFrames = 0;
  let droppedIdrFrames = 0;

  function applyScaleTier(nextTier, now, { forceEmit = false } = {}) {
    const clampedTier = Math.max(0, Math.min(MACH_SCALE_TIERS.length - 1, nextTier));
    const maxEdge = MACH_SCALE_TIERS[clampedTier].maxLongEdge;
    const dims = computeScaledDimensions(sourceWidth, sourceHeight, maxEdge);
    const dimsChanged =
      dims.width > 0 &&
      dims.height > 0 &&
      (dims.width !== currentEncodedWidth || dims.height !== currentEncodedHeight);
    if (!forceEmit && clampedTier === currentScaleTier && !dimsChanged) {
      return null;
    }
    currentScaleTier = clampedTier;
    if (dims.width > 0 && dims.height > 0) {
      currentEncodedWidth = dims.width;
      currentEncodedHeight = dims.height;
    }
    lastScaleChangeAt = now;
    downscaleSinceAt = 0;
    upscaleSinceAt = 0;
    upscaleWindowDropsBase = droppedDeltaFrames + droppedIdrFrames;
    if (currentEncodedWidth >= 64 && currentEncodedHeight >= 64) {
      onReconfigureResolution({
        width: currentEncodedWidth,
        height: currentEncodedHeight,
        tier: currentScaleTier,
      });
      return {
        action: 'scale_change',
        tier: currentScaleTier,
        width: currentEncodedWidth,
        height: currentEncodedHeight,
      };
    }
    return null;
  }

  function configure({
    bitrateKbps = 40000,
    initialBitrateKbps = null,
    minKbps = 800,
    isWanPath: wan = false,
    scalePolicy: policy = 'auto',
    sourceWidth: srcW = 0,
    sourceHeight: srcH = 0,
    initialScaleTier = null,
  } = {}) {
    maxBitrateKbps = Math.max(800, Math.round(Number(bitrateKbps) || 40000));
    minBitrateKbps = Math.max(800, Math.min(maxBitrateKbps, Math.round(Number(minKbps) || 800)));
    isWanPath = Boolean(wan);
    scalePolicy = policy === 'native' ? 'native' : 'auto';
    sourceWidth = Math.max(0, Math.round(Number(srcW) || 0)) & ~1;
    sourceHeight = Math.max(0, Math.round(Number(srcH) || 0)) & ~1;
    const initScale =
      Number.isInteger(initialScaleTier) && initialScaleTier >= 0 && initialScaleTier < MACH_SCALE_TIERS.length
        ? {
            tier: initialScaleTier,
            ...computeScaledDimensions(sourceWidth, sourceHeight, MACH_SCALE_TIERS[initialScaleTier].maxLongEdge),
          }
        : resolveInitialScaleTier({ isWanPath, scalePolicy, sourceWidth, sourceHeight });
    currentScaleTier = initScale.tier;
    currentEncodedWidth = initScale.width;
    currentEncodedHeight = initScale.height;
    downscaleSinceAt = 0;
    upscaleSinceAt = 0;
    upscaleWindowDropsBase = 0;
    lastScaleChangeAt = 0;

    const initVal = Number(initialBitrateKbps);
    currentBitrateKbps =
      Number.isFinite(initVal) && initVal > 0
        ? Math.max(minBitrateKbps, Math.min(maxBitrateKbps, Math.round(initVal)))
        : maxBitrateKbps;
    baselineRttMs = null;
    healthyRttStreak = 0;
    bloatStreak = 0;
    wanRttStreak = 0;
    sessionStartAt = nowFn();
    cleanSinceAt = sessionStartAt;
    cleanDropsBase = 0;
    lastRttAdjustAt = 0;
    congestionCeilingKbps = null;
    congestionCeilingUntilAt = 0;
    lastBackpressurePliAt = 0;
    lastOvershootAdjustAt = 0;
    lastKeyframeSentAt = 0;
    txWindowStartAt = nowFn();
    txWindowBytes = 0;
    actualTxKbps = 0;
    hasTxSample = false;
    sentFrames = 0;
    droppedDeltaFrames = 0;
    droppedIdrFrames = 0;
    active = true;
    needIdrAfterDrain = false;
  }

  function setScalePolicy(nextPolicy) {
    const normalized = nextPolicy === 'native' ? 'native' : 'auto';
    if (normalized === scalePolicy) return null;
    scalePolicy = normalized;
    if (!active || sourceWidth < 64 || sourceHeight < 64) return null;
    const now = nowFn();
    if (scalePolicy === 'native') {
      if (currentScaleTier !== 0) {
        return applyScaleTier(0, now, { forceEmit: true });
      }
      return null;
    }
    // Switched back to 'auto' on WAN: jump directly to sweet-spot tier if currently native on >1920 display
    if (isWanPath && currentScaleTier === 0 && Math.max(sourceWidth, sourceHeight) > 1920) {
      const targetTier = currentBitrateKbps < 2000 ? 3 : 2;
      return applyScaleTier(targetTier, now, { forceEmit: true });
    }
    return null;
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
      let scaleTarget = null;
      if (active && scalePolicy === 'auto' && currentScaleTier === 0 && Math.max(sourceWidth, sourceHeight) > 1920) {
        const dims = computeScaledDimensions(sourceWidth, sourceHeight, MACH_SCALE_TIERS[2].maxLongEdge);
        if (dims.width >= 64 && dims.height >= 64) {
          currentScaleTier = 2;
          currentEncodedWidth = dims.width;
          currentEncodedHeight = dims.height;
          lastScaleChangeAt = nowFn();
          downscaleSinceAt = 0;
          upscaleSinceAt = 0;
          upscaleWindowDropsBase = droppedDeltaFrames + droppedIdrFrames;
          scaleTarget = { width: dims.width, height: dims.height, tier: 2 };
        }
      }
      onWanPathChanged(true, scaleTarget);
    }
  }

  function evaluateAdaptiveScaleTier(now = nowFn(), rttMs = null) {
    if (!active || sourceWidth < 64 || sourceHeight < 64) return null;
    if (!isWanPath || scalePolicy === 'native') {
      downscaleSinceAt = 0;
      upscaleSinceAt = 0;
      if (currentScaleTier !== 0) {
        return applyScaleTier(0, now, { forceEmit: true });
      }
      return null;
    }

    if (lastScaleChangeAt > 0 && now - lastScaleChangeAt < scaleCooldownMs) {
      return null;
    }

    // Protect first 5s cold-start IDR burst from triggering premature downscale
    const inColdStart = sessionStartAt > 0 && now - sessionStartAt < 5000;

    const tierDef = MACH_SCALE_TIERS[currentScaleTier];
    // Downscale check: sustained low bitrate for >= scaleDownHoldMs (8s) under real active load
    // (never downscale an idle static desktop merely because an earlier congestion ceiling exists).
    const underRealLoadOrCongestion =
      !hasTxSample || actualTxKbps >= currentBitrateKbps * 0.5;
    if (
      !inColdStart &&
      currentScaleTier < MACH_SCALE_TIERS.length - 1 &&
      currentBitrateKbps < tierDef.downKbps &&
      underRealLoadOrCongestion
    ) {
      upscaleSinceAt = 0;
      if (downscaleSinceAt === 0) {
        downscaleSinceAt = now;
        return null;
      }
      if (now - downscaleSinceAt >= scaleDownHoldMs) {
        // Skip directly to a lower tier that actually reduces dimensions
        let candidate = currentScaleTier + 1;
        while (candidate < MACH_SCALE_TIERS.length) {
          const candDims = computeScaledDimensions(sourceWidth, sourceHeight, MACH_SCALE_TIERS[candidate].maxLongEdge);
          if (candDims.width < currentEncodedWidth || candDims.height < currentEncodedHeight) {
            return applyScaleTier(candidate, now);
          }
          candidate += 1;
        }
      }
      return null;
    }
    downscaleSinceAt = 0;

    // Upscale check: sustained high bitrate across +40% hysteresis band for >= scaleUpHoldMs (15s),
    // zero packet drops in window, and stable RTT.
    if (currentScaleTier > 0 && currentBitrateKbps >= tierDef.upKbps) {
      const totalDrops = droppedDeltaFrames + droppedIdrFrames;
      const rttStable =
        rttMs === null ||
        baselineRttMs === null ||
        rttMs <= Math.max(baselineRttMs + 18, baselineRttMs * 1.35);
      if (!rttStable) {
        upscaleSinceAt = 0;
        return null;
      }
      if (upscaleSinceAt === 0) {
        upscaleSinceAt = now;
        upscaleWindowDropsBase = totalDrops;
        return null;
      }
      if (totalDrops > upscaleWindowDropsBase) {
        // Reset upscale hold window whenever a drop occurs
        upscaleSinceAt = now;
        upscaleWindowDropsBase = totalDrops;
        return null;
      }
      if (now - upscaleSinceAt >= scaleUpHoldMs) {
        let candidate = currentScaleTier - 1;
        while (candidate >= 0) {
          const candDims = computeScaledDimensions(sourceWidth, sourceHeight, MACH_SCALE_TIERS[candidate].maxLongEdge);
          if (candDims.width > currentEncodedWidth || candDims.height > currentEncodedHeight || candidate === 0) {
            return applyScaleTier(candidate, now);
          }
          candidate -= 1;
        }
      }
      return null;
    }

    upscaleSinceAt = 0;
    return null;
  }

  function handleRttFeedback(rttMs) {
    if (!active) return null;
    const rtt = Number(rttMs);
    if (!Number.isFinite(rtt) || rtt <= 0) return null;
    const now = nowFn();
    if (!isWanPath) {
      if (rtt > 25) {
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
      // Slow downward EMA so a single transient 28ms sample cannot collapse baseline & bloatThreshold
      baselineRttMs = Math.round((baselineRttMs * 0.9 + rtt * 0.1) * 10) / 10;
    } else {
      // Very slow upward drift so initial spikes or congestion never raise the baseline
      baselineRttMs = Math.min(baselineRttMs + 0.3, rtt);
    }

    const bloatThreshold = Math.max(baselineRttMs + 45, baselineRttMs * 1.65);
    const recoverThreshold = isWanPath
      ? Math.max(80, baselineRttMs + 22)
      : Math.max(80, baselineRttMs * 1.35);

    if (rtt > bloatThreshold) {
      healthyRttStreak = 0;
      bloatStreak += 1;
      const dc = getDataChannel();
      const hasQueuePressure = Boolean(dc && Number(dc.bufferedAmount) > 32 * 1024);
      const isSevereSpike = rtt > bloatThreshold + 50;
      // Require 2 consecutive elevated samples, SCTP queue pressure, or severe spike (> +50ms over threshold)
      // and a 2500ms drain cooldown so one congestion wave cannot double-tap bitrate while ICE RTT drains.
      if (
        (bloatStreak >= 2 || hasQueuePressure || isSevereSpike) &&
        now - lastRttAdjustAt >= 2500 &&
        currentBitrateKbps > minBitrateKbps
      ) {
        lastRttAdjustAt = now;
        bloatStreak = 0;
        const isIdleJitter = hasTxSample && actualTxKbps < currentBitrateKbps * 0.5;
        const isSaturated = !isIdleJitter;
        if (isSaturated) {
          const stepTarget = Math.round(currentBitrateKbps * 0.65);
          // Only clamp by actualTxKbps when actively saturated (>=70% of target) so stopping motion
          // right after a spike cannot crush bitrate down to an idle-rate floor.
          const capByActual =
            actualTxKbps >= currentBitrateKbps * 0.7 ? Math.round(actualTxKbps * 0.85) : stepTarget;
          currentBitrateKbps = Math.max(minBitrateKbps, Math.min(stepTarget, capByActual));
          congestionCeilingKbps = Math.max(
            minBitrateKbps,
            Math.round(
              (actualTxKbps >= currentBitrateKbps * 0.7
                ? Math.min(currentBitrateKbps, actualTxKbps)
                : currentBitrateKbps) * 1.05
            )
          );
          congestionCeilingUntilAt = now + 8000;
          cleanSinceAt = now;
          cleanDropsBase = droppedDeltaFrames + droppedIdrFrames;
        } else {
          // Idle/low-load external jitter: gentle backoff without locking a low ceiling
          currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 0.8));
        }
        onReconfigureBitrate(currentBitrateKbps);
        evaluateAdaptiveScaleTier(now, rtt);
        return {
          action: 'step_down',
          bitrateKbps: currentBitrateKbps,
          rttMs: rtt,
          baselineRttMs,
          saturated: isSaturated,
        };
      }
      evaluateAdaptiveScaleTier(now, rtt);
      return null;
    }

    bloatStreak = 0;

    // Fast congestion ceiling relaxation (+15% every 8s) and full clear after 20s of zero-drop clean RTT
    const totalDropsNow = droppedDeltaFrames + droppedIdrFrames;
    if (totalDropsNow > cleanDropsBase) {
      cleanSinceAt = now;
      cleanDropsBase = totalDropsNow;
    }
    if (congestionCeilingKbps !== null) {
      if (now - cleanSinceAt >= 20000) {
        congestionCeilingKbps = null;
        congestionCeilingUntilAt = 0;
      } else if (now >= congestionCeilingUntilAt) {
        const relaxed = Math.round(congestionCeilingKbps * 1.15);
        if (relaxed >= maxBitrateKbps) {
          congestionCeilingKbps = null;
          congestionCeilingUntilAt = 0;
        } else {
          congestionCeilingKbps = relaxed;
          congestionCeilingUntilAt = now + 8000;
        }
      }
    }

    const effectiveMaxKbps =
      congestionCeilingKbps !== null
        ? Math.min(maxBitrateKbps, congestionCeilingKbps)
        : maxBitrateKbps;

    if (rtt <= recoverThreshold && currentBitrateKbps < effectiveMaxKbps) {
      // On WAN, avoid blind-ramping above the 2600 kbps steady baseline during static/idle desktop,
      // while allowing clean zero-drop self-healing up to 2600 kbps and normal ramp-up on short office motion (>= 45% tx).
      const WAN_STATIC_HEAL_CAP_KBPS = 2600;
      const isFastLan = !isWanPath && rtt <= 12 && baselineRttMs <= 12;
      const canStaticSelfHeal =
        isWanPath &&
        congestionCeilingKbps === null &&
        totalDropsNow === cleanDropsBase &&
        currentBitrateKbps < WAN_STATIC_HEAL_CAP_KBPS;
      if (!isFastLan && !canStaticSelfHeal && sentFrames > 0 && actualTxKbps < currentBitrateKbps * 0.45) {
        healthyRttStreak = 0;
        evaluateAdaptiveScaleTier(now, rtt);
        return null;
      }
      healthyRttStreak += 1;
      const neededStreak = isFastLan ? 1 : 2;
      const cooldownMs = isFastLan ? 1000 : 2500;
      const factor = isFastLan ? 2.0 : 1.12;
      if (healthyRttStreak >= neededStreak && now - lastRttAdjustAt >= cooldownMs) {
        healthyRttStreak = 0;
        lastRttAdjustAt = now;
        const stepCap =
          canStaticSelfHeal && sentFrames > 0 && actualTxKbps < currentBitrateKbps * 0.45
            ? Math.min(effectiveMaxKbps, WAN_STATIC_HEAL_CAP_KBPS)
            : effectiveMaxKbps;
        currentBitrateKbps = Math.min(stepCap, Math.round(currentBitrateKbps * factor));
        onReconfigureBitrate(currentBitrateKbps);
        evaluateAdaptiveScaleTier(now, rtt);
        return { action: 'step_up', bitrateKbps: currentBitrateKbps, rttMs: rtt, baselineRttMs };
      }
    } else {
      healthyRttStreak = 0;
    }
    evaluateAdaptiveScaleTier(now, rtt);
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

    // On WAN links (e.g. 3.5 Mbps), leave headroom for a single ~52KB static clarity IDR + deltas
    // (96KB drop / 80KB step-down, plus a 400ms keyframe grace window) while keeping sustained queues < 250ms.
    const now = nowFn();
    const bytesPerSec = (currentBitrateKbps * 1000) / 8;
    const inKeyframeGrace = isWanPath && lastKeyframeSentAt > 0 && now - lastKeyframeSentAt < 400;
    const baseDeltaDrop = isWanPath
      ? Math.min(deltaDropThresholdBytes, Math.max(96 * 1024, Math.round(bytesPerSec * 0.14)))
      : deltaDropThresholdBytes;
    const effDeltaDrop = inKeyframeGrace ? Math.max(baseDeltaDrop, 128 * 1024) : baseDeltaDrop;
    const effStepDown = isWanPath
      ? Math.min(bitrateStepDownThresholdBytes, Math.max(80 * 1024, Math.round(bytesPerSec * 0.12)))
      : bitrateStepDownThresholdBytes;
    const effIdrDrop = isWanPath ? Math.min(idrDropThresholdBytes, 256 * 1024) : idrDropThresholdBytes;
    const effDrainResume = isWanPath
      ? Math.min(drainResumeThresholdBytes, 24 * 1024)
      : drainResumeThresholdBytes;

    const buffered = Number(dc.bufferedAmount) || 0;
    if (
      !inKeyframeGrace &&
      buffered > effStepDown &&
      currentBitrateKbps > minBitrateKbps &&
      (!isWanPath || now - lastRttAdjustAt >= 2500)
    ) {
      lastRttAdjustAt = now;
      currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * (isWanPath ? 0.85 : 0.8)));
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
        lastKeyframeSentAt = now;
      }
      sentFrames += 1;
      txWindowBytes += payload.byteLength;
      const winElapsedMs = now - txWindowStartAt;
      if (winElapsedMs >= 1000) {
        actualTxKbps = Math.round((txWindowBytes * 8) / winElapsedMs);
        hasTxSample = true;
        txWindowBytes = 0;
        txWindowStartAt = now;
        // Guard against sustained encoder VBR overshoot on WAN without punishing single-frame IDR spikes
        if (
          isWanPath &&
          !inKeyframeGrace &&
          actualTxKbps > currentBitrateKbps * 1.25 &&
          currentBitrateKbps > minBitrateKbps &&
          now - lastOvershootAdjustAt >= 2500 &&
          now - lastRttAdjustAt >= 2500
        ) {
          lastOvershootAdjustAt = now;
          currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 0.85));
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
      scalePolicy,
      sourceWidth,
      sourceHeight,
      currentScaleTier,
      currentEncodedWidth,
      currentEncodedHeight,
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
    setScalePolicy,
    evaluateAdaptiveScaleTier,
    stop,
    handlePli,
    handleRttFeedback,
    handleSidecarFrame,
    getStats,
  };
}

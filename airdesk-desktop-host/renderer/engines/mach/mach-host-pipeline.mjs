// AirDesk v0.28.0 — Host-side Mach Phase 2 pipeline coordinator
// Fragments raw Sidecar frames into AMF1 packets, enforces mach-video DC backpressure,
// throttles PLI -> ForceIDR, runs WAN anti-bufferbloat + full-bandwidth adaptive GPU scaling,
// records a 500ms observability timeline, and triggers seamless fallback to Phase 1 WebRTC on error.

import {
  AMF1_HEADER_BYTES,
  computeSafeMaxPayloadBytes,
  decodeAmf1Flags,
  fragmentMachFrame,
} from './mach-packet.mjs';

export const MACH_SCALE_TIERS = Object.freeze([
  Object.freeze({ tier: 0, maxLongEdge: 0, downKbps: 8500, upKbps: Infinity }),
  Object.freeze({ tier: 1, maxLongEdge: 2560, downKbps: 4200, upKbps: 12000 }),
  Object.freeze({ tier: 2, maxLongEdge: 1920, downKbps: 1650, upKbps: 7500 }),
  Object.freeze({ tier: 3, maxLongEdge: 1600, downKbps: 1200, upKbps: 3000 }),
  Object.freeze({ tier: 4, maxLongEdge: 1280, downKbps: 0, upKbps: 1900 }),
]);

export function resolveEffectiveTopTier(sourceWidth, sourceHeight) {
  const srcW = Math.max(0, Math.round(Number(sourceWidth) || 0)) & ~1;
  const srcH = Math.max(0, Math.round(Number(sourceHeight) || 0)) & ~1;
  const maxEdge = Math.max(srcW, srcH);
  if (maxEdge <= 0 || maxEdge > 2560) return 0;
  if (maxEdge > 1920) return 1;
  if (maxEdge > 1600) return 2;
  if (maxEdge > 1280) return 3;
  return 4;
}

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
  if (!isWanPath || policy === 'native') {
    return { tier: 0, width: srcW, height: srcH };
  }
  const maxEdge = Math.max(srcW, srcH);
  if (maxEdge <= 0) {
    return { tier: 0, width: srcW, height: srcH };
  }
  if (maxEdge <= 1920) {
    const topTier = resolveEffectiveTopTier(srcW, srcH);
    return { tier: topTier, width: srcW, height: srcH };
  }
  const dims = computeScaledDimensions(srcW, srcH, MACH_SCALE_TIERS[2].maxLongEdge);
  return { tier: 2, width: dims.width, height: dims.height };
}

export function createMachRttSourceTracker({ iceFreshTimeoutMs = 1500 } = {}) {
  let prevPairId = '';
  let prevResponsesReceived = -1;
  let lastFreshIceRttAt = 0;
  let lastFreshIceRttMs = null;

  function onIcePairStats({
    pairId = '',
    currentRoundTripTime = null,
    responsesReceived = null,
    nowMs = Date.now(),
  } = {}) {
    const rttMs =
      typeof currentRoundTripTime === 'number' && Number.isFinite(currentRoundTripTime)
        ? Math.round(currentRoundTripTime * 1000)
        : null;
    const normalizedPairId = String(pairId || '');
    if (normalizedPairId !== prevPairId) {
      prevPairId = normalizedPairId;
      prevResponsesReceived = -1;
    }

    let isNew = false;
    if (typeof responsesReceived === 'number' && Number.isFinite(responsesReceived) && responsesReceived >= 0) {
      isNew = prevResponsesReceived >= 0 ? responsesReceived > prevResponsesReceived : responsesReceived > 0;
      prevResponsesReceived = responsesReceived;
    } else if (rttMs !== null && rttMs > 0) {
      isNew = lastFreshIceRttAt === 0 || nowMs - lastFreshIceRttAt >= 20000;
    }

    if (isNew && rttMs !== null && rttMs > 0) {
      lastFreshIceRttAt = nowMs;
      lastFreshIceRttMs = rttMs;
      return { fresh: true, rttMs, source: 'ice' };
    }
    return { fresh: false, rttMs, source: 'ice_stale' };
  }

  function onAppRttSample({ rttMs = null, nowMs = Date.now() } = {}) {
    const rtt = Number(rttMs);
    if (!Number.isFinite(rtt) || rtt <= 0) {
      return { accept: false, rttMs: null, source: 'invalid' };
    }
    if (lastFreshIceRttAt > 0 && nowMs - lastFreshIceRttAt <= iceFreshTimeoutMs) {
      return { accept: false, rttMs: Math.round(rtt), source: 'ice_recent' };
    }
    return { accept: true, rttMs: Math.round(rtt), source: 'app_ping' };
  }

  function reset() {
    prevPairId = '';
    prevResponsesReceived = -1;
    lastFreshIceRttAt = 0;
    lastFreshIceRttMs = null;
  }

  return {
    onIcePairStats,
    onAppRttSample,
    reset,
    getState: () => ({
      prevPairId,
      prevResponsesReceived,
      lastFreshIceRttAt,
      lastFreshIceRttMs,
    }),
  };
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
  coldStartHoldMs = 12000,
  scaleDownHoldMs = 8000,
  scaleUpHoldMs = 15000,
  scaleCooldownMs = 20000,
  timelineMaxEntries = 120,
} = {}) {
  let active = false;
  let frameSeq = 0;
  let needIdrAfterDrain = false;
  let pendingPliAfterDrain = false;
  let pendingPliReason = '';
  let pendingPliSinceAt = 0;
  let pendingPliTimer = null;
  const PENDING_PLI_MAX_WAIT_MS = 600;

  function clearPendingPliTimer() {
    if (pendingPliTimer) {
      clearTimeout(pendingPliTimer);
      pendingPliTimer = null;
    }
  }
  let lastPliAt = 0;
  let configuredMaxBitrateKbps = 40000;
  let maxBitrateKbps = 40000;
  let currentBitrateKbps = 40000;
  let minBitrateKbps = 800;
  let isWanPath = false;
  let wanLockedByTransport = false;
  let wanTrigger = 'lan';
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
  let lastObservedRttMs = null;
  let healthyRttStreak = 0;
  let bloatStreak = 0;
  let wanRttStreak = 0;
  let lanRecoverRttStreak = 0;
  let sessionStartAt = 0;
  let cleanSinceAt = 0;
  let cleanDropsBase = 0;
  let lastRttAdjustAt = 0;
  let lastRttDropsBase = 0;
  let congestionCeilingKbps = null;
  let congestionCeilingUntilAt = 0;
  let lastBpSafeCapKbps = null;
  let lastBackpressurePliAt = 0;
  let lastOvershootAdjustAt = 0;
  let overshootStreak = 0;
  let lastKeyframeSentAt = 0;
  let txWindowStartAt = 0;
  let txWindowBytes = 0;
  let txWindowHadKeyframe = false;
  let actualTxKbps = 0;
  let hasTxSample = false;
  let sentFrames = 0;
  let droppedDeltaFrames = 0;
  let droppedIdrFrames = 0;

  // 500ms timeline ring buffer (pure in-memory, zero network overhead)
  const timeline = [];
  let lastTimelineAt = 0;
  let tlSctpBufMax = 0;
  let tlFramesSent = 0;
  let tlIdrSent = 0;
  let tlIdrMaxBytes = 0;
  let tlDeltaBytesSum = 0;
  let tlDeltaCount = 0;
  let tlDropDelta = 0;
  let tlDropIdr = 0;
  let tlPliRxCount = 0;
  let lastPliReason = '';
  let lastAbrEvent = '';

  function resetTimelineWindow(now) {
    lastTimelineAt = now;
    tlSctpBufMax = 0;
    tlFramesSent = 0;
    tlIdrSent = 0;
    tlIdrMaxBytes = 0;
    tlDeltaBytesSum = 0;
    tlDeltaCount = 0;
    tlDropDelta = 0;
    tlDropIdr = 0;
    tlPliRxCount = 0;
  }

  function flushTimelineSampleIfDue(now, currentBuffered = null) {
    if (!active) return;
    if (lastTimelineAt === 0) {
      lastTimelineAt = now;
      return;
    }
    if (now - lastTimelineAt < 500) return;
    const dc = getDataChannel();
    const bufNow = currentBuffered !== null ? currentBuffered : Number(dc && dc.bufferedAmount) || 0;
    if (bufNow > tlSctpBufMax) tlSctpBufMax = bufNow;
    timeline.push({
      ts: now,
      targetKbps: currentBitrateKbps,
      actualTxKbps,
      ceilingKbps: congestionCeilingKbps,
      isWanPath,
      wanTrigger,
      scaleTier: currentScaleTier,
      encW: currentEncodedWidth,
      encH: currentEncodedHeight,
      sctpBufMax: tlSctpBufMax,
      sctpBufNow: bufNow,
      framesSent: tlFramesSent,
      idrSent: tlIdrSent,
      idrMaxBytes: tlIdrMaxBytes,
      avgDeltaBytes: tlDeltaCount > 0 ? Math.round(tlDeltaBytesSum / tlDeltaCount) : 0,
      dropDelta: tlDropDelta,
      dropIdr: tlDropIdr,
      pliRxCount: tlPliRxCount,
      lastPliReason: tlPliRxCount > 0 ? lastPliReason : '',
      lastAbrEvent,
      rttMs: lastObservedRttMs,
      baseRttMs: baselineRttMs,
    });
    while (timeline.length > timelineMaxEntries) {
      timeline.shift();
    }
    resetTimelineWindow(now);
    lastAbrEvent = '';
  }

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
    const prevTier = currentScaleTier;
    currentScaleTier = clampedTier;
    if (dims.width > 0 && dims.height > 0) {
      currentEncodedWidth = dims.width;
      currentEncodedHeight = dims.height;
    }
    lastScaleChangeAt = now;
    downscaleSinceAt = 0;
    upscaleSinceAt = 0;
    upscaleWindowDropsBase = droppedDeltaFrames + droppedIdrFrames;
    lastAbrEvent = clampedTier > prevTier ? 'scale_down' : 'scale_up';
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
    wanTrigger: initWanTrigger = null,
    scalePolicy: policy = 'auto',
    sourceWidth: srcW = 0,
    sourceHeight: srcH = 0,
    initialScaleTier = null,
  } = {}) {
    configuredMaxBitrateKbps = Math.max(500, Math.round(Number(bitrateKbps) || 40000));
    maxBitrateKbps = configuredMaxBitrateKbps;
    minBitrateKbps = Math.max(500, Math.min(maxBitrateKbps, Math.round(Number(minKbps) || 800)));
    isWanPath = Boolean(wan);
    wanLockedByTransport = Boolean(wan);
    wanTrigger = initWanTrigger || (isWanPath ? 'init_wan' : 'lan');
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
    lastObservedRttMs = null;
    healthyRttStreak = 0;
    bloatStreak = 0;
    wanRttStreak = 0;
    lanRecoverRttStreak = 0;
    sessionStartAt = nowFn();
    cleanSinceAt = sessionStartAt;
    cleanDropsBase = 0;
    lastRttAdjustAt = 0;
    lastRttDropsBase = 0;
    congestionCeilingKbps = null;
    congestionCeilingUntilAt = 0;
    lastBpSafeCapKbps = null;
    lastPliAt = 0;
    lastBackpressurePliAt = 0;
    lastOvershootAdjustAt = 0;
    overshootStreak = 0;
    lastKeyframeSentAt = 0;
    txWindowStartAt = sessionStartAt;
    txWindowBytes = 0;
    txWindowHadKeyframe = false;
    actualTxKbps = 0;
    hasTxSample = false;
    sentFrames = 0;
    droppedDeltaFrames = 0;
    droppedIdrFrames = 0;
    timeline.length = 0;
    lastPliReason = '';
    lastAbrEvent = '';
    resetTimelineWindow(sessionStartAt);
    active = true;
    needIdrAfterDrain = false;
    pendingPliAfterDrain = false;
    pendingPliReason = '';
    pendingPliSinceAt = 0;
    clearPendingPliTimer();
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
    const maxEdge = Math.max(sourceWidth, sourceHeight);
    if (isWanPath && currentScaleTier === 0 && maxEdge > 1920) {
      const targetTier = currentBitrateKbps < 2000 ? 3 : 2;
      return applyScaleTier(targetTier, now, { forceEmit: true });
    }
    if (isWanPath && maxEdge <= 1920) {
      const topTier = resolveEffectiveTopTier(sourceWidth, sourceHeight);
      if (currentScaleTier < topTier) {
        currentScaleTier = topTier;
      }
    }
    return null;
  }

  function setWanPath(wan, { reason = null, locked = true } = {}) {
    const next = Boolean(wan);
    if (next && !isWanPath) {
      isWanPath = true;
      wanLockedByTransport = Boolean(locked);
      wanTrigger = reason || (locked ? 'ice_overlay' : 'rtt_30ms');
      lanRecoverRttStreak = 0;
      if (maxBitrateKbps > 12000) maxBitrateKbps = 12000;
      if (currentBitrateKbps > maxBitrateKbps) {
        currentBitrateKbps = maxBitrateKbps;
        onReconfigureBitrate(currentBitrateKbps);
      }
      let scaleTarget = null;
      const maxEdge = Math.max(sourceWidth, sourceHeight);
      if (active && scalePolicy === 'auto' && maxEdge > 0) {
        if (currentScaleTier === 0 && maxEdge > 1920) {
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
        } else if (maxEdge <= 1920) {
          const topTier = resolveEffectiveTopTier(sourceWidth, sourceHeight);
          if (currentScaleTier < topTier) {
            currentScaleTier = topTier;
          }
        }
      }
      onWanPathChanged(true, scaleTarget);
    } else if (next && isWanPath && locked) {
      wanLockedByTransport = true;
      if (reason) wanTrigger = reason;
    } else if (!next && isWanPath && !wanLockedByTransport) {
      isWanPath = false;
      wanTrigger = 'lan';
      wanRttStreak = 0;
      lanRecoverRttStreak = 0;
      lastBpSafeCapKbps = null;
      maxBitrateKbps = configuredMaxBitrateKbps;
      let scaleTarget = null;
      if (active && currentScaleTier !== 0 && sourceWidth >= 64 && sourceHeight >= 64) {
        const dims = computeScaledDimensions(sourceWidth, sourceHeight, 0);
        if (dims.width !== currentEncodedWidth || dims.height !== currentEncodedHeight) {
          currentScaleTier = 0;
          currentEncodedWidth = dims.width;
          currentEncodedHeight = dims.height;
          lastScaleChangeAt = nowFn();
          scaleTarget = { width: dims.width, height: dims.height, tier: 0 };
        } else {
          currentScaleTier = 0;
        }
      }
      onWanPathChanged(false, scaleTarget);
    }
  }

  function updateBitrateCeiling(nextMaxKbps) {
    const clampedMax = Math.max(500, Math.round(Number(nextMaxKbps) || configuredMaxBitrateKbps));
    configuredMaxBitrateKbps = clampedMax;
    maxBitrateKbps = isWanPath ? Math.min(clampedMax, 12000) : clampedMax;
    if (minBitrateKbps > maxBitrateKbps) {
      minBitrateKbps = maxBitrateKbps;
    }
    if (congestionCeilingKbps !== null && congestionCeilingKbps > maxBitrateKbps) {
      congestionCeilingKbps = maxBitrateKbps;
    }
    if (currentBitrateKbps > maxBitrateKbps) {
      currentBitrateKbps = maxBitrateKbps;
      lastAbrEvent = 'policy_ceiling_cut';
      if (active) onReconfigureBitrate(currentBitrateKbps);
    }
    return { maxBitrateKbps, currentBitrateKbps };
  }

  function evaluateAdaptiveScaleTier(now = nowFn(), rttMs = null) {
    if (!active || sourceWidth < 64 || sourceHeight < 64) return null;
    if (!isWanPath || scalePolicy === 'native') {
      downscaleSinceAt = 0;
      upscaleSinceAt = 0;
      if (currentScaleTier !== 0) {
        const dims = computeScaledDimensions(sourceWidth, sourceHeight, 0);
        if (dims.width !== currentEncodedWidth || dims.height !== currentEncodedHeight) {
          return applyScaleTier(0, now, { forceEmit: true });
        }
        currentScaleTier = 0;
      }
      return null;
    }

    const topEffectiveTier = resolveEffectiveTopTier(sourceWidth, sourceHeight);
    if (currentScaleTier < topEffectiveTier) {
      // Never stay on an empty tier above the monitor's native pixel capacity (prevents 1080p ping-pong).
      currentScaleTier = topEffectiveTier;
    }

    if (lastScaleChangeAt > 0 && now - lastScaleChangeAt < scaleCooldownMs) {
      return null;
    }

    // Protect first coldStartHoldMs (default 12s) soft-start ramp from triggering premature downscale
    const inColdStart = sessionStartAt > 0 && now - sessionStartAt < coldStartHoldMs;

    const tierDef = MACH_SCALE_TIERS[currentScaleTier];
    // Ensure a tier's downscale threshold never exceeds 75% of the active WAN bitrate cap
    const effectiveDownKbps = Math.min(tierDef.downKbps, Math.round(maxBitrateKbps * 0.75));
    // Downscale check: sustained low bitrate for >= scaleDownHoldMs (8s) under real active load
    // (never downscale an idle static desktop merely because an earlier congestion ceiling exists).
    const underRealLoadOrCongestion =
      !hasTxSample || actualTxKbps >= currentBitrateKbps * 0.5;
    if (
      !inColdStart &&
      currentScaleTier < MACH_SCALE_TIERS.length - 1 &&
      currentBitrateKbps < effectiveDownKbps &&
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

    // Upscale check: sustained high bitrate across hysteresis band for >= scaleUpHoldMs (15s),
    // zero packet drops in window, and stable RTT. Never upscale past topEffectiveTier.
    if (currentScaleTier > topEffectiveTier && currentBitrateKbps >= tierDef.upKbps) {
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
        upscaleSinceAt = now;
        upscaleWindowDropsBase = totalDrops;
        return null;
      }
      if (now - upscaleSinceAt >= scaleUpHoldMs) {
        let candidate = currentScaleTier - 1;
        while (candidate >= topEffectiveTier) {
          const candDims = computeScaledDimensions(sourceWidth, sourceHeight, MACH_SCALE_TIERS[candidate].maxLongEdge);
          if (candDims.width > currentEncodedWidth || candDims.height > currentEncodedHeight) {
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

  function computeBackpressureThresholds(now) {
    const bytesPerSec = (currentBitrateKbps * 1000) / 8;
    const inKeyframeGrace = isWanPath && lastKeyframeSentAt > 0 && now - lastKeyframeSentAt < 400;
    const effStepDown = isWanPath
      ? Math.min(bitrateStepDownThresholdBytes, Math.max(24 * 1024, Math.round(bytesPerSec * 0.12)))
      : bitrateStepDownThresholdBytes;
    const baseDeltaDrop = isWanPath
      ? Math.min(deltaDropThresholdBytes, Math.max(32 * 1024, Math.round(bytesPerSec * 0.16)))
      : deltaDropThresholdBytes;
    const effDeltaDrop = isWanPath && inKeyframeGrace
      ? Math.min(
          deltaDropThresholdBytes,
          Math.max(baseDeltaDrop + 16 * 1024, Math.round(bytesPerSec * 0.25))
        )
      : baseDeltaDrop;
    const effDrainResume = isWanPath
      ? Math.min(drainResumeThresholdBytes, Math.max(8 * 1024, Math.min(24 * 1024, Math.round(bytesPerSec * 0.05))))
      : drainResumeThresholdBytes;
    const effIdrDrop = isWanPath
      ? Math.min(idrDropThresholdBytes, Math.min(256 * 1024, Math.max(64 * 1024, baseDeltaDrop * 2)))
      : idrDropThresholdBytes;
    return {
      inKeyframeGrace,
      effStepDown,
      baseDeltaDrop,
      effDeltaDrop,
      effDrainResume,
      effIdrDrop,
    };
  }

  function emitIdrNow(reason, now) {
    if (now - lastPliAt < pliThrottleMs) return false;
    lastPliAt = now;
    clearPendingPliTimer();
    onRequestIdr(reason);
    return true;
  }

  function flushPendingPliIfReady(now, buffered, thresholds) {
    if (!pendingPliAfterDrain || needIdrAfterDrain) return false;
    const drained = buffered < thresholds.effDrainResume;
    const timedOutUnderStepDown =
      buffered <= thresholds.effStepDown &&
      pendingPliSinceAt > 0 &&
      now - pendingPliSinceAt >= PENDING_PLI_MAX_WAIT_MS;
    if (!drained && !timedOutUnderStepDown) return false;
    const mergedReason = pendingPliReason || 'pending_pli';
    if (emitIdrNow(mergedReason, now)) {
      pendingPliAfterDrain = false;
      pendingPliReason = '';
      pendingPliSinceAt = 0;
      return true;
    }
    return false;
  }

  function handleRttFeedback(rttMs) {
    if (!active) return null;
    const rtt = Number(rttMs);
    if (!Number.isFinite(rtt) || rtt <= 0) return null;
    const now = nowFn();
    lastObservedRttMs = rtt;
    const totalDropsNow = droppedDeltaFrames + droppedIdrFrames;

    const dcForFlush = getDataChannel();
    const bufForFlush = Number(dcForFlush && dcForFlush.bufferedAmount) || 0;
    flushPendingPliIfReady(now, bufForFlush, computeBackpressureThresholds(now));

    // A4: require 4 consecutive samples > 30ms (8s) before promoting LAN -> WAN,
    // and allow reversible WAN -> LAN recovery after 6 consecutive clean <= 15ms samples (12s)
    // when WAN was triggered by transient RTT rather than Relay/Tailscale.
    if (!isWanPath) {
      if (rtt > 30) {
        wanRttStreak += 1;
        if (wanRttStreak >= 4) {
          setWanPath(true, { reason: 'rtt_30ms', locked: false });
        }
      } else {
        wanRttStreak = 0;
      }
    } else if (!wanLockedByTransport) {
      if (rtt <= 15 && totalDropsNow === cleanDropsBase) {
        lanRecoverRttStreak += 1;
        if (lanRecoverRttStreak >= 6) {
          setWanPath(false);
        }
      } else {
        lanRecoverRttStreak = 0;
      }
    }

    if (baselineRttMs === null) {
      baselineRttMs = rtt;
    } else if (rtt < baselineRttMs) {
      // Slow downward EMA so a single transient sample cannot collapse baseline & bloatThreshold
      baselineRttMs = Math.round((baselineRttMs * 0.9 + rtt * 0.1) * 10) / 10;
    } else {
      // Very slow upward drift so initial spikes or congestion never raise the baseline
      baselineRttMs = Math.min(baselineRttMs + 0.3, rtt);
    }

    const bloatThreshold = Math.max(baselineRttMs + 45, baselineRttMs * 1.65);
    const recoverThreshold = isWanPath
      ? Math.max(80, baselineRttMs + 22)
      : Math.max(80, baselineRttMs * 1.35);

    const { inKeyframeGrace, effStepDown } = computeBackpressureThresholds(now);

    if (rtt > bloatThreshold) {
      healthyRttStreak = 0;
      bloatStreak += 1;
      const dc = getDataChannel();
      const bufNow = Number(dc && dc.bufferedAmount) || 0;
      if (bufNow > tlSctpBufMax) tlSctpBufMax = bufNow;
      // A2: never let an in-flight IDR bypass bloatStreak; scale queue pressure gate with effStepDown
      const hasQueuePressure = Boolean(!inKeyframeGrace && bufNow > Math.round(effStepDown * 0.75));
      const isSevereSpike = rtt > bloatThreshold + 50;
      if (
        (bloatStreak >= 2 || hasQueuePressure || isSevereSpike) &&
        now - lastRttAdjustAt >= 2500 &&
        currentBitrateKbps > minBitrateKbps
      ) {
        const hadDropsSinceLastRtt = totalDropsNow > lastRttDropsBase;
        lastRttAdjustAt = now;
        lastRttDropsBase = totalDropsNow;
        bloatStreak = 0;
        const isIdleJitter =
          !hadDropsSinceLastRtt &&
          !hasQueuePressure &&
          hasTxSample &&
          actualTxKbps < currentBitrateKbps * 0.5;
        const isSaturated = !isIdleJitter;
        if (isSaturated) {
          // A2: gentle 0.82x backoff on moderate RTT bloat with 0 drops; 0.68x on severe spike or packet drops
          const brakeFactor = isSevereSpike || hadDropsSinceLastRtt || hasQueuePressure ? 0.68 : 0.82;
          const stepTarget = Math.round(currentBitrateKbps * brakeFactor);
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
          cleanDropsBase = totalDropsNow;
          lastAbrEvent = 'rtt_bloat';
        } else {
          // Idle/low-load external jitter: gentle backoff without locking a low ceiling
          currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 0.8));
          lastAbrEvent = 'rtt_idle_jitter';
        }
        onReconfigureBitrate(currentBitrateKbps);
        evaluateAdaptiveScaleTier(now, rtt);
        flushTimelineSampleIfDue(now, bufNow);
        return {
          action: 'step_down',
          bitrateKbps: currentBitrateKbps,
          rttMs: rtt,
          baselineRttMs,
          saturated: isSaturated,
        };
      }
      evaluateAdaptiveScaleTier(now, rtt);
      flushTimelineSampleIfDue(now, bufNow);
      return null;
    }

    bloatStreak = 0;

    // Fast congestion ceiling relaxation (+15% every 8s) and full clear after 20s of zero-drop clean RTT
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
      const highLatencyWan = isWanPath && baselineRttMs !== null && baselineRttMs >= 100;
      const baseStaticHealCap = highLatencyWan ? 1400 : 2600;
      const wanStaticHealCapKbps =
        lastBpSafeCapKbps !== null ? Math.min(baseStaticHealCap, lastBpSafeCapKbps) : baseStaticHealCap;
      const WAN_ACTIVE_TX_RATIO = 0.25;
      // A4: relax fast-LAN threshold to <= 20ms and allow clean LAN <= 25ms to heal to full bitrate
      const isFastLan = !isWanPath && rtt <= 20 && baselineRttMs <= 20;
      const canLanStaticHeal = !isWanPath && rtt <= 25 && totalDropsNow === cleanDropsBase;
      const canWanStaticSelfHeal =
        isWanPath &&
        congestionCeilingKbps === null &&
        totalDropsNow === cleanDropsBase &&
        currentBitrateKbps < wanStaticHealCapKbps;
      if (
        !isFastLan &&
        !canLanStaticHeal &&
        !canWanStaticSelfHeal &&
        sentFrames > 0 &&
        actualTxKbps < currentBitrateKbps * WAN_ACTIVE_TX_RATIO
      ) {
        healthyRttStreak = 0;
        evaluateAdaptiveScaleTier(now, rtt);
        flushTimelineSampleIfDue(now);
        return null;
      }
      healthyRttStreak += 1;
      const neededStreak = isFastLan ? 1 : 2;
      const cooldownMs = isFastLan ? 1000 : 2500;
      // A2: faster recovery (+18%) below 90% of ceiling or during clean static self-heal, gentle probe (+8%) near ceiling
      const nearCeiling =
        congestionCeilingKbps !== null && currentBitrateKbps >= Math.round(congestionCeilingKbps * 0.9);
      const factor = isFastLan
        ? 2.0
        : canWanStaticSelfHeal
          ? 1.18
          : congestionCeilingKbps !== null
            ? nearCeiling
              ? 1.08
              : 1.18
            : 1.12;
      if (healthyRttStreak >= neededStreak && now - lastRttAdjustAt >= cooldownMs) {
        healthyRttStreak = 0;
        lastRttAdjustAt = now;
        const drivenByActiveTraffic = sentFrames > 0 && actualTxKbps >= currentBitrateKbps * 0.5;
        const stepCap =
          canWanStaticSelfHeal && sentFrames > 0 && actualTxKbps < currentBitrateKbps * WAN_ACTIVE_TX_RATIO
            ? Math.min(effectiveMaxKbps, wanStaticHealCapKbps)
            : effectiveMaxKbps;
        currentBitrateKbps = Math.min(stepCap, Math.round(currentBitrateKbps * factor));
        if (drivenByActiveTraffic && lastBpSafeCapKbps !== null && currentBitrateKbps >= lastBpSafeCapKbps) {
          lastBpSafeCapKbps = null;
        }
        lastAbrEvent = 'step_up';
        onReconfigureBitrate(currentBitrateKbps);
        evaluateAdaptiveScaleTier(now, rtt);
        flushTimelineSampleIfDue(now);
        return { action: 'step_up', bitrateKbps: currentBitrateKbps, rttMs: rtt, baselineRttMs };
      }
    } else {
      healthyRttStreak = 0;
    }
    evaluateAdaptiveScaleTier(now, rtt);
    flushTimelineSampleIfDue(now);
    return null;
  }

  function stop() {
    active = false;
    needIdrAfterDrain = false;
    pendingPliAfterDrain = false;
    pendingPliReason = '';
    pendingPliSinceAt = 0;
    clearPendingPliTimer();
    lastBpSafeCapKbps = null;
  }

  function handlePli(reason = 'pli') {
    if (!active) return false;
    const now = nowFn();
    tlPliRxCount += 1;
    lastPliReason = String(reason || 'pli');
    const dc = getDataChannel();
    const buffered = Number(dc && dc.bufferedAmount) || 0;
    const thresholds = computeBackpressureThresholds(now);
    if (needIdrAfterDrain || buffered > thresholds.effStepDown) {
      pendingPliAfterDrain = true;
      pendingPliReason = String(reason || 'pli');
      if (pendingPliSinceAt === 0) pendingPliSinceAt = now;
      if (!pendingPliTimer) {
        // B1-9: Ensure pendingPliAfterDrain fires within 600ms even on completely static screens.
        pendingPliTimer = setTimeout(() => {
          pendingPliTimer = null;
          if (!active || !pendingPliAfterDrain) return;
          const r = pendingPliReason || 'pli_timer_flush';
          pendingPliAfterDrain = false;
          pendingPliReason = '';
          pendingPliSinceAt = 0;
          emitIdrNow(r, nowFn());
        }, PENDING_PLI_MAX_WAIT_MS);
        if (pendingPliTimer && typeof pendingPliTimer.unref === 'function') pendingPliTimer.unref();
      }
      return false;
    }
    if (emitIdrNow(reason, now)) {
      clearPendingPliTimer();
      pendingPliAfterDrain = false;
      pendingPliReason = '';
      pendingPliSinceAt = 0;
      return true;
    }
    return false;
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

    const now = nowFn();
    const thresholds = computeBackpressureThresholds(now);
    const { inKeyframeGrace, effStepDown, effDeltaDrop, effIdrDrop, effDrainResume } = thresholds;

    const buffered = Number(dc.bufferedAmount) || 0;
    if (buffered > tlSctpBufMax) tlSctpBufMax = buffered;
    flushPendingPliIfReady(now, buffered, thresholds);
    if (
      !inKeyframeGrace &&
      buffered > effStepDown &&
      currentBitrateKbps > minBitrateKbps &&
      (!isWanPath || now - lastRttAdjustAt >= 2500)
    ) {
      lastRttAdjustAt = now;
      currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * (isWanPath ? 0.85 : 0.8)));
      if (isWanPath) {
        const bpCeiling = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 1.05));
        congestionCeilingKbps =
          congestionCeilingKbps !== null ? Math.min(congestionCeilingKbps, bpCeiling) : bpCeiling;
        congestionCeilingUntilAt = now + 15000;
        cleanSinceAt = now;
        cleanDropsBase = droppedDeltaFrames + droppedIdrFrames;
        const safeCap = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 1.15));
        lastBpSafeCapKbps = lastBpSafeCapKbps !== null ? Math.min(lastBpSafeCapKbps, safeCap) : safeCap;
      }
      lastAbrEvent = 'bp_cut';
      onReconfigureBitrate(currentBitrateKbps);
    }

    if (!meta.keyframe && buffered > effDeltaDrop) {
      droppedDeltaFrames += 1;
      tlDropDelta += 1;
      needIdrAfterDrain = true;
      flushTimelineSampleIfDue(now, buffered);
      return { sent: false, reason: 'backpressure_drop_delta' };
    }
    if (meta.keyframe && buffered > effIdrDrop) {
      droppedIdrFrames += 1;
      tlDropIdr += 1;
      needIdrAfterDrain = true;
      flushTimelineSampleIfDue(now, buffered);
      return { sent: false, reason: 'backpressure_drop_idr' };
    }

    if (needIdrAfterDrain) {
      const drainPliCooldown = isWanPath ? 1500 : pliThrottleMs;
      if (buffered < effDrainResume && now - lastBackpressurePliAt >= drainPliCooldown) {
        if (emitIdrNow('backpressure_drain', now)) {
          lastBackpressurePliAt = now;
          tlPliRxCount += 1;
          lastPliReason = 'backpressure_drain';
          pendingPliAfterDrain = false;
          pendingPliReason = '';
          pendingPliSinceAt = 0;
        }
      }
      if (!meta.keyframe) {
        droppedDeltaFrames += 1;
        tlDropDelta += 1;
        flushTimelineSampleIfDue(now, buffered);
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
        pendingPliAfterDrain = false;
        pendingPliReason = '';
        pendingPliSinceAt = 0;
        lastKeyframeSentAt = now;
        txWindowHadKeyframe = true;
        tlIdrSent += 1;
        if (payload.byteLength > tlIdrMaxBytes) tlIdrMaxBytes = payload.byteLength;
      } else {
        tlDeltaBytesSum += payload.byteLength;
        tlDeltaCount += 1;
      }
      sentFrames += 1;
      tlFramesSent += 1;
      txWindowBytes += payload.byteLength;
      const winElapsedMs = now - txWindowStartAt;
      // A2: 500ms EWMA sampling window + IDR-clean overshoot guard + shared lastRttAdjustAt cooldown
      if (winElapsedMs >= 500) {
        const sampleKbps = Math.round((txWindowBytes * 8) / winElapsedMs);
        actualTxKbps = hasTxSample ? Math.round(actualTxKbps * 0.4 + sampleKbps * 0.6) : sampleKbps;
        hasTxSample = true;
        const hadKfInWindow = txWindowHadKeyframe;
        txWindowBytes = 0;
        txWindowHadKeyframe = false;
        txWindowStartAt = now;
        if (isWanPath && !hadKfInWindow && !inKeyframeGrace) {
          if (sampleKbps > currentBitrateKbps * 1.3) {
            overshootStreak += 1;
            if (
              overshootStreak >= 2 &&
              currentBitrateKbps > minBitrateKbps &&
              now - lastOvershootAdjustAt >= 2500 &&
              now - lastRttAdjustAt >= 2500
            ) {
              overshootStreak = 0;
              lastOvershootAdjustAt = now;
              lastRttAdjustAt = now;
              currentBitrateKbps = Math.max(minBitrateKbps, Math.round(currentBitrateKbps * 0.9));
              lastAbrEvent = 'overshoot_cut';
              onReconfigureBitrate(currentBitrateKbps);
            }
          } else {
            overshootStreak = 0;
          }
        }
      }
      flushTimelineSampleIfDue(now, buffered);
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
      wanTrigger,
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
      lastAbrEvent,
      lastPliReason,
    };
  }

  function getTimeline(limit = timelineMaxEntries) {
    const n = Math.max(0, Math.min(timeline.length, Math.round(Number(limit) || timeline.length)));
    return n === timeline.length ? timeline.slice() : timeline.slice(timeline.length - n);
  }

  return {
    configure,
    setWanPath,
    setScalePolicy,
    updateBitrateCeiling,
    evaluateAdaptiveScaleTier,
    stop,
    handlePli,
    handleRttFeedback,
    handleSidecarFrame,
    getStats,
    getTimeline,
  };
}

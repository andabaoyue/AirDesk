export function computeAbrFloorKbps(isLanLike) {
  return isLanLike ? 2500 : 1200;
}

export function clampScaleDownBy(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 1) return 1.0;
  return Math.round(Math.min(2.5, Math.max(1.0, n)) * 100) / 100;
}

export function computeScaleLadder(sourceWidth, sourceHeight) {
  const h = Number(sourceHeight);
  if (!Number.isFinite(h) || h <= 768) return [1.0];
  if (h <= 1152) return [1.0, 1.5];
  if (h <= 1800) return [1.0, 1.5, 2.0];
  return [1.0, 1.5, 2.0, 2.5];
}

function getScaleRestoreThresholdKbps(currentScale, sourceHeight) {
  const highRes = Number.isFinite(sourceHeight) && sourceHeight >= 1153;
  if (highRes) {
    if (currentScale >= 2.25) return 1800;
    if (currentScale >= 1.75) return 2200;
    return 4500;
  }
  return 2200;
}

function pickNextScaleDown({
  currentScale,
  ladder,
  sourceHeight,
  targetKbps,
  minFloorKbps,
  limitReason,
  encodeMs,
  clientJbTargetMs,
  clientJbBloated,
}) {
  const nextScale = ladder.find((s) => s > currentScale + 0.001);
  if (!nextScale) return currentScale;

  const highRes = Number.isFinite(sourceHeight) && sourceHeight >= 1153;
  const atFloor = targetKbps <= minFloorKbps;

  if (highRes) {
    if (nextScale <= 1.5) {
      if (
        targetKbps <= 3200 ||
        atFloor ||
        (limitReason === 'cpu' && encodeMs !== null && encodeMs > 18) ||
        (clientJbTargetMs !== null && clientJbTargetMs > 300) ||
        clientJbBloated
      ) {
        return nextScale;
      }
    } else if (nextScale <= 2.0) {
      if (
        clientJbBloated ||
        (clientJbTargetMs !== null && clientJbTargetMs > 350) ||
        (encodeMs !== null && encodeMs > 20) ||
        (limitReason === 'bandwidth' && (targetKbps <= 1400 || atFloor))
      ) {
        return nextScale;
      }
    } else if (
      targetKbps <= 1200 ||
      atFloor ||
      (clientJbTargetMs !== null && clientJbTargetMs > 380) ||
      clientJbBloated
    ) {
      return nextScale;
    }
    return currentScale;
  }

  if (
    targetKbps <= 1500 ||
    atFloor ||
    (clientJbTargetMs !== null && clientJbTargetMs > 350) ||
    clientJbBloated
  ) {
    return nextScale;
  }
  return currentScale;
}

function pickNextScaleUp(currentScale, ladder) {
  let candidate = 1.0;
  for (const s of ladder) {
    if (s < currentScale - 0.001) {
      candidate = s;
    }
  }
  return candidate;
}

export function createAbrController() {
  const state = {
    baseMaxKbps: 15000,
    minFloorKbps: 2500,
    currentTargetKbps: 15000,
    adaptiveFpsCap: null,
    adaptiveScaleDownBy: 1.0,
    scaleHealthyRounds: 0,
    congestedStreak: 0,
    healthyStreak: 0,
    lastAdjustAtMs: 0,
    lastStepDownAtMs: 0,
    wanBackoffActive: false,
    state: 'normal',
  };

  let prevAbrClientDropped = null;
  let prevAbrClientFreezes = null;

  function reset({ baseMaxOverride = null, defaultMaxKbps = 15000, isLanLike = false } = {}) {
    const baseMax = Math.max(500, Number(baseMaxOverride) || Number(defaultMaxKbps) || 15000);
    const floor = Math.min(baseMax, computeAbrFloorKbps(isLanLike));
    state.baseMaxKbps = baseMax;
    state.minFloorKbps = floor;
    state.currentTargetKbps = baseMax;
    state.adaptiveFpsCap = null;
    state.adaptiveScaleDownBy = 1.0;
    state.scaleHealthyRounds = 0;
    state.congestedStreak = 0;
    state.healthyStreak = 0;
    state.lastAdjustAtMs = 0;
    state.lastStepDownAtMs = 0;
    state.wanBackoffActive = false;
    state.state = 'normal';
    prevAbrClientDropped = null;
    prevAbrClientFreezes = null;
  }

  function evaluate({
    hasActivePeer,
    hasPc,
    hasVideoSender,
    isIdleThrottled,
    hostInSecureDesktop,
    isLanLike,
    captureMaxFps,
    sourceWidth = null,
    sourceHeight = null,
    limitReason,
    encodeMs,
    rttMs,
    txFps = null,
    txKbps = null,
    lastClientDiag,
    lastClientDiagAt,
    isStaticBoostActive = false,
    nowMs = Date.now(),
  }) {
    if (!hasActivePeer || !hasPc || !hasVideoSender || isIdleThrottled || hostInSecureDesktop) {
      return null;
    }

    const hasSourceRes = Number.isFinite(sourceHeight) && sourceHeight > 0;
    const scaleLadder = computeScaleLadder(sourceWidth, sourceHeight);

    const freshClient = Boolean(lastClientDiag && nowMs - lastClientDiagAt < 5000);
    const clientJbMs =
      freshClient && typeof lastClientDiag.jbMs === 'number' ? lastClientDiag.jbMs : null;
    const clientJbTargetMs =
      freshClient && typeof lastClientDiag.jbTargetMs === 'number' ? lastClientDiag.jbTargetMs : null;
    const clientJbBloated = Boolean(freshClient && lastClientDiag.jbBloated === true);

    let deltaDropped = 0;
    let deltaFreezes = 0;
    if (freshClient) {
      if (typeof lastClientDiag.dropped === 'number') {
        if (prevAbrClientDropped !== null && lastClientDiag.dropped >= prevAbrClientDropped) {
          deltaDropped = lastClientDiag.dropped - prevAbrClientDropped;
        }
        prevAbrClientDropped = lastClientDiag.dropped;
      }
      if (typeof lastClientDiag.freezes === 'number') {
        if (prevAbrClientFreezes !== null && lastClientDiag.freezes >= prevAbrClientFreezes) {
          deltaFreezes = lastClientDiag.freezes - prevAbrClientFreezes;
        }
        prevAbrClientFreezes = lastClientDiag.freezes;
      }
    }

    // Allow stable 190-240ms relay links (e.g. Tailscale DERP/TURN) to recover clarity
    // instead of permanently deadlocking below rttLimit at 800kbps + 2.0x downscale.
    const rttLimit = isLanLike ? 60 : 280;
    const freezeRttThreshold = isLanLike ? 120 : rttLimit;
    // On static/low-motion desktops, Chromium GCC can remain in ALR (Application-Limited
    // Region) reporting a stale qualityLimitationReason='bandwidth' even on a 4ms LAN at
    // 20-300 kbps. Do not treat stale ALR bandwidth flags as active congestion or block recovery.
    const staleAlrBandwidth =
      limitReason === 'bandwidth' &&
      (isStaticBoostActive ||
        (typeof txKbps === 'number' &&
          txKbps < Math.min(500, Math.round(state.currentTargetKbps * 0.25)))) &&
      rttMs !== null &&
      rttMs <= (isLanLike ? 30 : isStaticBoostActive ? 280 : 80) &&
      (clientJbMs === null || clientJbMs <= 20) &&
      (clientJbTargetMs === null || clientJbTargetMs <= 120) &&
      !clientJbBloated;
    const limitCongested =
      (limitReason === 'bandwidth' && !staleAlrBandwidth) || limitReason === 'cpu';
    // Android hardware decoders (e.g. Qualcomm c2.qti.avc.decoder) can report 1-7 framesDropped
    // per 2s interval from SurfaceView VSync presentation drops even with 0ms jitter buffer and
    // 4ms LAN RTT. Ignore benign trickling receiver drops when network metrics are completely clean.
    const benignReceiverDrops =
      !limitCongested &&
      !clientJbBloated &&
      deltaDropped < 8 &&
      rttMs !== null &&
      rttMs <= (isLanLike ? 30 : 80) &&
      clientJbMs !== null &&
      clientJbMs <= 15 &&
      (clientJbTargetMs === null || clientJbTargetMs <= 120);
    const effectiveDropped = benignReceiverDrops ? 0 : deltaDropped;
    // On desktop/emulator/game capture, static frames or host GPU contention can create
    // inter-frame gaps > 150-200ms that increment WebRTC inbound freezeCount even with zero
    // packet loss. Only treat freezes as real network congestion when accompanied by a real
    // congestion signal (dropped frames, jitter buffer > 60ms, jbTargetMs > 250ms,
    // jbBloated, RTT > freezeRttThreshold, or encoder/network limit).
    const isStaticIdleStream =
      (isStaticBoostActive || (typeof txFps === 'number' && txFps < 6)) &&
      effectiveDropped === 0 &&
      !limitCongested &&
      !clientJbBloated;
    const staticZeroBacklog =
      isStaticIdleStream && clientJbTargetMs !== null && clientJbTargetMs <= 60;
    const rttCongested =
      !isStaticIdleStream &&
      rttMs !== null &&
      rttMs > rttLimit &&
      ((encodeMs !== null && encodeMs > 18) ||
        (clientJbMs !== null && clientJbMs > 85) ||
        (clientJbTargetMs !== null && clientJbTargetMs > 220));
    const hasRealFreezeSignal =
      effectiveDropped > 0 ||
      (!staticZeroBacklog && clientJbMs !== null && clientJbMs > 60) ||
      (clientJbTargetMs !== null && clientJbTargetMs > 250) ||
      clientJbBloated ||
      (rttMs !== null && rttMs > freezeRttThreshold) ||
      limitCongested;
    const effectiveFreezes = !isStaticIdleStream && hasRealFreezeSignal ? deltaFreezes : 0;
    const zeroPlayoutCleanLink =
      clientJbMs !== null &&
      clientJbMs <= 30 &&
      effectiveDropped < 3 &&
      effectiveFreezes === 0 &&
      !clientJbBloated &&
      !limitCongested &&
      (rttMs === null || rttMs <= rttLimit);
    const clientCongested =
      freshClient &&
      (effectiveDropped >= 3 ||
        effectiveFreezes > 0 ||
        (!staticZeroBacklog && clientJbMs !== null && clientJbMs > 75) ||
        (!zeroPlayoutCleanLink && clientJbTargetMs !== null && clientJbTargetMs > 250) ||
        clientJbBloated);
    // On LAN keep immediate single-tick freeze response; on WAN require either severe freeze
    // (>=2 freezes, >=3 drops, jbMs > 75, or explicit jbBloated) or 2 consecutive congested ticks
    // to prevent single-spike false throttling.
    const freezeDetected =
      freshClient &&
      (clientJbBloated ||
        (isLanLike
          ? effectiveFreezes > 0
          : effectiveFreezes >= 2 ||
            (effectiveFreezes > 0 &&
              (effectiveDropped >= 3 ||
                (clientJbMs !== null && clientJbMs > 75) ||
                (clientJbTargetMs !== null && clientJbTargetMs > 250)))));
    const isCongested = limitCongested || rttCongested || clientCongested;

    function buildResult(action, prevScale) {
      const res = {
        action,
        targetKbps: state.currentTargetKbps,
        fps: state.adaptiveFpsCap || captureMaxFps,
      };
      if (hasSourceRes || state.adaptiveScaleDownBy !== 1.0 || prevScale !== 1.0) {
        res.scaleDownBy = state.adaptiveScaleDownBy;
      }
      return res;
    }

    if (isCongested) {
      state.healthyStreak = 0;
      state.scaleHealthyRounds = 0;
      state.congestedStreak++;
      if (
        (state.congestedStreak >= 2 || freezeDetected) &&
        nowMs - state.lastAdjustAtMs >= 4000
      ) {
        const prevKbps = state.currentTargetKbps;
        const prevFpsCap = state.adaptiveFpsCap;
        const prevScale = state.adaptiveScaleDownBy;
        state.currentTargetKbps = Math.max(
          state.minFloorKbps,
          Math.round(state.currentTargetKbps * 0.75)
        );
        if (
          captureMaxFps >= 60 &&
          ((limitReason === 'cpu' && encodeMs !== null && encodeMs > 20) ||
            (limitReason === 'bandwidth' && state.currentTargetKbps < 3500))
        ) {
          state.adaptiveFpsCap = 30;
        }
        if (hasSourceRes) {
          state.adaptiveScaleDownBy = pickNextScaleDown({
            currentScale: state.adaptiveScaleDownBy,
            ladder: scaleLadder,
            sourceHeight,
            targetKbps: state.currentTargetKbps,
            minFloorKbps: state.minFloorKbps,
            limitReason,
            encodeMs,
            clientJbTargetMs,
            clientJbBloated,
          });
        }
        state.state =
          state.currentTargetKbps < state.baseMaxKbps ||
          state.adaptiveFpsCap !== null ||
          state.adaptiveScaleDownBy > 1.0
            ? 'throttled'
            : 'normal';
        state.wanBackoffActive =
          !isLanLike && state.lastStepDownAtMs > 0 && nowMs - state.lastStepDownAtMs <= 60000;
        state.lastStepDownAtMs = nowMs;
        state.lastAdjustAtMs = nowMs;
        state.congestedStreak = 0;
        if (
          state.currentTargetKbps !== prevKbps ||
          state.adaptiveFpsCap !== prevFpsCap ||
          state.adaptiveScaleDownBy !== prevScale
        ) {
          return buildResult('step_down', prevScale);
        }
      }
      return null;
    }

    const isHealthy =
      (limitReason === 'none' || staleAlrBandwidth) &&
      (rttMs === null || rttMs <= rttLimit) &&
      (clientJbMs === null || clientJbMs <= 55 || staticZeroBacklog) &&
      (clientJbTargetMs === null || clientJbTargetMs <= 140 || zeroPlayoutCleanLink) &&
      !clientJbBloated;
    if (!isHealthy) {
      state.congestedStreak = 0;
      state.healthyStreak = 0;
      return null;
    }

    state.congestedStreak = 0;
    state.healthyStreak++;

    const requiredHealthyTicks = 4;
    const rampCooldownMs = isLanLike ? 6000 : state.wanBackoffActive ? 16000 : 8000;

    if (
      (state.currentTargetKbps < state.baseMaxKbps ||
        state.adaptiveFpsCap !== null ||
        state.adaptiveScaleDownBy > 1.0) &&
      state.healthyStreak >= requiredHealthyTicks &&
      nowMs - state.lastAdjustAtMs >= rampCooldownMs
    ) {
      const prevKbps = state.currentTargetKbps;
      const prevFpsCap = state.adaptiveFpsCap;
      const prevScale = state.adaptiveScaleDownBy;

      const step = isLanLike
        ? Math.max(1200, Math.round(state.currentTargetKbps * 0.15))
        : Math.max(600, Math.min(1600, Math.round(state.baseMaxKbps * 0.15)));

      if (state.adaptiveScaleDownBy > 1.0) {
        const rawRestoreKbps = getScaleRestoreThresholdKbps(state.adaptiveScaleDownBy, sourceHeight);
        const effectiveRestoreKbps = Math.min(rawRestoreKbps, state.baseMaxKbps);
        if (state.currentTargetKbps < effectiveRestoreKbps) {
          // Ramp bitrate first so stepping resolution back up does not re-bloat keyframes
          state.currentTargetKbps = Math.min(state.baseMaxKbps, state.currentTargetKbps + step);
        } else if (state.baseMaxKbps < rawRestoreKbps && state.scaleHealthyRounds < 1) {
          // On low-bitrate presets (e.g. wan_eco), require one extra healthy round at ceiling
          state.scaleHealthyRounds += 1;
          state.lastAdjustAtMs = nowMs;
          state.healthyStreak = 0;
          return null;
        } else {
          state.adaptiveScaleDownBy = pickNextScaleUp(state.adaptiveScaleDownBy, scaleLadder);
          state.scaleHealthyRounds = 0;
        }
      } else if (state.adaptiveFpsCap !== null) {
        state.adaptiveFpsCap = null;
      } else {
        state.currentTargetKbps = Math.min(state.baseMaxKbps, state.currentTargetKbps + step);
      }

      if (
        state.currentTargetKbps >= state.baseMaxKbps &&
        state.adaptiveFpsCap === null &&
        state.adaptiveScaleDownBy <= 1.0
      ) {
        state.state = 'normal';
        state.wanBackoffActive = false;
      }
      state.lastAdjustAtMs = nowMs;
      state.healthyStreak = 0;
      if (
        state.currentTargetKbps !== prevKbps ||
        state.adaptiveFpsCap !== prevFpsCap ||
        state.adaptiveScaleDownBy !== prevScale
      ) {
        return buildResult('ramp_up', prevScale);
      }
    }
    return null;
  }

  return {
    state,
    reset,
    evaluate,
  };
}

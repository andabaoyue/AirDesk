export function computeAbrFloorKbps(isLanLike) {
  return isLanLike ? 2500 : 800;
}

export function createAbrController() {
  const state = {
    baseMaxKbps: 15000,
    minFloorKbps: 2500,
    currentTargetKbps: 15000,
    adaptiveFpsCap: null,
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
    limitReason,
    encodeMs,
    rttMs,
    txFps = null,
    lastClientDiag,
    lastClientDiagAt,
    nowMs = Date.now(),
  }) {
    if (!hasActivePeer || !hasPc || !hasVideoSender || isIdleThrottled || hostInSecureDesktop) {
      return null;
    }

    const freshClient = Boolean(lastClientDiag && nowMs - lastClientDiagAt < 5000);
    const clientJbMs =
      freshClient && typeof lastClientDiag.jbMs === 'number' ? lastClientDiag.jbMs : null;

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

    const rttLimit = isLanLike ? 60 : 180;
    const freezeRttThreshold = isLanLike ? 120 : rttLimit;
    const rttCongested =
      rttMs !== null &&
      rttMs > rttLimit &&
      ((encodeMs !== null && encodeMs > 16) || (clientJbMs !== null && clientJbMs > 25));
    const limitCongested = limitReason === 'bandwidth' || limitReason === 'cpu';
    // On desktop/emulator capture, static or animated inter-frame gaps > 150-200ms
    // increment WebRTC inbound freezeCount even with zero packet loss. Only treat
    // freezes as real congestion when accompanied by a real congestion signal
    // (dropped frames, elevated jitter buffer, high RTT, or encoder/network limit).
    const isStaticIdleStream =
      typeof txFps === 'number' && txFps < 6 && deltaDropped === 0 && !limitCongested;
    // Host-side capture starvation (e.g., 3D game GPU contention dropping txFps) must NOT
    // trigger bitrate slashing when network & encoder signals are all healthy (0 drops,
    // no BW/CPU limit, low encode time, normal RTT, and normal jitter buffer <= 60ms).
    const isCaptureStarved =
      typeof txFps === 'number' &&
      captureMaxFps > 0 &&
      txFps < captureMaxFps * 0.75 &&
      deltaDropped === 0 &&
      !limitCongested &&
      (encodeMs === null || encodeMs < 10) &&
      (rttMs === null || rttMs <= freezeRttThreshold) &&
      (clientJbMs === null || clientJbMs <= 60);
    const hasRealFreezeSignal =
      deltaDropped > 0 ||
      (clientJbMs !== null && clientJbMs > 60) ||
      (rttMs !== null && rttMs > freezeRttThreshold) ||
      limitCongested;
    const effectiveFreezes =
      !isStaticIdleStream && !isCaptureStarved && hasRealFreezeSignal ? deltaFreezes : 0;
    const clientCongested =
      freshClient &&
      (deltaDropped >= 3 || effectiveFreezes > 0 || (clientJbMs !== null && clientJbMs > 75));
    // On LAN keep immediate single-tick freeze response; on WAN require either severe freeze
    // (>=2 freezes, >=3 drops, or jbMs > 75) or 2 consecutive congested ticks to prevent
    // single-spike false throttling.
    const freezeDetected =
      freshClient &&
      (isLanLike
        ? effectiveFreezes > 0
        : effectiveFreezes >= 2 ||
          (effectiveFreezes > 0 &&
            (deltaDropped >= 3 || (clientJbMs !== null && clientJbMs > 75))));
    const isCongested = limitCongested || rttCongested || clientCongested;

    if (isCongested) {
      state.healthyStreak = 0;
      state.congestedStreak++;
      if (
        (state.congestedStreak >= 2 || freezeDetected) &&
        nowMs - state.lastAdjustAtMs >= 4000
      ) {
        const prevKbps = state.currentTargetKbps;
        const prevFpsCap = state.adaptiveFpsCap;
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
        state.state =
          state.currentTargetKbps < state.baseMaxKbps || state.adaptiveFpsCap !== null
            ? 'throttled'
            : 'normal';
        state.wanBackoffActive =
          !isLanLike && state.lastStepDownAtMs > 0 && nowMs - state.lastStepDownAtMs <= 60000;
        state.lastStepDownAtMs = nowMs;
        state.lastAdjustAtMs = nowMs;
        state.congestedStreak = 0;
        if (state.currentTargetKbps !== prevKbps || state.adaptiveFpsCap !== prevFpsCap) {
          return {
            action: 'step_down',
            targetKbps: state.currentTargetKbps,
            fps: state.adaptiveFpsCap || captureMaxFps,
          };
        }
      }
      return null;
    }

    const isHealthy =
      limitReason === 'none' &&
      (rttMs === null || rttMs <= rttLimit) &&
      (clientJbMs === null || clientJbMs <= 55);
    if (!isHealthy) {
      state.congestedStreak = 0;
      state.healthyStreak = 0;
      return null;
    }

    state.congestedStreak = 0;
    state.healthyStreak++;

    const requiredHealthyTicks = isLanLike ? 4 : 6;
    const rampCooldownMs = isLanLike ? 6000 : state.wanBackoffActive ? 24000 : 12000;

    if (
      (state.currentTargetKbps < state.baseMaxKbps || state.adaptiveFpsCap !== null) &&
      state.healthyStreak >= requiredHealthyTicks &&
      nowMs - state.lastAdjustAtMs >= rampCooldownMs
    ) {
      const prevKbps = state.currentTargetKbps;
      const prevFpsCap = state.adaptiveFpsCap;
      if (state.adaptiveFpsCap !== null) {
        state.adaptiveFpsCap = null;
      } else {
        const step = isLanLike
          ? Math.max(1200, Math.round(state.currentTargetKbps * 0.15))
          : Math.max(300, Math.min(1200, Math.round(state.baseMaxKbps * 0.12)));
        state.currentTargetKbps = Math.min(state.baseMaxKbps, state.currentTargetKbps + step);
      }
      if (state.currentTargetKbps >= state.baseMaxKbps && state.adaptiveFpsCap === null) {
        state.state = 'normal';
        state.wanBackoffActive = false;
      }
      state.lastAdjustAtMs = nowMs;
      state.healthyStreak = 0;
      if (state.currentTargetKbps !== prevKbps || state.adaptiveFpsCap !== prevFpsCap) {
        return {
          action: 'ramp_up',
          targetKbps: state.currentTargetKbps,
          fps: state.adaptiveFpsCap || captureMaxFps,
        };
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

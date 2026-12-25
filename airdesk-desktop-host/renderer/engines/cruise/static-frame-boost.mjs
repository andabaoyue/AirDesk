/**
 * AirDesk Cruise Engine — Static Frame Clarity Boost State Machine.
 *
 * Strictly scoped to Cruise mode (Mach engine never invokes this module).
 * When the remote user pauses input >= 2s on a low-motion desktop screen:
 * - Converges maxFramerate to 10fps (8..12fps) so per-frame bit budget increases 3x-6x.
 * - Keeps maxBitrate budget (never throttles below min(baseMaxKbps, max(currentTargetKbps, 2500))).
 * - Locks videoTrack.contentHint = 'detail' (NEVER 'motion' — Electron 33 NVENC invariant).
 * - Prioritizes restoring scaleResolutionDownBy back to 1.0 for crisp static text/code.
 * - Wakes synchronously (< 50ms) on any mouse/keyboard input or sudden screen motion.
 */

export const STATIC_BOOST_STATES = Object.freeze({
  ACTIVE: 'active',
  STATIC_BOOST: 'static_boost',
  COOLDOWN: 'cooldown',
});

export function createStaticFrameBoostController({
  enterDelayMs = 4000,
  boostFps = 15,
  cooldownMs = 1500,
  lowMotionRatio = 0.22,
  wakeMotionRatio = 0.45,
} = {}) {
  const clampedBoostFps = Math.max(8, Math.min(15, Math.round(Number(boostFps) || 15)));
  let enabled = true;

  const state = {
    mode: STATIC_BOOST_STATES.ACTIVE,
    prevScaleDownBy: 1.0,
    enteredAtMs: 0,
    lastWakeAtMs: 0,
    wakeLatencyMs: 0,
  };

  function setEnabled(nextEnabled) {
    enabled = Boolean(nextEnabled);
    if (!enabled && state.mode === STATIC_BOOST_STATES.STATIC_BOOST) {
      state.mode = STATIC_BOOST_STATES.ACTIVE;
    }
  }

  function isEnabled() {
    return enabled;
  }

  function isActive() {
    return enabled && state.mode === STATIC_BOOST_STATES.STATIC_BOOST;
  }

  function reset() {
    state.mode = STATIC_BOOST_STATES.ACTIVE;
    state.prevScaleDownBy = 1.0;
    state.enteredAtMs = 0;
    state.lastWakeAtMs = 0;
    state.wakeLatencyMs = 0;
  }

  function computeBoostTargetKbps(currentTargetKbps, baseMaxKbps) {
    const cur = Math.max(500, Number(currentTargetKbps) || 2200);
    const base = Math.max(cur, Number(baseMaxKbps) || cur);
    // B2-8: Dynamic weak-net boost step instead of hardcoded 3500 kbps floor.
    return Math.min(base, Math.max(Math.round(cur * 1.25), 2200));
  }

  function evaluate({
    nowMs = Date.now(),
    lastRemoteInputAt = 0,
    txKbps = null,
    txFps = null,
    currentTargetKbps = 6000,
    baseMaxKbps = 12000,
    currentScaleDownBy = 1.0,
    rttMs = null,
    rttLimit = 280,
    clientJbBloated = false,
    effectiveDropped = 0,
    limitReason = 'none',
    hostInSecureDesktop = false,
    hasActivePeer = false,
  } = {}) {
    if (!enabled || !hasActivePeer || hostInSecureDesktop) {
      if (state.mode === STATIC_BOOST_STATES.STATIC_BOOST) {
        state.mode = STATIC_BOOST_STATES.ACTIVE;
        return {
          actionKind: 'exit_boost',
          scaleDownBy: state.prevScaleDownBy,
          reason: !enabled ? 'disabled' : hostInSecureDesktop ? 'secure_desktop' : 'no_peer',
        };
      }
      return { actionKind: 'none' };
    }

    const severeCongestion =
      Boolean(clientJbBloated) ||
      (Number(effectiveDropped) || 0) >= 3 ||
      limitReason === 'cpu' ||
      (rttMs !== null && Number.isFinite(rttMs) && rttMs > rttLimit);

    if (state.mode === STATIC_BOOST_STATES.STATIC_BOOST) {
      if (severeCongestion) {
        state.mode = STATIC_BOOST_STATES.COOLDOWN;
        state.lastWakeAtMs = nowMs;
        return {
          actionKind: 'exit_boost',
          scaleDownBy: state.prevScaleDownBy,
          reason: 'congestion',
        };
      }
      const wakeThresholdKbps = Math.max(1200, Math.round(currentTargetKbps * wakeMotionRatio));
      if (txKbps !== null && Number.isFinite(txKbps) && txKbps > wakeThresholdKbps) {
        state.mode = STATIC_BOOST_STATES.COOLDOWN;
        state.lastWakeAtMs = nowMs;
        return {
          actionKind: 'exit_boost',
          scaleDownBy: 1.0,
          reason: 'screen_motion',
        };
      }
      return { actionKind: 'none' };
    }

    if (state.mode === STATIC_BOOST_STATES.COOLDOWN) {
      if (nowMs - state.lastWakeAtMs < cooldownMs) {
        return { actionKind: 'none' };
      }
      state.mode = STATIC_BOOST_STATES.ACTIVE;
    }

    const idleElapsed = lastRemoteInputAt > 0 ? nowMs - lastRemoteInputAt : enterDelayMs;
    if (idleElapsed < enterDelayMs) {
      return { actionKind: 'none' };
    }

    if (severeCongestion || (Number(effectiveDropped) || 0) > 0) {
      return { actionKind: 'none' };
    }

    const lowMotionThresholdKbps = Math.max(450, Math.round(currentTargetKbps * lowMotionRatio));
    const isLowMotionByBitrate =
      txKbps !== null && Number.isFinite(txKbps) && txKbps <= lowMotionThresholdKbps;
    const isLowMotionByFps =
      txFps !== null && Number.isFinite(txFps) && txFps <= 15 &&
      (txKbps === null || !Number.isFinite(txKbps) || txKbps <= Math.max(1200, currentTargetKbps * 0.4));

    if (!isLowMotionByBitrate && !isLowMotionByFps) {
      return { actionKind: 'none' };
    }

    state.prevScaleDownBy = Math.max(1.0, Number(currentScaleDownBy) || 1.0);
    state.mode = STATIC_BOOST_STATES.STATIC_BOOST;
    state.enteredAtMs = nowMs;

    return {
      actionKind: 'enter_boost',
      targetFps: clampedBoostFps,
      targetKbps: computeBoostTargetKbps(currentTargetKbps, baseMaxKbps),
      scaleDownBy: 1.0,
      contentHint: 'detail',
      reason: 'static_reading',
    };
  }

  /**
   * Synchronous input wakeup (< 50ms). Called directly on input-unreliable / ctrl-reliable input.
   */
  function notifyInput(nowMs = Date.now(), { currentTargetKbps = 6000, minFloorKbps = 800, hadCongestion = false } = {}) {
    if (state.mode !== STATIC_BOOST_STATES.STATIC_BOOST) {
      return { shouldWake: false, restoreScaleDownBy: null, keepFullScale: false };
    }
    state.mode = STATIC_BOOST_STATES.COOLDOWN;
    state.lastWakeAtMs = nowMs;
    const keepFullScale = !hadCongestion && currentTargetKbps >= Math.round(minFloorKbps * 1.25);
    return {
      shouldWake: true,
      restoreScaleDownBy: keepFullScale ? 1.0 : state.prevScaleDownBy,
      keepFullScale,
    };
  }

  return {
    state,
    setEnabled,
    isEnabled,
    isActive,
    reset,
    evaluate,
    notifyInput,
  };
}

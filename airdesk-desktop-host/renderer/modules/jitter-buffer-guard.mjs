export const JITTER_BUFFER_PROFILES = Object.freeze({
  mach: Object.freeze({
    baseTargetMs: 0,
    softMs: 90,
    hardMs: 190,
    healthyMs: 50,
    softCooldownMs: 4000,
    hardCooldownMs: 10000,
  }),
  ultra_low: Object.freeze({
    baseTargetMs: 0,
    softMs: 85,
    hardMs: 160,
    healthyMs: 45,
    softCooldownMs: 3000,
    hardCooldownMs: 8000,
  }),
  wan_low: Object.freeze({
    baseTargetMs: 10,
    softMs: 105,
    hardMs: 195,
    healthyMs: 55,
    softCooldownMs: 3500,
    hardCooldownMs: 10000,
  }),
  balanced: Object.freeze({
    baseTargetMs: 15,
    softMs: 130,
    hardMs: 240,
    healthyMs: 70,
    softCooldownMs: 4000,
    hardCooldownMs: 12000,
  }),
  sharp_text: Object.freeze({
    baseTargetMs: 35,
    softMs: 260,
    hardMs: 440,
    healthyMs: 160,
  }),
});

export function getJitterBufferProfile(latencyMode) {
  return JITTER_BUFFER_PROFILES[latencyMode] || JITTER_BUFFER_PROFILES.balanced;
}

const SOFT_STREAK_REQUIRED = 2;
const HARD_STREAK_REQUIRED = 3;
const HEALTHY_STREAK_REQUIRED = 3;
const SOFT_COOLDOWN_MS = 6000;
const HARD_COOLDOWN_MS = 20000;
const REBIND_COOLDOWN_MS = 30000;
const REBIND_THRESHOLD_MS = 600;

export function createJitterBufferGuard() {
  const state = {
    softStreak: 0,
    hardStreak: 0,
    healthyStreak: 0,
    lastSoftHealAtMs: 0,
    lastHardHealAtMs: 0,
    lastRebindAtMs: 0,
    clampedToZero: false,
    jbBloated: false,
    healCount: 0,
  };

  function reset() {
    state.softStreak = 0;
    state.hardStreak = 0;
    state.healthyStreak = 0;
    state.lastSoftHealAtMs = 0;
    state.lastHardHealAtMs = 0;
    state.lastRebindAtMs = 0;
    state.clampedToZero = false;
    state.jbBloated = false;
    state.healCount = 0;
  }

  function evaluate({
    latencyMode = 'ultra_low',
    jbMs = null,
    jbTargetMs = null,
    jbMinMs = null,
    rxFps = 0,
    nowMs = Date.now(),
  } = {}) {
    if (!(typeof rxFps === 'number' && rxFps > 0)) {
      return null;
    }
    const candidates = [jbMs, jbTargetMs, jbMinMs].filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
    if (candidates.length === 0) {
      return null;
    }

    const profile = getJitterBufferProfile(latencyMode);
    const softCooldownMs =
      typeof profile.softCooldownMs === 'number' ? profile.softCooldownMs : SOFT_COOLDOWN_MS;
    const hardCooldownMs =
      typeof profile.hardCooldownMs === 'number' ? profile.hardCooldownMs : HARD_COOLDOWN_MS;
    const observedMs = Math.max(
      typeof jbMs === 'number' && Number.isFinite(jbMs) ? jbMs : 0,
      typeof jbTargetMs === 'number' && Number.isFinite(jbTargetMs) ? jbTargetMs : 0
    );

    if (observedMs > profile.hardMs) {
      state.healthyStreak = 0;
      state.softStreak += 1;
      state.hardStreak += 1;

      if (
        state.hardStreak >= HARD_STREAK_REQUIRED &&
        (state.lastHardHealAtMs === 0 || nowMs - state.lastHardHealAtMs >= hardCooldownMs)
      ) {
        state.lastHardHealAtMs = nowMs;
        state.lastSoftHealAtMs = nowMs;
        state.hardStreak = 0;
        state.softStreak = 0;
        state.clampedToZero = true;
        state.jbBloated = true;
        state.healCount += 1;
        const canRebind =
          observedMs > REBIND_THRESHOLD_MS &&
          (state.lastRebindAtMs === 0 || nowMs - state.lastRebindAtMs >= REBIND_COOLDOWN_MS);
        if (canRebind) {
          state.lastRebindAtMs = nowMs;
        }
        return {
          action: 'hard_escalate',
          applyTargetMs: 0,
          resetNullFirst: true,
          jbBloated: true,
          requestTrackRebind: canRebind,
        };
      }
    } else if (observedMs > profile.softMs) {
      state.healthyStreak = 0;
      state.hardStreak = 0;
      state.softStreak += 1;
    } else if (observedMs <= profile.healthyMs) {
      state.softStreak = 0;
      state.hardStreak = 0;
      state.healthyStreak += 1;
      if (state.healthyStreak >= HEALTHY_STREAK_REQUIRED && (state.jbBloated || state.clampedToZero)) {
        const shouldRestoreBase = state.clampedToZero && profile.baseTargetMs > 0;
        state.jbBloated = false;
        state.clampedToZero = false;
        state.healthyStreak = 0;
        if (shouldRestoreBase) {
          return {
            action: 'restore_base',
            applyTargetMs: profile.baseTargetMs,
            resetNullFirst: false,
            jbBloated: false,
            requestTrackRebind: false,
          };
        }
      }
      return null;
    } else {
      // Between healthyMs and softMs: decay bloat streaks without resetting active state prematurely
      state.softStreak = 0;
      state.hardStreak = 0;
      state.healthyStreak = 0;
      return null;
    }

    if (
      state.softStreak >= SOFT_STREAK_REQUIRED &&
      (state.lastSoftHealAtMs === 0 || nowMs - state.lastSoftHealAtMs >= softCooldownMs)
    ) {
      state.lastSoftHealAtMs = nowMs;
      state.softStreak = 0;
      const targetMs = 0;
      state.clampedToZero = true;
      state.healCount += 1;
      return {
        action: 'soft_reclamp',
        applyTargetMs: targetMs,
        resetNullFirst: true,
        jbBloated: state.jbBloated,
        requestTrackRebind: false,
      };
    }

    return null;
  }

  return {
    state,
    reset,
    evaluate,
  };
}

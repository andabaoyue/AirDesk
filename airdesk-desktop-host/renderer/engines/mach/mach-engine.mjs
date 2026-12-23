import { injectVideoBitrateFmtp } from '../../modules/sdp-codec.mjs';

export const MACH_PRESETS = Object.freeze({
  mach_native_60: Object.freeze({
    id: 'mach_native_60',
    label: '音爆标准 (原生 60fps · 60M)',
    resolution: 'native',
    fps: 60,
    maxBitrateKbps: 60000,
    startBitrateKbps: 20000,
    minBitrateKbps: 8000,
    codecPreference: 'auto',
  }),
  mach_high_hz: Object.freeze({
    id: 'mach_high_hz',
    label: '音爆高刷 (原生 120fps · 80M)',
    resolution: 'native',
    fps: 120,
    maxBitrateKbps: 80000,
    startBitrateKbps: 25000,
    minBitrateKbps: 10000,
    codecPreference: 'auto',
  }),
  mach_max_100: Object.freeze({
    id: 'mach_max_100',
    label: '音爆满血 (原生 120fps · 100M)',
    resolution: 'native',
    fps: 120,
    maxBitrateKbps: 100000,
    startBitrateKbps: 30000,
    minBitrateKbps: 10000,
    codecPreference: 'auto',
  }),
  mach_relay_capped: Object.freeze({
    id: 'mach_relay_capped',
    label: '音爆限流档 (原生 60fps · 20M)',
    resolution: 'native',
    fps: 60,
    maxBitrateKbps: 20000,
    startBitrateKbps: 10000,
    minBitrateKbps: 6000,
    codecPreference: 'auto',
  }),
});

export function createMachEngine() {
  const state = {
    baseMaxKbps: 60000,
    minFloorKbps: 8000,
    currentTargetKbps: 60000,
    adaptiveFpsCap: null,
    adaptiveScaleDownBy: 1.0,
    state: 'normal',
    lastCapReason: null,
  };

  return {
    mode: 'mach',
    abr: {
      state,
      reset({ baseMaxOverride = null, defaultMaxKbps = 60000 } = {}) {
        const baseMax = Math.max(
          4000,
          Math.min(120000, Math.round(Number(baseMaxOverride) || Number(defaultMaxKbps) || 60000))
        );
        state.baseMaxKbps = baseMax;
        state.minFloorKbps = Math.min(Math.round(baseMax * 0.6), Math.max(6000, Math.min(10000, baseMax)));
        state.currentTargetKbps = baseMax;
        state.adaptiveFpsCap = null;
        state.adaptiveScaleDownBy = 1.0;
        state.state = 'normal';
        state.lastCapReason = null;
      },
      evaluate() {
        return null;
      },
    },
    hooks: {
      renderPipeline: null,
      staticFrameBoost: null,
    },

    reset({ baseMaxOverride = null, defaultMaxKbps = 60000 } = {}) {
      this.abr.reset({ baseMaxOverride, defaultMaxKbps });
    },

    resolveBitrateEnvelope({
      requestedMaxKbps = 60000,
      requestedStartKbps = 0,
      requestedMinKbps = 0,
      relayMaxBitrateKbps = null,
      isOverlay = false,
      isWanPath = false,
    } = {}) {
      const wanScoped = Boolean(isOverlay || isWanPath);
      let maxKbps = Math.max(
        wanScoped ? 2000 : 4000,
        Math.min(120000, Math.round(Number(requestedMaxKbps) || 60000))
      );
      let capReason = null;
      if (wanScoped && maxKbps > 12000) {
        maxKbps = 12000;
        capReason = 'wan_overlay_cap';
      }
      const relayCap = Number(relayMaxBitrateKbps);
      if (Number.isFinite(relayCap) && relayCap >= 1000 && maxKbps > relayCap) {
        maxKbps = Math.round(relayCap);
        capReason = 'relay_cap';
      }
      const defaultStart = wanScoped
        ? Math.min(maxKbps, 2500)
        : maxKbps >= 90000
          ? 30000
          : maxKbps >= 75000
            ? 25000
            : maxKbps >= 40000
              ? 20000
              : 10000;
      const startRaw = Number(requestedStartKbps) > 0 ? Math.round(Number(requestedStartKbps)) : defaultStart;
      const startKbps = Math.max(wanScoped ? 500 : 2000, Math.min(maxKbps, startRaw));

      // Keep a flexible GCC pressure-relief floor (<= 60% of maxKbps) so transient Wi-Fi jitter
      // never triggers NACK storms or 400ms+ JitterBuffer bloat.
      const defaultMin = wanScoped
        ? 800
        : maxKbps >= 75000
          ? 10000
          : maxKbps >= 30000
            ? 8000
            : 6000;
      const minRaw = Number(requestedMinKbps) > 0 ? Math.round(Number(requestedMinKbps)) : defaultMin;
      const maxAllowedMin = Math.max(wanScoped ? 500 : 1000, Math.floor(maxKbps * 0.6));
      const minKbps = Math.max(wanScoped ? 500 : 1000, Math.min(startKbps, Math.min(maxAllowedMin, minRaw)));

      state.baseMaxKbps = maxKbps;
      state.minFloorKbps = minKbps;
      state.currentTargetKbps = maxKbps;
      state.lastCapReason = capReason;
      return { minKbps, startKbps, maxKbps, capReason };
    },

    resolveSenderParams({ targetKbps, targetFps } = {}) {
      const effectiveKbps = Math.max(
        1000,
        Math.min(120000, Math.round(Number(targetKbps) || state.currentTargetKbps || 60000))
      );
      const effectiveFps = Math.max(1, Math.min(120, Math.round(Number(targetFps) || 60)));
      // Mach Guard: permanently lock 1:1 native resolution and maintain-resolution,
      // and never apply contentHint='motion' (breaks Electron 33 MF NVENC HW encode).
      return {
        maxBitrate: effectiveKbps * 1000,
        maxFramerate: effectiveFps,
        scaleResolutionDownBy: 1.0,
        degradationPreference: 'maintain-resolution',
      };
    },

    patchSdpForEngine(sdp, { startKbps = 20000, minKbps = 8000, maxKbps = 60000 } = {}) {
      return injectVideoBitrateFmtp(sdp, { startKbps, minKbps, maxKbps });
    },

    evaluateRuntimeGuard() {
      // Mach mode never downscales resolution or throttles fps to 30;
      // GCC handles brief bandwidth spikes down to minKbps while JitterBufferGuard drains delay.
      return null;
    },

    getJitterProfileKind() {
      return 'mach';
    },

    allowIdleThrottle() {
      return false;
    },

    dispose() {
      state.adaptiveScaleDownBy = 1.0;
      state.adaptiveFpsCap = null;
      state.state = 'normal';
      state.lastCapReason = null;
    },
  };
}

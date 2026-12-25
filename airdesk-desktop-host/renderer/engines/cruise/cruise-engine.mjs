import { createAbrController, clampScaleDownBy } from '../../modules/abr-controller.mjs';
import {
  boostVideoSdpBitrate,
  computeTieredVideoBitrates,
  resolvePolicyBitrateCapKbps,
} from '../../modules/sdp-codec.mjs';
import { createStaticFrameBoostController } from './static-frame-boost.mjs';

export function createCruiseEngine({ abr: sharedAbr = null } = {}) {
  const abr = sharedAbr || createAbrController();
  const staticFrameBoost = createStaticFrameBoostController();

  return {
    mode: 'cruise',
    abr,
    hooks: {
      renderPipeline: null,
      staticFrameBoost,
    },

    reset({ baseMaxOverride = null, defaultMaxKbps = 15000, isLanLike = false } = {}) {
      abr.reset({ baseMaxOverride, defaultMaxKbps, isLanLike });
      staticFrameBoost.reset();
    },

    resolveBitrateEnvelope({
      isRelay = false,
      isOverlay = false,
      lanNoStun = true,
      resolution = '1080p',
      fps = 60,
      requestedMaxKbps = 0,
      activeSignalingChannel = '',
      signalingMode = 'local',
      relayMaxBitrateKbps = null,
    } = {}) {
      const tiered = computeTieredVideoBitrates({
        isRelay,
        lanNoStun,
        activePeerIsOverlay: isOverlay,
        fps,
        resolution,
      });
      const policyCap = resolvePolicyBitrateCapKbps({
        activeSignalingChannel,
        signalingMode,
      });
      let maxKbps =
        Number.isFinite(Number(requestedMaxKbps)) && Number(requestedMaxKbps) > 0
          ? Math.min(policyCap, Math.max(1000, Math.round(Number(requestedMaxKbps))))
          : tiered.maxKbps;
      let capReason = null;
      if (
        isRelay &&
        Number.isFinite(Number(relayMaxBitrateKbps)) &&
        Number(relayMaxBitrateKbps) >= 1000 &&
        maxKbps > Number(relayMaxBitrateKbps)
      ) {
        maxKbps = Math.round(Number(relayMaxBitrateKbps));
        capReason = 'relay_cap';
      }
      const startKbps = Math.min(maxKbps, tiered.startKbps);
      const minKbps = Math.min(startKbps, tiered.minKbps);
      return { minKbps, startKbps, maxKbps, capReason };
    },

    resolveSenderParams({ targetKbps, targetFps, scaleDownBy } = {}) {
      const effectiveKbps = Math.max(500, Math.round(Number(targetKbps) || abr.state.currentTargetKbps || 15000));
      const effectiveFps = Math.max(1, Math.min(60, Math.round(Number(targetFps) || 60)));
      const effectiveScale = clampScaleDownBy(
        scaleDownBy !== undefined ? scaleDownBy : abr.state.adaptiveScaleDownBy
      );
      return {
        maxBitrate: effectiveKbps * 1000,
        maxFramerate: effectiveFps,
        scaleResolutionDownBy: effectiveScale,
        degradationPreference: 'maintain-resolution',
      };
    },

    patchSdpForEngine(sdp, { startKbps = 6000, minKbps = 1500, maxKbps = 15000 } = {}) {
      return boostVideoSdpBitrate(sdp, minKbps, startKbps, maxKbps);
    },

    evaluateRuntimeGuard(stats) {
      const res = abr.evaluate(stats);
      if (!res) return null;
      return {
        actionKind: res.action,
        nextTargetKbps: res.targetKbps,
        nextScaleDownBy: res.scaleDownBy !== undefined ? res.scaleDownBy : abr.state.adaptiveScaleDownBy,
        nextFpsCap: res.fps,
        reason: res.action,
      };
    },

    getJitterProfileKind(latencyMode = 'balanced') {
      if (
        latencyMode === 'ultra_low' ||
        latencyMode === 'wan_low' ||
        latencyMode === 'balanced' ||
        latencyMode === 'sharp_text'
      ) {
        return latencyMode;
      }
      return 'balanced';
    },

    allowIdleThrottle() {
      return true;
    },

    dispose() {
      abr.reset({});
      staticFrameBoost.reset();
      if (this.hooks && this.hooks.renderPipeline && typeof this.hooks.renderPipeline.dispose === 'function') {
        try {
          this.hooks.renderPipeline.dispose();
        } catch {}
      }
    },
  };
}

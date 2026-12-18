import '../../models/airdesk_models.dart';
import '../jitter_buffer_guard.dart';
import '../sdp_helper.dart';
import 'stream_engine.dart';

class MachStreamEngine implements AndroidStreamEngine {
  const MachStreamEngine();

  @override
  EngineMode get mode => EngineMode.mach;

  @override
  JitterBufferProfile jitterProfile({required bool isWan}) {
    return JitterBufferProfile.mach;
  }

  @override
  MachEffectiveCaps resolveEffectiveCaps({
    required MachConfig machConfig,
    required VideoDecoderCapabilities decoderCaps,
    required int hostRefreshRateHz,
    int? relayMaxBitrateKbps,
  }) {
    final fpsClamp = clampRefreshFps(machConfig.targetFps, hostRefreshRateHz);
    var effectiveFps = fpsClamp.effectiveFps;
    if (decoderCaps.maxFps > 0 && effectiveFps > decoderCaps.maxFps) {
      effectiveFps = decoderCaps.maxFps;
    }

    var effectiveMaxKbps = machConfig.maxBitrateKbps.clamp(20000, 80000);
    String? capReason;
    if (relayMaxBitrateKbps != null &&
        relayMaxBitrateKbps > 0 &&
        effectiveMaxKbps > relayMaxBitrateKbps) {
      effectiveMaxKbps = relayMaxBitrateKbps;
      capReason = 'relay_cap';
    }
    if (capReason == null && fpsClamp.capped) {
      capReason = 'display_hz_cap';
    }

    final startKbps = machConfig.startBitrateKbps.clamp(6000, effectiveMaxKbps);
    final maxMinAllowed = (effectiveMaxKbps * 0.6).round();
    final minKbps = machConfig.minBitrateKbps.clamp(4000, maxMinAllowed);

    var resolvedCodec = machConfig.codecPreference.trim().toLowerCase();
    String? fallbackReason;
    if (resolvedCodec == 'hevc' && !decoderCaps.hevcHw) {
      resolvedCodec = 'h264';
      fallbackReason = '设备无 HEVC 硬解，已显式回退 H.264';
      capReason ??= 'codec_fallback';
    } else if (resolvedCodec == 'av1' && !decoderCaps.av1Hw) {
      resolvedCodec = 'h264';
      fallbackReason = '设备无 AV1 硬解，已显式回退 H.264';
      capReason ??= 'codec_fallback';
    } else if (resolvedCodec == 'auto' || resolvedCodec.isEmpty) {
      if (decoderCaps.hevcHw) {
        resolvedCodec = 'hevc';
      } else {
        resolvedCodec = 'h264';
      }
    }

    return MachEffectiveCaps(
      effectiveFps: effectiveFps,
      maxBitrateKbps: effectiveMaxKbps,
      startBitrateKbps: startKbps,
      minBitrateKbps: minKbps,
      codecPreference: resolvedCodec,
      capReason: capReason,
      fallbackReason: fallbackReason,
    );
  }

  @override
  Map<String, dynamic> buildPolicyPayload({
    required ScenePreset cruisePreset,
    required MachConfig machConfig,
    required VideoDecoderCapabilities decoderCaps,
    required int hostRefreshRateHz,
    int? relayMaxBitrateKbps,
  }) {
    final caps = resolveEffectiveCaps(
      machConfig: machConfig,
      decoderCaps: decoderCaps,
      hostRefreshRateHz: hostRefreshRateHz,
      relayMaxBitrateKbps: relayMaxBitrateKbps,
    );
    return {
      't': 'policy',
      'engineMode': 'mach',
      'preset': 'lan_ultra',
      'resolution': 'native',
      'fps': caps.effectiveFps,
      'maxBitrateKbps': caps.maxBitrateKbps,
      'startBitrateKbps': caps.startBitrateKbps,
      'minBitrateKbps': caps.minBitrateKbps,
      'lockNativeResolution': true,
      'codecPreference': caps.codecPreference,
    };
  }

  Map<String, dynamic> buildMachHelloPayload({
    required VideoDecoderCapabilities decoderCaps,
    required MachConfig machConfig,
  }) {
    return {
      't': 'mach:hello',
      'clientCaps': decoderCaps.toMachNativeClientCapsMap(),
      'pipelinePref': machConfig.pipelinePreference,
      'chromaPref': machConfig.chromaPreference,
    };
  }

  @override
  String patchOfferSdp(
    String sdp, {
    required bool cruisePreferHevc,
    required MachConfig machConfig,
    required VideoDecoderCapabilities decoderCaps,
    required int hostRefreshRateHz,
    int? relayMaxBitrateKbps,
  }) {
    final caps = resolveEffectiveCaps(
      machConfig: machConfig,
      decoderCaps: decoderCaps,
      hostRefreshRateHz: hostRefreshRateHz,
      relayMaxBitrateKbps: relayMaxBitrateKbps,
    );
    final ordered = SdpHelper.prioritizeVideoCodecs(
      sdp,
      codecPreference: caps.codecPreference,
    );
    return SdpHelper.injectBitrateFmtp(
      ordered,
      startKbps: caps.startBitrateKbps,
      minKbps: caps.minBitrateKbps,
      maxKbps: caps.maxBitrateKbps,
    );
  }
}

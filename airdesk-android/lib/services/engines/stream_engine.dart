import '../../models/airdesk_models.dart';
import '../jitter_buffer_guard.dart';

class RefreshFpsClampResult {
  final int effectiveFps;
  final bool capped;

  const RefreshFpsClampResult({
    required this.effectiveFps,
    required this.capped,
  });
}

RefreshFpsClampResult clampRefreshFps(int requestedFps, int displayRefreshRateHz) {
  final safeHz = displayRefreshRateHz > 0 ? displayRefreshRateHz : 60;
  final safeReq = requestedFps > 0 ? requestedFps : 60;
  if (safeReq > safeHz) {
    return RefreshFpsClampResult(effectiveFps: safeHz, capped: true);
  }
  return RefreshFpsClampResult(effectiveFps: safeReq, capped: false);
}

class MachEffectiveCaps {
  final int effectiveFps;
  final int maxBitrateKbps;
  final int startBitrateKbps;
  final int minBitrateKbps;
  final String codecPreference;
  final String? capReason;
  final String? fallbackReason;

  const MachEffectiveCaps({
    required this.effectiveFps,
    required this.maxBitrateKbps,
    required this.startBitrateKbps,
    required this.minBitrateKbps,
    required this.codecPreference,
    this.capReason,
    this.fallbackReason,
  });
}

abstract class AndroidStreamEngine {
  EngineMode get mode;

  JitterBufferProfile jitterProfile({required bool isWan});

  Map<String, dynamic> buildPolicyPayload({
    required ScenePreset cruisePreset,
    required MachConfig machConfig,
    required VideoDecoderCapabilities decoderCaps,
    required int hostRefreshRateHz,
    int? relayMaxBitrateKbps,
  });

  String patchOfferSdp(
    String sdp, {
    required bool cruisePreferHevc,
    required MachConfig machConfig,
    required VideoDecoderCapabilities decoderCaps,
    required int hostRefreshRateHz,
    int? relayMaxBitrateKbps,
  });

  MachEffectiveCaps? resolveEffectiveCaps({
    required MachConfig machConfig,
    required VideoDecoderCapabilities decoderCaps,
    required int hostRefreshRateHz,
    int? relayMaxBitrateKbps,
  });
}

import '../../models/airdesk_models.dart';
import '../jitter_buffer_guard.dart';
import '../sdp_helper.dart';
import 'stream_engine.dart';

class CruiseStreamEngine implements AndroidStreamEngine {
  const CruiseStreamEngine();

  @override
  EngineMode get mode => EngineMode.cruise;

  @override
  JitterBufferProfile jitterProfile({required bool isWan}) {
    return isWan ? JitterBufferProfile.wan : JitterBufferProfile.lan;
  }

  @override
  Map<String, dynamic> buildPolicyPayload({
    required ScenePreset cruisePreset,
    required MachConfig machConfig,
    required VideoDecoderCapabilities decoderCaps,
    required int hostRefreshRateHz,
    int? relayMaxBitrateKbps,
  }) {
    final payload = <String, dynamic>{
      't': 'policy',
      'preset': cruisePreset.id,
      'resolution': cruisePreset.resolution,
      'fps': cruisePreset.fps,
      'maxBitrateKbps': cruisePreset.bitrateKbps,
    };
    if (cruisePreset.contentHint.isNotEmpty) {
      payload['contentHint'] = cruisePreset.contentHint;
    }
    return payload;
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
    return SdpHelper.prioritizeVideoCodecs(sdp, preferHevc: cruisePreferHevc);
  }

  @override
  MachEffectiveCaps? resolveEffectiveCaps({
    required MachConfig machConfig,
    required VideoDecoderCapabilities decoderCaps,
    required int hostRefreshRateHz,
    int? relayMaxBitrateKbps,
  }) {
    return null;
  }
}

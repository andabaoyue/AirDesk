import '../../models/airdesk_models.dart';
import '../jitter_buffer_guard.dart';
import '../sdp_helper.dart';
import 'stream_engine.dart';

class CruiseCodecDecision {
  final String codec; // 'hevc' | 'h264'
  final String reason;

  const CruiseCodecDecision({
    required this.codec,
    required this.reason,
  });

  bool get preferHevc => codec == 'hevc';
}

class CruiseStreamEngine implements AndroidStreamEngine {
  const CruiseStreamEngine();

  static CruiseCodecDecision resolveSmartCodec({
    required bool smartHevcEnabled,
    required HostVideoEncoders? hostEncoders,
    required VideoDecoderCapabilities clientDecoders,
    bool runtimeHevcBlocked = false,
  }) {
    if (runtimeHevcBlocked) {
      return const CruiseCodecDecision(
        codec: 'h264',
        reason: 'runtime_overload_fallback',
      );
    }
    if (!smartHevcEnabled) {
      return const CruiseCodecDecision(
        codec: 'h264',
        reason: 'user_disabled',
      );
    }
    if (hostEncoders == null || !hostEncoders.hevcHw) {
      return const CruiseCodecDecision(
        codec: 'h264',
        reason: 'host_no_hevc_hw',
      );
    }
    if (!clientDecoders.hevcHw) {
      return const CruiseCodecDecision(
        codec: 'h264',
        reason: 'client_no_hevc_hw',
      );
    }
    return const CruiseCodecDecision(
      codec: 'hevc',
      reason: 'dual_hw_hevc',
    );
  }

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

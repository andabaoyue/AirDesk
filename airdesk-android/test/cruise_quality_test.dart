import 'dart:ui' as ui;
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:airdesk_app/models/airdesk_models.dart';
import 'package:airdesk_app/services/engines/cruise_cas_shader.dart';
import 'package:airdesk_app/services/engines/cruise_engine.dart';
import 'package:airdesk_app/services/storage_service.dart';
import 'package:airdesk_app/widgets/stage/stage_video_layer.dart';

class _FakeVideoRenderer implements RTCVideoRenderer {
  final ValueNotifier<RTCVideoValue> _notifier = ValueNotifier<RTCVideoValue>(
    const RTCVideoValue(width: 1920, height: 1080, renderVideo: true),
  );

  @override
  RTCVideoValue get value => _notifier.value;

  @override
  set value(RTCVideoValue newValue) => _notifier.value = newValue;

  @override
  void addListener(VoidCallback listener) => _notifier.addListener(listener);

  @override
  void removeListener(VoidCallback listener) => _notifier.removeListener(listener);

  @override
  Future<void> dispose() async {
    _notifier.dispose();
  }

  @override
  int? get textureId => 7;

  @override
  bool get renderVideo => _notifier.value.renderVideo;

  @override
  int get videoWidth => _notifier.value.width.toInt();

  @override
  int get videoHeight => _notifier.value.height.toInt();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  group('v0.26.0 CruiseCasLevel & Storage persistence', () {
    test('fromWire parses valid values and defaults invalid/null to off', () {
      expect(CruiseCasLevel.fromWire('off'), CruiseCasLevel.off);
      expect(CruiseCasLevel.fromWire('standard'), CruiseCasLevel.standard);
      expect(CruiseCasLevel.fromWire('TEXT'), CruiseCasLevel.text);
      expect(CruiseCasLevel.fromWire('unknown'), CruiseCasLevel.off);
      expect(CruiseCasLevel.fromWire(null), CruiseCasLevel.off);
      expect(CruiseCasLevel.off.sharpness, 0.0);
      expect(CruiseCasLevel.standard.sharpness, 0.45);
      expect(CruiseCasLevel.text.sharpness, 0.80);
    });

    test('StorageService defaults cruise_cas_level to off and smart_hevc to false (v2)', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();
      expect(await storage.getCruiseCasLevelWire(), 'off');
      expect(await storage.getCruiseSmartHevcEnabled(), false);

      await storage.setCruiseCasLevelWire('text');
      await storage.setCruiseSmartHevcEnabled(true);
      expect(await storage.getCruiseCasLevelWire(), 'text');
      expect(await storage.getCruiseSmartHevcEnabled(), true);

      // Legacy v1 key with true must migrate cleanly to safe default false under v2 key
      SharedPreferences.setMockInitialValues({'airdesk_cruise_smart_hevc_v1': true});
      expect(await storage.getCruiseSmartHevcEnabled(), false);
    });
  });

  group('v0.26.0 HostVideoEncoders & CruiseStreamEngine.resolveSmartCodec', () {
    test('HostVideoEncoders.fromJson tolerates null and missing fields', () {
      final legacy = HostVideoEncoders.fromJson(null);
      expect(legacy.hevcHw, false);
      expect(legacy.av1Hw, false);
      expect(legacy.h264Hw, true);

      final parsed = HostVideoEncoders.fromJson({'hevcHw': true, 'av1Hw': false, 'h264Hw': true});
      expect(parsed.hevcHw, true);
      expect(parsed.av1Hw, false);
      expect(parsed.h264Hw, true);
    });

    test('resolveSmartCodec enforces dual-end hardware AND gate', () {
      const bothHwClient = VideoDecoderCapabilities(hevcHw: true, av1Hw: false, h264Hw: true);
      const noHevcClient = VideoDecoderCapabilities(hevcHw: false, av1Hw: false, h264Hw: true);
      const hevcHost = HostVideoEncoders(hevcHw: true, av1Hw: false, h264Hw: true);
      const noHevcHost = HostVideoEncoders(hevcHw: false, av1Hw: false, h264Hw: true);

      final dual = CruiseStreamEngine.resolveSmartCodec(
        smartHevcEnabled: true,
        hostEncoders: hevcHost,
        clientDecoders: bothHwClient,
      );
      expect(dual.codec, 'hevc');
      expect(dual.reason, 'dual_hw_hevc');

      expect(
        CruiseStreamEngine.resolveSmartCodec(
          smartHevcEnabled: true,
          hostEncoders: null,
          clientDecoders: bothHwClient,
        ).reason,
        'host_no_hevc_hw',
      );
      expect(
        CruiseStreamEngine.resolveSmartCodec(
          smartHevcEnabled: true,
          hostEncoders: noHevcHost,
          clientDecoders: bothHwClient,
        ).reason,
        'host_no_hevc_hw',
      );
      expect(
        CruiseStreamEngine.resolveSmartCodec(
          smartHevcEnabled: true,
          hostEncoders: hevcHost,
          clientDecoders: noHevcClient,
        ).reason,
        'client_no_hevc_hw',
      );
      expect(
        CruiseStreamEngine.resolveSmartCodec(
          smartHevcEnabled: false,
          hostEncoders: hevcHost,
          clientDecoders: bothHwClient,
        ).reason,
        'user_disabled',
      );
      expect(
        CruiseStreamEngine.resolveSmartCodec(
          smartHevcEnabled: true,
          hostEncoders: hevcHost,
          clientDecoders: bothHwClient,
          runtimeHevcBlocked: true,
        ).reason,
        'runtime_overload_fallback',
      );
    });

    test('CruiseStreamEngine.patchOfferSdp prioritizes H265 or H264 and preserves playout-delay', () {
      const sampleSdp =
          'v=0\r\n'
          'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99\r\n'
          'a=extmap:3 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay\r\n'
          'a=rtpmap:96 VP8/90000\r\n'
          'a=rtpmap:97 H264/90000\r\n'
          'a=rtpmap:98 H265/90000\r\n'
          'a=rtpmap:99 rtx/90000\r\n'
          'a=fmtp:99 apt=98\r\n';
      const engine = CruiseStreamEngine();
      final hevcSdp = engine.patchOfferSdp(
        sampleSdp,
        cruisePreferHevc: true,
        machConfig: const MachConfig(),
        decoderCaps: const VideoDecoderCapabilities(hevcHw: true),
        hostRefreshRateHz: 60,
      );
      expect(hevcSdp.contains('m=video 9 UDP/TLS/RTP/SAVPF 98 99'), true);
      expect(hevcSdp.contains('playout-delay'), true);

      final h264Sdp = engine.patchOfferSdp(
        sampleSdp,
        cruisePreferHevc: false,
        machConfig: const MachConfig(),
        decoderCaps: const VideoDecoderCapabilities(hevcHw: false),
        hostRefreshRateHz: 60,
      );
      expect(h264Sdp.contains('m=video 9 UDP/TLS/RTP/SAVPF 97'), true);
      expect(h264Sdp.contains('playout-delay'), true);
    });
  });

  group('v0.26.0 StageVideoLayer CAS isolation & fallback', () {
    testWidgets('Mach mode never mounts ImageFiltered even if casLevel is text', (tester) async {
      final renderer = _FakeVideoRenderer();
      final cursor = ValueNotifier<Offset?>(null);
      await tester.pumpWidget(
        MaterialApp(
          home: StageVideoLayer(
            stageSize: const Size(800, 450),
            renderer: renderer,
            scaleMode: ViewScaleMode.contain,
            fillRatio: 1.0,
            fallbackTxW: 1920,
            fallbackTxH: 1080,
            localCursorNorm: cursor,
            inputMode: InputControlMode.direct,
            engineMode: EngineMode.mach,
            casLevel: CruiseCasLevel.text,
            casImageFilter: ui.ImageFilter.blur(sigmaX: 1, sigmaY: 1),
          ),
        ),
      );
      expect(find.byType(ImageFiltered), findsNothing);
      final tex = tester.widget<Texture>(find.byType(Texture));
      expect(tex.filterQuality, FilterQuality.medium);
    });

    testWidgets('Cruise mode with null casImageFilter (Skia fallback) upgrades Texture to FilterQuality.high without ImageFiltered', (tester) async {
      final renderer = _FakeVideoRenderer();
      final cursor = ValueNotifier<Offset?>(null);
      await tester.pumpWidget(
        MaterialApp(
          home: StageVideoLayer(
            stageSize: const Size(800, 450),
            renderer: renderer,
            scaleMode: ViewScaleMode.contain,
            fillRatio: 1.0,
            fallbackTxW: 1920,
            fallbackTxH: 1080,
            localCursorNorm: cursor,
            inputMode: InputControlMode.direct,
            engineMode: EngineMode.cruise,
            casLevel: CruiseCasLevel.standard,
            casImageFilter: null,
          ),
        ),
      );
      expect(find.byType(ImageFiltered), findsNothing);
      final tex = tester.widget<Texture>(find.byType(Texture));
      expect(tex.filterQuality, FilterQuality.high);
    });

    testWidgets('Cruise mode with Impeller casImageFilter mounts ImageFiltered', (tester) async {
      final renderer = _FakeVideoRenderer();
      final cursor = ValueNotifier<Offset?>(null);
      await tester.pumpWidget(
        MaterialApp(
          home: StageVideoLayer(
            stageSize: const Size(800, 450),
            renderer: renderer,
            scaleMode: ViewScaleMode.contain,
            fillRatio: 1.0,
            fallbackTxW: 1920,
            fallbackTxH: 1080,
            localCursorNorm: cursor,
            inputMode: InputControlMode.direct,
            engineMode: EngineMode.cruise,
            casLevel: CruiseCasLevel.text,
            casImageFilter: ui.ImageFilter.blur(sigmaX: 0.5, sigmaY: 0.5),
          ),
        ),
      );
      expect(find.byType(ImageFiltered), findsOneWidget);
      final tex = tester.widget<Texture>(find.byType(Texture));
      expect(tex.filterQuality, FilterQuality.high);
    });
  });
}

// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:airdesk_app/models/airdesk_models.dart';
import 'package:airdesk_app/services/engines/mach_engine.dart';
import 'package:airdesk_app/widgets/stage/stage_video_layer.dart';

void main() {
  group('v0.28.0 Mach Phase 2 models & capability extensions', () {
    test('VideoDecoderCapabilities parses v0.28.0 fields and stays backwards-compatible', () {
      final legacy = VideoDecoderCapabilities.fromMap({'hevcHw': true, 'h264Hw': true});
      expect(legacy.hevcHw, true);
      expect(legacy.hevcMain10Hw, false);
      expect(legacy.lowLatencyHw, false);
      expect(legacy.hevc444Hw, false);

      final modern = VideoDecoderCapabilities.fromMap({
        'hevcHw': true,
        'av1Hw': true,
        'h264Hw': true,
        'hevcMain10Hw': true,
        'av1Main10Hw': true,
        'lowLatencyHw': true,
        'hevc444Hw': false,
        'maxFps': 120,
        'maxBitrateKbps': 80000,
      });
      expect(modern.hevcMain10Hw, true);
      expect(modern.av1Main10Hw, true);
      expect(modern.lowLatencyHw, true);
      expect(modern.hevc444Hw, false);
      final capsMap = modern.toMachNativeClientCapsMap();
      expect(capsMap['supported'], true);
      expect(capsMap['decoderKind'], 'android_mediacodec');
      expect(capsMap['hevc444'], false);
      expect(capsMap['hevc420'], true);
      expect(capsMap['hevc10'], true);
      expect(capsMap['lowLatency'], true);
    });

    test('MachConfig persists pipelinePreference and chromaPreference with safe defaults', () {
      const def = MachConfig();
      expect(def.pipelinePreference, 'auto');
      expect(def.chromaPreference, 'auto');

      final custom = def.copyWith(
        pipelinePreference: 'webrtc_only',
        chromaPreference: '420',
      );
      final roundtrip = MachConfig.fromJson(custom.toJson());
      expect(roundtrip.pipelinePreference, 'webrtc_only');
      expect(roundtrip.chromaPreference, '420');

      final legacy = MachConfig.fromJson({'targetFps': 60, 'maxBitrateKbps': 40000});
      expect(legacy.pipelinePreference, 'auto');
      expect(legacy.chromaPreference, 'auto');
    });

    test('MachStreamEngine.buildMachHelloPayload reports honest capabilities and prefs', () {
      const engine = MachStreamEngine();
      const caps = VideoDecoderCapabilities(
        hevcHw: true,
        av1Hw: false,
        h264Hw: true,
        hevcMain10Hw: true,
        lowLatencyHw: true,
        hevc444Hw: false,
      );
      const cfg = MachConfig(
        pipelinePreference: 'auto',
        chromaPreference: '420',
      );
      final payload = engine.buildMachHelloPayload(
        decoderCaps: caps,
        machConfig: cfg,
      );
      expect(payload['t'], 'mach:hello');
      expect(payload['pipelinePref'], 'auto');
      expect(payload['chromaPref'], '420');
      final clientCaps = payload['clientCaps'] as Map<String, dynamic>;
      expect(clientCaps['decoderKind'], 'android_mediacodec');
      expect(clientCaps['hevc444'], false);
      expect(clientCaps['hevc420'], true);
      expect(clientCaps['hevc10'], true);
      expect(clientCaps['lowLatency'], true);
    });

    testWidgets('StageVideoLayer renders native Texture when Mach Native textureId is active', (tester) async {
      final renderer = RTCVideoRenderer();
      final cursor = ValueNotifier<Offset?>(const Offset(0.5, 0.5));
      addTearDown(cursor.dispose);

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StageVideoLayer(
              stageSize: const Size(800, 450),
              renderer: renderer,
              scaleMode: ViewScaleMode.contain,
              fillRatio: 1.0,
              fallbackTxW: 1920,
              fallbackTxH: 1080,
              inputMode: InputControlMode.touchpad,
              localCursorNorm: cursor,
              engineMode: EngineMode.mach,
              nativeTextureId: 77,
              nativeVideoWidth: 1920,
              nativeVideoHeight: 1080,
            ),
          ),
        ),
      );

      final textureFinder = find.byType(Texture);
      expect(textureFinder, findsOneWidget);
      final texWidget = tester.widget<Texture>(textureFinder);
      expect(texWidget.textureId, 77);
    });
  });
}

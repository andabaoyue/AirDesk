// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:airdesk_app/models/airdesk_models.dart';
import 'package:airdesk_app/services/engines/cruise_engine.dart';
import 'package:airdesk_app/services/engines/mach_engine.dart';
import 'package:airdesk_app/services/engines/stream_engine.dart';
import 'package:airdesk_app/services/jitter_buffer_guard.dart';
import 'package:airdesk_app/services/storage_service.dart';
import 'package:airdesk_app/services/webrtc_session_service.dart';
import 'package:airdesk_app/theme/airdesk_theme.dart';
import 'package:airdesk_app/widgets/home/engine_mode_slash_circle.dart';

void main() {
  group('v0.24.0 EngineMode & MachConfig persistence', () {
    test('defaults to cruise when unconfigured and persists mach config cleanly', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();

      expect(await storage.getEngineMode(), EngineMode.cruise);
      expect(await storage.getMachTrafficGuardEnabled(), isTrue);

      final defaultMach = await storage.getMachConfig();
      expect(defaultMach.targetFps, 60);
      expect(defaultMach.maxBitrateKbps, 40000);
      expect(defaultMach.codecPreference, 'auto');

      await storage.setEngineMode(EngineMode.mach);
      expect(await storage.getEngineMode(), EngineMode.mach);

      const custom = MachConfig(
        targetFps: 120,
        maxBitrateKbps: 65000,
        startBitrateKbps: 16000,
        minBitrateKbps: 10000,
        codecPreference: 'hevc',
      );
      await storage.setMachConfig(custom);
      final loaded = await storage.getMachConfig();
      expect(loaded, custom);

      await storage.setMachTrafficGuardEnabled(false);
      expect(await storage.getMachTrafficGuardEnabled(), isFalse);
    });

    test('unknown engine mode strings fall back safely to cruise', () {
      expect(parseEngineMode(null), EngineMode.cruise);
      expect(parseEngineMode(''), EngineMode.cruise);
      expect(parseEngineMode('turbo_unknown'), EngineMode.cruise);
      expect(parseEngineMode('mach'), EngineMode.mach);
      expect(parseEngineMode('MACH'), EngineMode.mach);
    });
  });

  group('v0.24.0 MachStreamEngine & CruiseStreamEngine', () {
    const machEngine = MachStreamEngine();
    const cruiseEngine = CruiseStreamEngine();

    test('clamps refreshRateHz <= 0 to 60fps and marks display_hz_cap', () {
      final clampZero = clampRefreshFps(120, 0);
      expect(clampZero.effectiveFps, 60);
      expect(clampZero.capped, isTrue);

      final caps = machEngine.resolveEffectiveCaps(
        machConfig: const MachConfig(targetFps: 120, maxBitrateKbps: 50000),
        decoderCaps: const VideoDecoderCapabilities(hevcHw: true, maxFps: 120),
        hostRefreshRateHz: 0,
      );
      expect(caps.effectiveFps, 60);
      expect(caps.capReason, 'display_hz_cap');
    });

    test('enforces relayMaxBitrateKbps cap with relay_cap reason', () {
      final caps = machEngine.resolveEffectiveCaps(
        machConfig: const MachConfig(targetFps: 60, maxBitrateKbps: 60000),
        decoderCaps: const VideoDecoderCapabilities(hevcHw: true, maxFps: 120),
        hostRefreshRateHz: 120,
        relayMaxBitrateKbps: 20000,
      );
      expect(caps.maxBitrateKbps, 20000);
      expect(caps.capReason, 'relay_cap');
    });

    test('explicitly falls back from HEVC to H.264 when device lacks HEVC HW decoder', () {
      final caps = machEngine.resolveEffectiveCaps(
        machConfig: const MachConfig(
          targetFps: 60,
          maxBitrateKbps: 40000,
          codecPreference: 'hevc',
        ),
        decoderCaps: const VideoDecoderCapabilities(
          hevcHw: false,
          av1Hw: false,
          h264Hw: true,
          maxFps: 60,
        ),
        hostRefreshRateHz: 60,
      );
      expect(caps.codecPreference, 'h264');
      expect(caps.capReason, 'codec_fallback');
      expect(caps.fallbackReason, isNotNull);
      expect(caps.fallbackReason, contains('H.264'));
    });

    test('patches Mach offer SDP with preferred codec and bitrate fmtp without affecting Cruise', () {
      const sampleSdp =
          'v=0\r\n'
          'm=video 9 UDP/TLS/RTP/SAVPF 96 98\r\n'
          'a=rtpmap:96 H264/90000\r\n'
          'a=fmtp:96 level-asymmetry-allowed=1\r\n'
          'a=rtpmap:98 H265/90000\r\n'
          'a=fmtp:98 profile-id=1\r\n';

      final machSdp = machEngine.patchOfferSdp(
        sampleSdp,
        cruisePreferHevc: false,
        machConfig: const MachConfig(
          targetFps: 90,
          maxBitrateKbps: 50000,
          startBitrateKbps: 12000,
          minBitrateKbps: 8000,
          codecPreference: 'hevc',
        ),
        decoderCaps: const VideoDecoderCapabilities(hevcHw: true, maxFps: 120),
        hostRefreshRateHz: 120,
      );
      expect(machSdp, contains('m=video 9 UDP/TLS/RTP/SAVPF 98 96'));
      expect(machSdp, contains('x-google-max-bitrate=50000'));
      expect(machSdp, contains('x-google-start-bitrate=12000'));
      expect(machSdp, contains('x-google-min-bitrate=8000'));

      final cruisePolicy = cruiseEngine.buildPolicyPayload(
        cruisePreset: ScenePreset.officeClear,
        machConfig: const MachConfig(),
        decoderCaps: const VideoDecoderCapabilities(),
        hostRefreshRateHz: 120,
      );
      expect(cruisePolicy.containsKey('lockNativeResolution'), isFalse);
      expect(cruisePolicy['preset'], ScenePreset.officeClear.id);
    });
  });

  group('v0.24.0 JitterBufferGuard Mach profile isolation', () {
    test('mach profile uses 90/190/50ms thresholds without polluting lan or wan', () {
      expect(JitterBufferProfile.mach.softMs, 90);
      expect(JitterBufferProfile.mach.hardMs, 190);
      expect(JitterBufferProfile.mach.healthyMs, 50);
      expect(JitterBufferProfile.mach.softCooldownMs, 4000);
      expect(JitterBufferProfile.mach.hardCooldownMs, 10000);

      expect(JitterBufferProfile.lan.softMs, 85);
      expect(JitterBufferProfile.wan.softMs, 105);

      final guard = JitterBufferGuard();
      // 100ms exceeds Mach bloat (90ms) but is below WAN bloat (105ms)
      final wanDec = guard.evaluate(isWan: true, rxFps: 60, jbMs: 100, jbTargetMs: 100, jbMinMs: 20, nowMs: 1000);
      expect(wanDec, isNull);
      expect(guard.jbBloated, isFalse);

      // Same 110ms under Mach profile triggers after streak >= 2
      guard.evaluate(
        isWan: false,
        rxFps: 60,
        jbMs: 110,
        jbTargetMs: 110,
        jbMinMs: 20,
        nowMs: 5000,
        profileOverride: JitterBufferProfile.mach,
      );
      final machDec = guard.evaluate(
        isWan: false,
        rxFps: 60,
        jbMs: 110,
        jbTargetMs: 110,
        jbMinMs: 20,
        nowMs: 7000,
        profileOverride: JitterBufferProfile.mach,
      );
      expect(machDec, isNotNull);
      expect(machDec!.action, JitterBufferAction.softReclamp);
      expect(machDec.sendPli, isTrue);
      expect(guard.healCount, 1);

      // 210ms exceeds Mach hardMs (190ms) -> hardEscalate + jbBloated after 3 streaks
      JitterBufferDecision? hardDec;
      for (var i = 0; i < 3; i++) {
        hardDec = guard.evaluate(
          isWan: false,
          rxFps: 60,
          jbMs: 210,
          jbTargetMs: 210,
          jbMinMs: 20,
          nowMs: 12000 + i * 2000,
          profileOverride: JitterBufferProfile.mach,
        );
      }
      expect(hardDec, isNotNull);
      expect(hardDec!.action, JitterBufferAction.hardEscalate);
      expect(hardDec.jbBloated, isTrue);
      expect(guard.jbBloated, isTrue);
    });
  });

  group('v0.24.0 EngineModeSlashCircle hit-testing', () {
    test('geometric hitTestSector separates upper-left cruise, lower-right mach, and seam dead-zone', () {
      const d = 192.0;
      // Upper-left interior
      expect(EngineModeSlashCircle.hitTestSector(const Offset(50, 50), d), EngineMode.cruise);
      // Lower-right interior
      expect(EngineModeSlashCircle.hitTestSector(const Offset(142, 142), d), EngineMode.mach);
      // Center seam dead-zone (on 56° diagonal through center)
      expect(EngineModeSlashCircle.hitTestSector(const Offset(96, 96), d), isNull);
      // Off-center point on 56° diagonal (dx=+27, dy=-40 => 27*sin56 - 40*cos56 ≈ 0.02 < 6dp)
      expect(EngineModeSlashCircle.hitTestSector(const Offset(123, 56), d), isNull);
      // Point on legacy 45° line (dx=+40, dy=-40) is now clearly in Mach sector under 56°
      expect(EngineModeSlashCircle.hitTestSector(const Offset(136, 56), d), EngineMode.mach);
      // Within 4dp of 56° diagonal (< 6dp dead-zone)
      expect(EngineModeSlashCircle.hitTestSector(const Offset(98, 98), d), isNull);
      // Outside circle corner
      expect(EngineModeSlashCircle.hitTestSector(const Offset(5, 5), d), isNull);
    });

    testWidgets('widget taps switch between Cruise and Mach and ignore seam dead-zone', (tester) async {
      EngineMode current = EngineMode.cruise;
      final selectedEvents = <EngineMode>[];

      await tester.pumpWidget(
        MaterialApp(
          theme: buildAirDeskDarkTheme(engineMode: EngineMode.cruise),
          home: Scaffold(
            body: Center(
              child: StatefulBuilder(
                builder: (ctx, setState) {
                  return EngineModeSlashCircle(
                    mode: current,
                    onSelectMode: (next) {
                      selectedEvents.add(next);
                      setState(() => current = next);
                    },
                  );
                },
              ),
            ),
          ),
        ),
      );

      final rect = tester.getRect(find.byType(EngineModeSlashCircle));
      final center = rect.center;

      // Tap seam dead-zone -> ignored
      await tester.tapAt(center);
      await tester.pumpAndSettle();
      expect(selectedEvents, isEmpty);

      // Tap lower-right -> switches to Mach
      await tester.tapAt(center + const Offset(42, 42));
      await tester.pumpAndSettle();
      expect(selectedEvents, [EngineMode.mach]);
      expect(current, EngineMode.mach);

      // Tap upper-left -> switches back to Cruise
      await tester.tapAt(center + const Offset(-42, -42));
      await tester.pumpAndSettle();
      expect(selectedEvents, [EngineMode.mach, EngineMode.cruise]);
      expect(current, EngineMode.cruise);
    });
  });

  group('v0.24.0 AirDeskColors Mach theme accents', () {
    test('Mach dark and light accents stay distinct from semantic warn colors', () {
      expect(AirDeskColors.darkMach.accent, const Color(0xFFF97316));
      expect(AirDeskColors.darkMach.warn, const Color(0xFFEAB308));
      expect(AirDeskColors.darkMach.accent, isNot(AirDeskColors.darkMach.warn));

      expect(AirDeskColors.lightMach.accent, const Color(0xFFC2410C));
      expect(AirDeskColors.lightMach.warn, const Color(0xFFB45309));
      expect(AirDeskColors.lightMach.accent, isNot(AirDeskColors.lightMach.warn));

      final darkTheme = buildAirDeskDarkTheme(engineMode: EngineMode.mach);
      final lightTheme = buildAirDeskLightTheme(engineMode: EngineMode.mach);
      expect(darkTheme.extension<AirDeskColors>()?.accent, const Color(0xFFF97316));
      expect(lightTheme.extension<AirDeskColors>()?.accent, const Color(0xFFC2410C));
    });
  });

  group('v0.24.0 session:engine_switch protocol payload', () {
    test('uses engineMode key (not targetMode) and attaches machConfig & force cleanly', () {
      const cfg = MachConfig(targetFps: 120, maxBitrateKbps: 60000, codecPreference: 'hevc');
      final machPayload = WebRtcSessionService.buildEngineSwitchPayload(
        targetMode: EngineMode.mach,
        force: true,
        machConfig: cfg,
      );
      expect(machPayload['type'], 'session:engine_switch');
      expect(machPayload['engineMode'], 'mach');
      expect(machPayload.containsKey('targetMode'), isFalse);
      expect(machPayload['force'], isTrue);
      expect(machPayload['machConfig'], cfg.toJson());

      final cruisePayload = WebRtcSessionService.buildEngineSwitchPayload(
        targetMode: EngineMode.cruise,
      );
      expect(cruisePayload['type'], 'session:engine_switch');
      expect(cruisePayload['engineMode'], 'cruise');
      expect(cruisePayload.containsKey('targetMode'), isFalse);
      expect(cruisePayload.containsKey('force'), isFalse);
      expect(cruisePayload.containsKey('machConfig'), isFalse);
    });
  });

  group('v0.32.0 BUG-05 Mach cellular guard zero-cellular direct host exemption', () => {
    test('exempts USB loopback, bracketed/mapped IPv6, RFC1918 LAN and link-local hosts', () {
      expect(isZeroCellularDirectHost('127.0.0.1'), isTrue);
      expect(isZeroCellularDirectHost('127.0.0.1:47825'), isTrue);
      expect(isZeroCellularDirectHost('localhost:47820'), isTrue);
      expect(isZeroCellularDirectHost('::1'), isTrue);
      expect(isZeroCellularDirectHost('[::1]:47825'), isTrue);
      expect(isZeroCellularDirectHost('::ffff:127.0.0.1'), isTrue);
      expect(isZeroCellularDirectHost('10.146.141.49'), isTrue);
      expect(isZeroCellularDirectHost('192.168.0.172:47820'), isTrue);
      expect(isZeroCellularDirectHost('172.16.10.5'), isTrue);
      expect(isZeroCellularDirectHost('169.254.12.34'), isTrue);
      expect(isZeroCellularDirectHost('fe80::1%wlan0'), isTrue);
    });

    test('does NOT exempt Tailscale/CGNAT, public IPs, or empty hosts', () {
      expect(isZeroCellularDirectHost('100.127.63.64'), isFalse);
      expect(isZeroCellularDirectHost('100.64.0.1:47820'), isFalse);
      expect(isZeroCellularDirectHost('::ffff:100.127.63.64'), isFalse);
      expect(isZeroCellularDirectHost('fd7a:115c:a1e0::1'), isFalse);
      expect(isZeroCellularDirectHost('8.8.8.8'), isFalse);
      expect(isZeroCellularDirectHost('relay.example.com'), isFalse);
      expect(isZeroCellularDirectHost(''), isFalse);
      expect(isZeroCellularDirectHost(null), isFalse);
    });
  });
}

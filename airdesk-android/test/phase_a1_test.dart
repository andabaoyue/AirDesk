import 'dart:typed_data';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:airdesk_app/models/airdesk_models.dart';
import 'package:airdesk_app/services/file_transfer_manager.dart';
import 'package:airdesk_app/services/jitter_buffer_guard.dart';
import 'package:airdesk_app/services/relay_share_token.dart';
import 'package:airdesk_app/services/sdp_helper.dart';
import 'package:airdesk_app/services/storage_service.dart';

void main() {
  group('A1.1 ScenePreset refactor & hardware encode preservation', () {
    test('no preset uses motion contentHint or deprecated 900p and v0.26.1 sweetspot values hold', () {
      expect(ScenePreset.values.length, 5);
      for (final p in ScenePreset.values) {
        expect(p.contentHint, 'detail', reason: '${p.id} must use detail contentHint');
        expect(p.contentHint, isNot('motion'), reason: '${p.id} must never use motion');
        expect(p.resolution, isNot('900p'), reason: '${p.id} must not use deprecated 900p');
      }
      expect(ScenePreset.officeClear.fps, 60);
      expect(ScenePreset.officeClear.bitrateKbps, 10000);
      expect(ScenePreset.nativeUltra.fps, 60);
      expect(ScenePreset.nativeUltra.bitrateKbps, 28000);
      expect(ScenePreset.wanHighFps.bitrateKbps, 12000);
      expect(ScenePreset.wanEco.bitrateKbps, 4000);
      expect(ScenePreset.lanHighFps.bitrateKbps, 18000);
    });

    test('legacy preset IDs migrate cleanly without crashing', () {
      expect(ScenePreset.fromId('ultra_fast'), ScenePreset.lanHighFps);
      expect(ScenePreset.fromId('high_fps'), ScenePreset.lanHighFps);
      expect(ScenePreset.fromId('remote_net'), ScenePreset.wanHighFps);
      expect(ScenePreset.fromId('power_saver'), ScenePreset.wanEco);
      expect(ScenePreset.fromId('office_clear'), ScenePreset.officeClear);
      expect(ScenePreset.fromId('unknown_id'), ScenePreset.officeClear);
    });
  });

  group('A1.2 SdpHelper ICE filtering (v0.19.1 alignment)', () {
    const fakeHost =
        'candidate:1 1 udp 2122260223 198.18.0.1 51234 typ host generation 0';
    const fakeRelay =
        'candidate:2 1 udp 16777215 198.18.0.1 51234 typ relay raddr 0.0.0.0 rport 0';
    const tsV4Host =
        'candidate:3 1 udp 2122260223 100.100.5.6 51234 typ host generation 0';
    const tsV6Host =
        'candidate:4 1 udp 2122260223 fd7a:115c:a1e0::1 51234 typ host generation 0';
    const lanHost =
        'candidate:5 1 udp 2122260223 192.168.1.50 51234 typ host generation 0';

    test('198.18/15 drops host but never drops relay', () {
      expect(
        SdpHelper.shouldDropIceCandidate(
          candidateStr: fakeHost,
          isRelayChannel: true,
          hasTurnServer: true,
          allowOverlayTun: true,
        ),
        isTrue,
      );
      expect(
        SdpHelper.shouldDropIceCandidate(
          candidateStr: fakeRelay,
          isRelayChannel: true,
          hasTurnServer: true,
          allowOverlayTun: false,
        ),
        isFalse,
      );
    });

    test('Tailscale CGNAT/IPv6 dropped on relay+TURN, allowed on LAN when allowOverlayTun=true', () {
      expect(
        SdpHelper.shouldDropIceCandidate(
          candidateStr: tsV4Host,
          isRelayChannel: true,
          hasTurnServer: true,
          allowOverlayTun: true,
        ),
        isTrue,
      );
      expect(
        SdpHelper.shouldDropIceCandidate(
          candidateStr: tsV6Host,
          isRelayChannel: true,
          hasTurnServer: true,
          allowOverlayTun: true,
        ),
        isTrue,
      );
      expect(
        SdpHelper.shouldDropIceCandidate(
          candidateStr: tsV4Host,
          isRelayChannel: false,
          hasTurnServer: false,
          allowOverlayTun: true,
        ),
        isFalse,
      );
      expect(
        SdpHelper.shouldDropIceCandidate(
          candidateStr: lanHost,
          isRelayChannel: false,
          hasTurnServer: false,
          allowOverlayTun: false,
        ),
        isFalse,
      );
    });
  });

  group('A1.2 JitterBufferGuard state machine', () {
    test('soft_reclamp after 2 ticks, hard_escalate + jbBloated after 3 ticks, recovers after 3 healthy ticks', () {
      final guard = JitterBufferGuard();
      // LAN: soft=85, hard=160, healthy=45
      expect(guard.evaluate(isWan: false, rxFps: 30, jbMs: 110, nowMs: 1000), isNull);
      final dSoft = guard.evaluate(isWan: false, rxFps: 30, jbMs: 120, nowMs: 3000);
      expect(dSoft, isNotNull);
      expect(dSoft!.action, JitterBufferAction.softReclamp);
      expect(dSoft.sendPli, isTrue);
      expect(guard.jbBloated, isFalse);

      // Escalate to hard (>160ms for 3 ticks within 3s soft cooldown, >600ms triggers track rebind)
      expect(guard.evaluate(isWan: false, rxFps: 30, jbMs: 650, nowMs: 4000), isNull);
      expect(guard.evaluate(isWan: false, rxFps: 30, jbMs: 650, nowMs: 5000), isNull);
      final dHard = guard.evaluate(isWan: false, rxFps: 30, jbMs: 650, nowMs: 6000);
      expect(dHard, isNotNull);
      expect(dHard!.action, JitterBufferAction.hardEscalate);
      expect(dHard.jbBloated, isTrue);
      expect(dHard.requestTrackRebind, isTrue);
      expect(guard.jbBloated, isTrue);

      // 3 healthy ticks clear jbBloated (<=45ms)
      guard.evaluate(isWan: false, rxFps: 30, jbMs: 45, nowMs: 11000);
      guard.evaluate(isWan: false, rxFps: 30, jbMs: 45, nowMs: 13000);
      expect(guard.jbBloated, isTrue);
      guard.evaluate(isWan: false, rxFps: 30, jbMs: 45, nowMs: 15000);
      expect(guard.jbBloated, isFalse);
    });

    test('zero-playout clean link (jbMs <= 30) ignores nominal inflated jbTargetMs and clears jbBloated', () {
      final guard = JitterBufferGuard();
      // Nominal jbTargetMs=250 with real jbMs=18 must never trigger softReclamp / hardEscalate / jbBloated
      for (var i = 0; i < 6; i++) {
        final d = guard.evaluate(
          isWan: false,
          rxFps: 45,
          jbMs: 18,
          jbTargetMs: 250,
          jbMinMs: 250,
          nowMs: 1000 + i * 2000,
        );
        expect(d, isNull);
        expect(guard.jbBloated, isFalse);
      }

      // First drive into real jbBloated with real high jbMs
      guard.evaluate(isWan: false, rxFps: 30, jbMs: 220, jbTargetMs: 250, nowMs: 20000);
      guard.evaluate(isWan: false, rxFps: 30, jbMs: 220, jbTargetMs: 250, nowMs: 21000);
      final hard = guard.evaluate(isWan: false, rxFps: 30, jbMs: 220, jbTargetMs: 250, nowMs: 22000);
      expect(hard, isNotNull);
      expect(hard!.jbBloated, isTrue);
      expect(guard.jbBloated, isTrue);

      // Once real jbMs settles <= 30ms, even if nominal jbTargetMs stays 250ms, 3 ticks clear jbBloated
      guard.evaluate(isWan: false, rxFps: 45, jbMs: 20, jbTargetMs: 250, nowMs: 24000);
      guard.evaluate(isWan: false, rxFps: 45, jbMs: 18, jbTargetMs: 250, nowMs: 26000);
      expect(guard.jbBloated, isTrue);
      guard.evaluate(isWan: false, rxFps: 45, jbMs: 16, jbTargetMs: 250, nowMs: 28000);
      expect(guard.jbBloated, isFalse);
    });

    test('computeStatsDeltaSeconds normalizes both Android microsecond and millisecond WebRTC timestamps', () {
      // Android libwebrtc microseconds (~1.79e15, 2s apart = 2,000,000 us)
      expect(
        computeStatsDeltaSeconds(1797322002000000.0, 1797322000000000.0),
        closeTo(2.0, 0.001),
      );
      // Milliseconds (~1.79e12, 2s apart = 2,000 ms)
      expect(
        computeStatsDeltaSeconds(1797322002000.0, 1797322000000.0),
        closeTo(2.0, 0.001),
      );
      expect(computeStatsDeltaSeconds(1000.0, 2000.0), 0.0);
    });
  });

  group('A1.3 Relay share token encode/decode', () {
    test('round-trips viewer token cleanly and blocks insecure public http URLs', () {
      final token = encodeRelayShareToken(
        url: 'https://relay.example.com',
        hostId: 'host-abc-123',
        label: 'My Desktop',
        role: 'viewer',
      );
      expect(token.startsWith(relaySharePrefix), isTrue);
      final decoded = decodeRelayShareToken(token);
      expect(decoded.ok, isTrue);
      expect(decoded.role, 'viewer');
      expect(decoded.url, 'https://relay.example.com');
      expect(decoded.hostId, 'host-abc-123');
      expect(decoded.label, 'My Desktop');
      expect(decoded.accessKey, isEmpty);

      expect(decodeRelayShareToken('').code, 'EMPTY');
      expect(decodeRelayShareToken('http://evil.com').code, 'INVALID_PREFIX');
      expect(
        () => encodeRelayShareToken(url: 'http://public-example.com'),
        throwsArgumentError,
      );
      // Local private http is allowed
      final localTok = encodeRelayShareToken(url: 'http://192.168.1.10:47821');
      expect(decodeRelayShareToken(localTok).ok, isTrue);
    });
  });

  group('A1.4 & A1.5 MAC sanitization, SavedHostProfile, PNG magic & PrivacyCurtainState', () {
    test('sanitizeMacAddress validates and normalizes MACs', () {
      expect(sanitizeMacAddress('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
      expect(sanitizeMacAddress('12:34:56:78:9a:bc'), '12:34:56:78:9A:BC');
      expect(sanitizeMacAddress('00:00:00:00:00:00'), '');
      expect(sanitizeMacAddress('FF:FF:FF:FF:FF:FF'), '');
      expect(sanitizeMacAddress('not-a-mac'), '');
    });

    test('SavedHostProfile preserves macAddress across JSON and mergeWith', () {
      final p1 = SavedHostProfile(
        hostId: 'h1',
        hostLabel: 'PC',
        lastUsedMs: 100,
        macAddress: 'AA:BB:CC:DD:EE:11',
      );
      final roundTrip = SavedHostProfile.fromJson(p1.toJson());
      expect(roundTrip.macAddress, 'AA:BB:CC:DD:EE:11');

      final merged = roundTrip.mergeWith(
        const SavedHostProfile(hostId: 'h1', hostLabel: 'PC', lastUsedMs: 200),
      );
      expect(merged.macAddress, 'AA:BB:CC:DD:EE:11');
    });

    test('FileTransferManager.isPngBytes checks 8-byte PNG magic', () {
      final validPng = Uint8List.fromList([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00]);
      final invalid = Uint8List.fromList([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46]);
      expect(FileTransferManager.isPngBytes(validPng), isTrue);
      expect(FileTransferManager.isPngBytes(invalid), isFalse);
    });

    test('StorageService upsertHostProfile preserves MAC by default and clears when allowClearMac=true', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();
      await storage.upsertHostProfile(
        const SavedHostProfile(
          hostId: 'h-mac',
          hostLabel: 'Desk',
          lastUsedMs: 100,
          macAddress: 'AA:BB:CC:DD:EE:11',
        ),
      );
      await storage.upsertHostProfile(
        const SavedHostProfile(hostId: 'h-mac', hostLabel: 'Desk', lastUsedMs: 200),
      );
      expect((await storage.getSavedHostProfiles()).first.macAddress, 'AA:BB:CC:DD:EE:11');

      await storage.upsertHostProfile(
        const SavedHostProfile(hostId: 'h-mac', hostLabel: 'Desk', lastUsedMs: 300),
        allowClearMac: true,
      );
      expect((await storage.getSavedHostProfiles()).first.macAddress, '');
    });

    test('PrivacyCurtainState parses JSON fields and implements value equality', () {
      final s1 = PrivacyCurtainState.fromJson({
        'supported': true,
        'allowRemote': true,
        'active': true,
        'reason': '',
      });
      const s2 = PrivacyCurtainState(
        supported: true,
        allowRemote: true,
        active: true,
        reason: '',
      );
      const s3 = PrivacyCurtainState(
        supported: true,
        allowRemote: true,
        active: false,
        reason: '',
      );
      expect(s1.supported, isTrue);
      expect(s1.allowRemote, isTrue);
      expect(s1.active, isTrue);
      expect(s1.reason, '');
      expect(s1, equals(s2));
      expect(s1.hashCode, equals(s2.hashCode));
      expect(s1, isNot(equals(s3)));
    });
  });
}

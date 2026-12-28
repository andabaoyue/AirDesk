import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:airdesk_app/services/storage_service.dart';
import 'package:airdesk_app/services/traffic_meter.dart';
import 'package:airdesk_app/services/webrtc_session_service.dart';

void main() {
  group('TrafficMeter & StorageService traffic stats', () {
    test('formats bytes, rates, and durations cleanly', () {
      expect(formatTrafficBytes(512), '512 B');
      expect(formatTrafficBytes(2048), '2.0 KB');
      expect(formatTrafficBytes(5 * 1024 * 1024), '5.00 MB');
      expect(formatTrafficBytes(2 * 1024 * 1024 * 1024), '2.00 GB');
      expect(formatTrafficRate(1536), '1.5 KB/s');
      expect(formatTrafficRate(6 * 1024 * 1024), '6.00 MB/s');
      expect(formatTrafficDuration(45000), '45秒');
      expect(formatTrafficDuration(125000), '2分5秒');
    });

    test('preserves monotonic delta buckets across local-free, WAN, commitSegment, resets, and pair jitter', () {
      var now = 1000;
      final meter = TrafficMeter(nowMs: () => now);
      meter.startSession(hostLabel: 'desk-ts', engineMode: 'mach', route: 'LAN 直连');

      // Pure local-free phase
      now = 2000;
      meter.updateCounters(1000000, 100000, pairId: 'pair-1', isLocalFree: true);
      expect(meter.localRxBytes, 1000000);
      expect(meter.localTxBytes, 100000);
      expect(meter.wanTotalBytes, 0);
      expect(meter.rxBytesPerSec, closeTo(1000000, 1));

      // Live engine switch resets PeerConnection counters
      meter.commitSegment();
      now = 3000;
      meter.updateCounters(500000, 50000, pairId: 'pair-2', isLocalFree: true);
      expect(meter.localRxBytes, 1500000);
      expect(meter.localTxBytes, 150000);
      expect(meter.wanTotalBytes, 0);

      // Unexpected ICE pair drop resets counter mid-segment (must not double-count prev)
      now = 4000;
      meter.updateCounters(200000, 20000, pairId: 'pair-2', isLocalFree: true);
      expect(meter.localRxBytes, 1700000);
      expect(meter.localTxBytes, 170000);
      expect(meter.rxBytesPerSec, 0);

      // Mid-session switch to WAN with multi-candidate-pair jitter (pair-A -> pair-B -> pair-A)
      meter.commitSegment();
      now = 5000;
      meter.updateCounters(100000, 10000, pairId: 'pair-A', isLocalFree: false);
      now = 6000;
      meter.updateCounters(1000, 100, pairId: 'pair-B', isLocalFree: false);
      now = 7000;
      meter.updateCounters(105000, 11000, pairId: 'pair-A', isLocalFree: false);
      expect(meter.wanRxBytes, 106000);
      expect(meter.wanTxBytes, 11100);
      expect(meter.localRxBytes, 1700000);
      expect(meter.localTxBytes, 170000);
      expect(meter.totalBytes, meter.localTotalBytes + meter.wanTotalBytes);

      final rec = meter.finishSession();
      expect(rec, isNotNull);
      expect(rec!.localRxBytes, 1700000);
      expect(rec.localTxBytes, 170000);
      expect(rec.wanRxBytes, 106000);
      expect(rec.wanTxBytes, 11100);
      expect(rec.rxBytes, 1806000);
      expect(rec.txBytes, 181100);
      expect(rec.totalBytes, rec.localTotalBytes + rec.wanTotalBytes);
      expect(rec.isMixedTraffic, isTrue);
      expect(rec.isPureLocalFree, isFalse);
      expect(rec.hostLabel, 'desk-ts');
      expect(meter.active, isFalse);
    });

    test('decodes legacy v1 JSON without split fields and assigns truncated remainder conservatively to WAN', () {
      final legacyJson = {
        'lifetimeRxBytes': 10000,
        'lifetimeTxBytes': 2000,
        'sessions': [
          {
            'id': 's-lan-legacy',
            'hostLabel': 'pc-1',
            'startedAtMs': 1000,
            'endedAtMs': 2000,
            'engineMode': 'cruise',
            'route': 'LAN',
            'rxBytes': 2000,
            'txBytes': 300,
          },
          {
            'id': 's-lan-cn',
            'hostLabel': 'pc-2',
            'startedAtMs': 3000,
            'endedAtMs': 4000,
            'engineMode': 'cruise',
            'route': 'LAN 直连',
            'rxBytes': 1500,
            'txBytes': 200,
          },
          {
            'id': 's-usb',
            'hostLabel': 'pc-3',
            'startedAtMs': 5000,
            'endedAtMs': 6000,
            'engineMode': 'mach',
            'route': 'USB 直连',
            'rxBytes': 500,
            'txBytes': 100,
          },
          {
            'id': 's-turn',
            'hostLabel': 'pc-4',
            'startedAtMs': 7000,
            'endedAtMs': 8000,
            'engineMode': 'cruise',
            'route': 'TURN 中继',
            'rxBytes': 3000,
            'txBytes': 400,
          },
        ],
      };

      final parsed = TrafficStatsStoreData.fromJson(jsonDecode(jsonEncode(legacyJson)));
      // Retained local sessions: rx = 2000 + 1500 + 500 = 4000, tx = 300 + 200 + 100 = 600
      // Truncated remainder (10000 - 7000 = 3000 rx, 2000 - 1000 = 1000 tx) + TURN (3000/400) -> WAN (6000/1400)
      expect(parsed.lifetimeLocalRxBytes, 4000);
      expect(parsed.lifetimeLocalTxBytes, 600);
      expect(parsed.lifetimeWanRxBytes, 6000);
      expect(parsed.lifetimeWanTxBytes, 1400);
      expect(parsed.lifetimeWanTotalBytes + parsed.lifetimeLocalTotalBytes, parsed.lifetimeTotalBytes);
      expect(parsed.sessions[0].isPureLocalFree, isTrue);
      expect(parsed.sessions[1].isPureLocalFree, isTrue);
      expect(parsed.sessions[2].isPureLocalFree, isTrue);
      expect(parsed.sessions[3].isPureLocalFree, isFalse);
      expect(parsed.sessions[3].wanTotalBytes, 3400);
    });

    test('StorageService persists, aggregates dual WAN/local ledgers, and clears traffic sessions', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();
      final empty = await storage.getTrafficStats();
      expect(empty.lifetimeTotalBytes, 0);
      expect(empty.lifetimeWanTotalBytes, 0);
      expect(empty.lifetimeLocalTotalBytes, 0);
      expect(empty.sessions, isEmpty);

      await storage.recordTrafficSession(
        const TrafficSessionRecord(
          id: 's1',
          hostLabel: 'desk-ts',
          startedAtMs: 1000,
          endedAtMs: 61000,
          engineMode: 'mach',
          route: 'LAN',
          rxBytes: 10 * 1024 * 1024,
          txBytes: 512 * 1024,
        ),
      );
      await storage.recordTrafficSession(
        const TrafficSessionRecord(
          id: 's2',
          hostLabel: 'desk-wan',
          startedAtMs: 70000,
          endedAtMs: 130000,
          engineMode: 'cruise',
          route: 'TURN 中继',
          rxBytes: 3 * 1024 * 1024,
          txBytes: 256 * 1024,
          wanRxBytes: 3 * 1024 * 1024,
          wanTxBytes: 256 * 1024,
          localRxBytes: 0,
          localTxBytes: 0,
        ),
      );
      final after = await storage.getTrafficStats();
      expect(after.lifetimeLocalRxBytes, 10 * 1024 * 1024);
      expect(after.lifetimeLocalTxBytes, 512 * 1024);
      expect(after.lifetimeWanRxBytes, 3 * 1024 * 1024);
      expect(after.lifetimeWanTxBytes, 256 * 1024);
      expect(after.lifetimeRxBytes, 13 * 1024 * 1024);
      expect(after.lifetimeTxBytes, 768 * 1024);
      expect(after.lifetimeWanTotalBytes + after.lifetimeLocalTotalBytes, after.lifetimeTotalBytes);
      expect(after.sessions.length, 2);

      final cleared = await storage.clearTrafficStats();
      expect(cleared.lifetimeTotalBytes, 0);
      expect(cleared.lifetimeWanTotalBytes, 0);
      expect(cleared.lifetimeLocalTotalBytes, 0);
      expect(cleared.sessions, isEmpty);
    });
  });

  group('classifyTrafficRoute single-source-of-truth matrix', () {
    test('classifies USB loopback, LAN private, and mDNS .local host candidates as local-free', () {
      final usb = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '127.0.0.1',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: '127.0.0.1',
        remoteCandidateAddr: '127.0.0.1',
      );
      expect(usb.routeLabel, 'USB 直连');
      expect(usb.isLocalFree, isTrue);

      final lan = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '10.146.141.49',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: '10.146.141.1',
        remoteCandidateAddr: '10.146.141.49',
      );
      expect(lan.routeLabel, 'LAN 直连');
      expect(lan.isLocalFree, isTrue);

      final mdns = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '192.168.1.20',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: 'abc-123.local',
        remoteCandidateAddr: '192.168.1.20',
      );
      expect(mdns.routeLabel, 'LAN 直连');
      expect(mdns.isLocalFree, isTrue);

      final hotspotIpv6 = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '10.146.141.49',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: '240a:42ac:1:0:aa:bb:cc:dd',
        remoteCandidateAddr: '240a:42ac:1::1234',
      );
      expect(hotspotIpv6.routeLabel, 'LAN 直连');
      expect(hotspotIpv6.isLocalFree, isTrue);
    });

    test('predicts local-free before first stats pair arrives without flashing WAN', () {
      final preLan = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '10.146.141.49',
      );
      expect(preLan.routeLabel, 'LAN 直连');
      expect(preLan.isLocalFree, isTrue);

      final preUsb = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '127.0.0.1',
      );
      expect(preUsb.routeLabel, 'USB 直连');
      expect(preUsb.isLocalFree, isTrue);

      final preRelay = classifyTrafficRoute(
        isRelaySignaling: true,
        forceTurnRelay: false,
        activeHostIp: null,
      );
      expect(preRelay.isLocalFree, isFalse);
    });

    test('vetoes local-free for direct public IP, srflx/prflx, TURN relay, Tailscale, and relay P2P', () {
      final directPublic = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '8.8.8.8',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: '192.168.1.10',
        remoteCandidateAddr: '8.8.8.8',
      );
      expect(directPublic.routeLabel, '公网直连');
      expect(directPublic.isLocalFree, isFalse);

      final lanSrflx = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '192.168.1.20',
        localCandidateType: 'srflx',
        remoteCandidateType: 'host',
        localCandidateAddr: '1.2.3.4',
        remoteCandidateAddr: '192.168.1.20',
      );
      expect(lanSrflx.routeLabel, '公网直连');
      expect(lanSrflx.isLocalFree, isFalse);

      final turn = classifyTrafficRoute(
        isRelaySignaling: true,
        forceTurnRelay: false,
        localCandidateType: 'relay',
        remoteCandidateType: 'host',
        localCandidateAddr: '198.51.100.1',
        remoteCandidateAddr: '192.168.1.20',
      );
      expect(turn.routeLabel, 'TURN 中继');
      expect(turn.isLocalFree, isFalse);

      final tailscale = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '100.127.63.64',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: '100.66.164.14',
        remoteCandidateAddr: '100.127.63.64',
      );
      expect(tailscale.routeLabel, 'Tailscale');
      expect(tailscale.isLocalFree, isFalse);

      final tailscaleMappedWithPort = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '100.127.63.64:47820',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: '::ffff:100.66.164.14',
        remoteCandidateAddr: '100.127.63.64:47820',
      );
      expect(tailscaleMappedWithPort.routeLabel, 'Tailscale');
      expect(tailscaleMappedWithPort.isLocalFree, isFalse);

      final relayP2p = classifyTrafficRoute(
        isRelaySignaling: true,
        forceTurnRelay: false,
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: '192.168.1.10',
        remoteCandidateAddr: '192.168.1.20',
      );
      expect(relayP2p.routeLabel, 'P2P 直连');
      expect(relayP2p.isLocalFree, isFalse);

      final diffPrefixIpv6 = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '10.146.141.49',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: '240a:42ac:1:0::1',
        remoteCandidateAddr: '240a:42ac:1:1::2',
      );
      expect(diffPrefixIpv6.routeLabel, '公网直连');
      expect(diffPrefixIpv6.isLocalFree, isFalse);

      final relaySamePrefixIpv6 = classifyTrafficRoute(
        isRelaySignaling: true,
        forceTurnRelay: false,
        activeHostIp: '10.146.141.49',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: '240a:42ac:1::1',
        remoteCandidateAddr: '240a:42ac:1::2',
      );
      expect(relaySamePrefixIpv6.routeLabel, 'P2P 直连');
      expect(relaySamePrefixIpv6.isLocalFree, isFalse);

      final tailscaleIpv6 = classifyTrafficRoute(
        isRelaySignaling: false,
        forceTurnRelay: false,
        activeHostIp: '10.146.141.49',
        localCandidateType: 'host',
        remoteCandidateType: 'host',
        localCandidateAddr: 'fd7a:115c:a1e0::1',
        remoteCandidateAddr: 'fd7a:115c:a1e0::2',
      );
      expect(tailscaleIpv6.routeLabel, 'Tailscale');
      expect(tailscaleIpv6.isLocalFree, isFalse);
    });
  });
}

import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:airdesk_app/services/storage_service.dart';
import 'package:airdesk_app/services/traffic_meter.dart';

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

    test('preserves monotonic cumulative bytes across commitSegment and counter resets', () {
      var now = 1000;
      final meter = TrafficMeter(nowMs: () => now);
      meter.startSession(hostLabel: 'desk-ts', engineMode: 'mach', route: 'LAN');
      now = 2000;
      meter.updateCounters(1000000, 100000);
      expect(meter.rxBytes, 1000000);
      expect(meter.txBytes, 100000);
      expect(meter.rxBytesPerSec, closeTo(1000000, 1));

      // Live engine switch resets PeerConnection counters
      meter.commitSegment();
      now = 3000;
      meter.updateCounters(500000, 50000);
      expect(meter.rxBytes, 1500000);
      expect(meter.txBytes, 150000);

      // Unexpected ICE pair drop resets counter mid-segment
      now = 4000;
      meter.updateCounters(200000, 20000);
      expect(meter.rxBytes, 1700000);
      expect(meter.txBytes, 170000);
      expect(meter.rxBytesPerSec, 0);

      // Multi-candidate-pair jitter (pair-A -> pair-B -> pair-A) must not double-count
      meter.commitSegment();
      now = 5000;
      meter.updateCounters(100000, 10000, pairId: 'pair-A');
      now = 6000;
      meter.updateCounters(1000, 100, pairId: 'pair-B');
      now = 7000;
      meter.updateCounters(105000, 11000, pairId: 'pair-A');
      expect(meter.rxBytes, 1700000 + 105000 + 1000);
      expect(meter.txBytes, 170000 + 11000 + 100);

      final rec = meter.finishSession();
      expect(rec, isNotNull);
      expect(rec!.rxBytes, 1700000 + 105000 + 1000);
      expect(rec.txBytes, 170000 + 11000 + 100);
      expect(rec.hostLabel, 'desk-ts');
      expect(meter.active, false);
    });

    test('StorageService persists, aggregates, and clears traffic sessions', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();
      final empty = await storage.getTrafficStats();
      expect(empty.lifetimeTotalBytes, 0);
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
      final after = await storage.getTrafficStats();
      expect(after.lifetimeRxBytes, 10 * 1024 * 1024);
      expect(after.lifetimeTxBytes, 512 * 1024);
      expect(after.sessions.length, 1);
      expect(after.sessions.first.hostLabel, 'desk-ts');

      final cleared = await storage.clearTrafficStats();
      expect(cleared.lifetimeTotalBytes, 0);
      expect(cleared.sessions, isEmpty);
    });
  });
}

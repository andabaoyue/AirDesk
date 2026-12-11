import 'package:airdesk_app/models/airdesk_models.dart';
import 'package:airdesk_app/services/storage_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Direct-connection tokens used to be keyed on `ip:port` only, so reaching the
/// same machine over a different address (LAN vs Tailscale) lost the token and
/// demanded a fresh pairing code. These tests pin the hostId-scoped behaviour
/// that fixes it, including migration of tokens saved by older builds.
void main() {
  const hostId = 'm7yea4wu18zw';
  const lanIp = '192.168.0.172';
  const tsIp = '100.127.63.64';
  const port = 47820;
  const token = '9437b64f804b77d5fbea4b9a8b51ee7e';

  group('host-scoped direct tokens', () {
    test('unbound IP spoofing same hostId must NOT receive the token', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();

      await storage.saveTokenForHost(lanIp, port, token, hostId: hostId);

      // The original bound address resolves.
      expect(
        await storage.getTokenForHost(lanIp, port, hostId: hostId),
        token,
      );

      // An unverified/spoofed IP claiming the same hostId must be rejected by default.
      expect(
        await storage.getTokenForHost(tsIp, port, hostId: hostId),
        isNull,
        reason: 'an unbound IP claiming a known hostId must not harvest the token',
      );

      // Once that second address is explicitly bound (after PIN/password auth),
      // both addresses resolve cleanly.
      await storage.saveTokenForHost(tsIp, port, token, hostId: hostId);
      expect(
        await storage.getTokenForHost(tsIp, port, hostId: hostId),
        token,
      );

      // Without a hostId an unknown address still cannot resolve.
      expect(await storage.getTokenForHost('10.9.9.9', port), isNull);
    });

    test('save writes both the address key and the hostId key', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();

      await storage.saveTokenForHost(lanIp, port, token, hostId: hostId);

      expect(await storage.getTokenForKey('$lanIp:$port'), token);
      expect(
        await storage.getTokenForKey(StorageService.hostTokenKey(hostId)),
        token,
      );
    });

    test('legacy address-only token is migrated via SavedHostProfile', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();

      // Simulate an older build: token only under the old address key.
      await storage.saveTokenForKey('$lanIp:$port', token);

      // And a profile that remembers that address for this host.
      await storage.upsertHostProfile(
        const SavedHostProfile(
          hostId: hostId,
          hostLabel: 'QIHAIDENGZI',
          lastLanIp: lanIp,
          lastLanPort: port,
          lastUsedMs: 1,
        ),
      );

      // Bound profile address resolves and migrates forward.
      final found = await storage.getTokenForHost(lanIp, port, hostId: hostId);
      expect(found, token, reason: 'legacy token must be found on the bound profile address');

      // An unbound address must not receive the legacy token by default.
      expect(
        await storage.getTokenForHost(tsIp, port, hostId: hostId),
        isNull,
        reason: 'unbound address must not inherit token via self-reported hostId',
      );

      // And it must now be migrated to the host-scoped key.
      expect(
        await storage.getTokenForKey(StorageService.hostTokenKey(hostId)),
        token,
        reason: 'the legacy token should be migrated forward',
      );
    });

    test('remove clears both keys so a rejected token cannot come back', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();

      await storage.saveTokenForHost(lanIp, port, token, hostId: hostId);
      await storage.saveTokenForHost(tsIp, port, token, hostId: hostId);

      await storage.removeTokenForHost(tsIp, port, hostId: hostId);

      expect(await storage.getTokenForKey('$tsIp:$port'), isNull);
      expect(
        await storage.getTokenForKey(StorageService.hostTokenKey(hostId)),
        isNull,
        reason: 'leaving the host key behind would resurrect a rejected token',
      );
      // Nothing resolves any more.
      expect(await storage.getTokenForHost(lanIp, port, hostId: hostId), isNull);
      expect(await storage.getTokenForHost(tsIp, port, hostId: hostId), isNull);
    });

    test('address-only lookup still works for callers without a hostId', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();

      await storage.saveTokenForHost(lanIp, port, token);

      expect(await storage.getTokenForHost(lanIp, port), token);
    });

    test('host key namespace does not collide with relay keys', () {
      expect(StorageService.hostTokenKey(hostId), 'host:$hostId');
      expect(StorageService.hostTokenKey('  $hostId  '), 'host:$hostId');
      expect(
        StorageService.hostTokenKey(hostId).startsWith('relay'),
        isFalse,
      );
    });
  });
}

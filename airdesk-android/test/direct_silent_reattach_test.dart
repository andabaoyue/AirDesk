import 'package:airdesk_app/services/webrtc_session_service.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('direct/Tailscale silent WebSocket reattach', () {
    test('buildClientJoinPayload sets attachExisting for direct tokens with or without hostId', () {
      final withHostId = WebRtcSessionService.buildClientJoinPayload(
        deviceLabel: 'Xiaomi 13 (APK)',
        sessionToken: 'tok_direct_123',
        hostId: 'm7yea4wu18zw',
        attachExisting: true,
      );
      expect(withHostId['sessionToken'], 'tok_direct_123');
      expect(withHostId['hostId'], 'm7yea4wu18zw');
      expect(withHostId['attachExisting'], true);

      final withoutHostId = WebRtcSessionService.buildClientJoinPayload(
        deviceLabel: 'Xiaomi 13 (APK)',
        sessionToken: 'tok_direct_123',
        attachExisting: true,
      );
      expect(withoutHostId['sessionToken'], 'tok_direct_123');
      expect(withoutHostId.containsKey('hostId'), isFalse);
      expect(withoutHostId['attachExisting'], true);
    });

    test('shouldSkipRtcRebuildOnApproved only skips when reattached and PC is live', () {
      expect(
        WebRtcSessionService.shouldSkipRtcRebuildOnApproved(
          {'type': 'client:approved', 'reattached': true},
          hasLivePc: true,
        ),
        isTrue,
      );
      expect(
        WebRtcSessionService.shouldSkipRtcRebuildOnApproved(
          {'type': 'client:approved', 'reattached': false},
          hasLivePc: true,
        ),
        isFalse,
      );
      expect(
        WebRtcSessionService.shouldSkipRtcRebuildOnApproved(
          {'type': 'client:approved', 'reattached': true},
          hasLivePc: false,
        ),
        isFalse,
      );
    });
  });
}

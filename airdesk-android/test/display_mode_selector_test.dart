import 'package:airdesk_app/models/airdesk_models.dart';
import 'package:airdesk_app/services/display_mode_selector.dart';
import 'package:airdesk_app/widgets/stage/stage_display_confirm_banner.dart';
import 'package:airdesk_app/widgets/stage/stage_host_display_panel.dart';
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('pickPreferredRefreshRate', () {
    test('prefers 60Hz over 59Hz and 144Hz', () {
      final picked = pickPreferredRefreshRate(const [
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 144),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 59),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 60),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 30),
      ]);
      expect(picked?.refreshRate, 60);
    });

    test('accepts 59Hz over 144Hz when 60Hz absent', () {
      final picked = pickPreferredRefreshRate(const [
        HostDisplayMode(width: 1600, height: 900, refreshRate: 144),
        HostDisplayMode(width: 1600, height: 900, refreshRate: 59),
      ]);
      expect(picked?.refreshRate, 59);
    });
  });

  group('pickTouchFriendlyMode', () {
    test('16:9 priority: 1600x900 -> 1280x720 -> 1920x1080 with 60Hz pref', () {
      const modes = [
        HostDisplayMode(width: 2560, height: 1440, refreshRate: 144),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 60),
        HostDisplayMode(width: 1600, height: 900, refreshRate: 120),
        HostDisplayMode(width: 1600, height: 900, refreshRate: 60),
        HostDisplayMode(width: 1280, height: 720, refreshRate: 60),
      ];
      final picked = pickTouchFriendlyMode(
        modes: modes,
        currentMode: const HostDisplayMode(width: 2560, height: 1440, refreshRate: 144),
        hostScaleFactor: 1.0,
      );
      expect(picked?.width, 1600);
      expect(picked?.height, 900);
      expect(picked?.refreshRate, 60);
    });

    test('16:10 priority: 1440x900 -> 1280x800 -> 1920x1200', () {
      const modes = [
        HostDisplayMode(width: 2560, height: 1600, refreshRate: 120),
        HostDisplayMode(width: 1920, height: 1200, refreshRate: 60),
        HostDisplayMode(width: 1440, height: 900, refreshRate: 60),
        HostDisplayMode(width: 1280, height: 800, refreshRate: 60),
      ];
      final picked = pickTouchFriendlyMode(
        modes: modes,
        currentMode: const HostDisplayMode(width: 2560, height: 1600, refreshRate: 120),
        hostScaleFactor: 1.0,
      );
      expect(picked?.width, 1440);
      expect(picked?.height, 900);
      expect(picked?.refreshRate, 60);
    });

    test('high DPI (>= 1.5) skips 720p and selects 1080p when 900p unavailable', () {
      const modes = [
        HostDisplayMode(width: 2560, height: 1440, refreshRate: 144),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 60),
        HostDisplayMode(width: 1280, height: 720, refreshRate: 60),
      ];
      final normalDpi = pickTouchFriendlyMode(
        modes: modes,
        currentMode: const HostDisplayMode(width: 2560, height: 1440, refreshRate: 144),
        hostScaleFactor: 1.0,
      );
      expect(normalDpi?.width, 1280);
      expect(normalDpi?.height, 720);

      final highDpi = pickTouchFriendlyMode(
        modes: modes,
        currentMode: const HostDisplayMode(width: 2560, height: 1440, refreshRate: 144),
        hostScaleFactor: 1.75,
      );
      expect(highDpi?.width, 1920);
      expect(highDpi?.height, 1080);
    });
  });

  group('pickPhoneAspectMode', () {
    test('20:9 phone on 16:9 host falls back honestly to 1920x1080@60 with adaptive-fill notice', () {
      const modes = [
        HostDisplayMode(width: 2560, height: 1440, refreshRate: 144),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 144),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 60),
        HostDisplayMode(width: 1600, height: 900, refreshRate: 60),
      ];
      final notFull = pickPhoneAspectMode(
        modes: modes,
        phoneWidthPx: 2400,
        phoneHeightPx: 1080,
        scaleMode: ViewScaleMode.contain,
        fillRatio: 0.5,
      );
      expect(notFull.exactAspectMatch, false);
      expect(notFull.mode?.width, 1920);
      expect(notFull.mode?.height, 1080);
      expect(notFull.mode?.refreshRate, 60);
      expect(notFull.honestNotice, contains('20:9'));
      expect(notFull.honestNotice, contains('自适应铺满'));

      final alreadyFull = pickPhoneAspectMode(
        modes: modes,
        phoneWidthPx: 2400,
        phoneHeightPx: 1080,
        scaleMode: ViewScaleMode.adaptiveFill,
        fillRatio: 1.0,
      );
      expect(alreadyFull.exactAspectMatch, false);
      expect(alreadyFull.honestNotice, contains('当前已开启自适应铺满'));
    });

    test('exact aspect match caps at legible <=1080p', () {
      const modes = [
        HostDisplayMode(width: 3840, height: 2160, refreshRate: 60),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 60),
        HostDisplayMode(width: 1280, height: 720, refreshRate: 60),
      ];
      final res = pickPhoneAspectMode(
        modes: modes,
        phoneWidthPx: 1920,
        phoneHeightPx: 1080,
      );
      expect(res.exactAspectMatch, true);
      expect(res.mode?.width, 1920);
      expect(res.mode?.height, 1080);
      expect(res.honestNotice, isEmpty);
    });
  });

  group('groupDisplayModes', () {
    test('groups common modes with preferred Hz and always includes current & original', () {
      const unusualOrig = HostDisplayMode(width: 1366, height: 768, refreshRate: 60);
      const modes = [
        HostDisplayMode(width: 2560, height: 1440, refreshRate: 144),
        HostDisplayMode(width: 2560, height: 1440, refreshRate: 60),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 120),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 60),
        HostDisplayMode(width: 1600, height: 900, refreshRate: 60),
        unusualOrig,
      ];
      final grouped = groupDisplayModes(
        modes: modes,
        currentMode: const HostDisplayMode(width: 1600, height: 900, refreshRate: 60),
        originalMode: unusualOrig,
      );
      expect(grouped.allModes.length, 6);
      expect(grouped.allModes.first.width, 2560);
      expect(grouped.allModes.first.refreshRate, 144);
      expect(grouped.commonModes.any((m) => m.width == 1366 && m.height == 768), true);
      final fhdCommon = grouped.commonModes.firstWhere((m) => m.width == 1920);
      expect(fhdCommon.refreshRate, 60);
    });

    test('retains exact 144Hz currentMode & originalMode in commonModes alongside 60Hz', () {
      const native144 = HostDisplayMode(width: 2560, height: 1440, refreshRate: 144);
      const modes = [
        native144,
        HostDisplayMode(width: 2560, height: 1440, refreshRate: 60),
        HostDisplayMode(width: 1920, height: 1080, refreshRate: 60),
      ];
      final grouped = groupDisplayModes(
        modes: modes,
        currentMode: native144,
        originalMode: native144,
      );
      expect(grouped.commonModes.any((m) => m.sameMode(native144)), true);
      expect(
        grouped.commonModes.any((m) => m.width == 2560 && m.height == 1440 && m.refreshRate == 60),
        true,
      );
    });
  });

  group('DisplayConfirmClock', () {
    test('monotonic countdown is immune to cross-device clock skew', () {
      var elapsedMs = 0;
      final clock = DisplayConfirmClock(
        confirmRemainingMs: 15000,
        elapsedMsProvider: () => elapsedMs,
      );
      expect(clock.remainingSeconds, 15);
      expect(clock.isExpired, false);

      elapsedMs = 4200;
      expect(clock.remainingSeconds, 11);
      expect(clock.isExpired, false);

      elapsedMs = 15000;
      expect(clock.remainingSeconds, 0);
      expect(clock.isExpired, true);
    });
  });

  group('Models JSON parsing', () {
    test('HostDisplayModeState parses multi-monitor modifiedDevices cleanly', () {
      final st = HostDisplayModeState.fromJson({
        'status': 'pending_confirm',
        'deviceName': r'\\.\DISPLAY2',
        'confirmDeadlineMs': 999999,
        'confirmRemainingMs': 14200,
        'hasModifiedMode': true,
        'currentMode': {'width': 1280, 'height': 720, 'refreshRate': 60},
        'originalMode': {'width': 1920, 'height': 1080, 'refreshRate': 60},
        'modifiedDevices': [
          {
            'deviceName': r'\\.\DISPLAY1',
            'confirmed': true,
            'originalMode': {'width': 2560, 'height': 1440, 'refreshRate': 144},
            'currentMode': {'width': 1600, 'height': 900, 'refreshRate': 60},
          },
          {
            'deviceName': r'\\.\DISPLAY2',
            'confirmed': false,
            'originalMode': {'width': 1920, 'height': 1080, 'refreshRate': 60},
            'currentMode': {'width': 1280, 'height': 720, 'refreshRate': 60},
          },
        ],
      });
      expect(st.isPendingConfirm, true);
      expect(st.confirmRemainingMs, 14200);
      expect(st.modifiedDevices.length, 2);
      expect(st.isModifiedForDevice(r'\\.\DISPLAY1'), true);
      expect(st.originalModeForDevice(r'\\.\DISPLAY1')?.width, 2560);
    });
  });

  group('Widget tests', () {
    testWidgets('StageHostDisplayModePanel disables switching in read-only mode', (tester) async {
      var selectedCalled = false;
      const snap = HostDisplayModesSnapshot(
        ok: true,
        deviceName: r'\\.\DISPLAY1',
        current: HostDisplayMode(width: 2560, height: 1440, refreshRate: 144),
        modes: [
          HostDisplayMode(width: 2560, height: 1440, refreshRate: 144),
          HostDisplayMode(width: 1920, height: 1080, refreshRate: 60),
          HostDisplayMode(width: 1600, height: 900, refreshRate: 60),
        ],
      );

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StageHostDisplayModePanel(
              controlEnabled: false,
              displayLabel: '主屏',
              snapshot: snap,
              modeState: const HostDisplayModeState(),
              loading: false,
              scaleMode: ViewScaleMode.adaptiveFill,
              fillRatio: 1.0,
              onRefresh: () {},
              onSelectMode: (_) => selectedCalled = true,
              onRevert: (_) {},
              onOpenManualList: (_) {},
            ),
          ),
        ),
      );

      expect(find.text('仅观看模式，无法修改电脑分辨率'), findsOneWidget);
      await tester.tap(find.text('适合手机触控'));
      await tester.pump();
      expect(selectedCalled, false);
    });

    testWidgets('StageDisplayConfirmBanner invokes confirm & revert callbacks', (tester) async {
      var confirmed = false;
      var reverted = false;

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: StageDisplayConfirmBanner(
              state: const HostDisplayModeState(
                status: 'pending_confirm',
                deviceName: r'\\.\DISPLAY1',
                confirmRemainingMs: 15000,
                hasModifiedMode: true,
                currentMode: HostDisplayMode(width: 1600, height: 900, refreshRate: 60),
              ),
              onConfirm: () => confirmed = true,
              onRevert: () => reverted = true,
            ),
          ),
        ),
      );

      expect(find.textContaining('1600×900 @ 60Hz'), findsOneWidget);
      await tester.tap(find.textContaining('保留'));
      await tester.pump();
      expect(confirmed, true);

      await tester.tap(find.text('立即还原'));
      await tester.pump();
      expect(reverted, true);
    });
  });
}

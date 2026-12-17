// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:airdesk_app/models/airdesk_models.dart';
import 'package:airdesk_app/services/keyboard_remap.dart';
import 'package:airdesk_app/services/storage_service.dart';
import 'package:airdesk_app/services/tablet_layout.dart';
import 'package:airdesk_app/theme/airdesk_theme.dart';
import 'package:airdesk_app/widgets/home/engine_mode_slash_circle.dart';
import 'package:airdesk_app/widgets/home/home_settings_sheet.dart';

void main() {
  group('v0.27.0 AirDeskLayoutMetrics responsive breakpoints', () {
    test('phone compact, narrow split-screen, portrait tablet and landscape tablet', () {
      final phone = AirDeskLayoutMetrics.fromSize(const Size(360, 640));
      expect(phone.windowClass, AirDeskWindowClass.compact);
      expect(phone.isTabletDevice, false);
      expect(phone.useTwoPane, false);
      expect(phone.stageDrawerFloating, false);
      expect(phone.slashCircleDiameter, 220.0);

      final splitNarrow = AirDeskLayoutMetrics.fromSize(const Size(420, 800));
      expect(splitNarrow.useTwoPane, false);
      expect(splitNarrow.isSplitScreenNarrow, true);
      expect(splitNarrow.stageDrawerFloating, false);

      final portraitTablet = AirDeskLayoutMetrics.fromSize(const Size(768, 1024));
      expect(portraitTablet.isTabletDevice, true);
      expect(portraitTablet.useTwoPane, true);
      expect(portraitTablet.stageDrawerFloating, true);
      expect(portraitTablet.slashCircleDiameter, 248.0);

      final landscapeTablet = AirDeskLayoutMetrics.fromSize(const Size(1280, 800));
      expect(landscapeTablet.windowClass, AirDeskWindowClass.expanded);
      expect(landscapeTablet.isTabletDevice, true);
      expect(landscapeTablet.useTwoPane, true);
      expect(landscapeTablet.stageDrawerFloating, true);
      expect(landscapeTablet.stageDrawerWidth, 388.0);
      expect(landscapeTablet.slashCircleDiameter, 248.0);
    });
  });

  group('v0.27.0 KeyRemapMode & remapWebKeyCode', () {
    test('auto swaps Ctrl/Meta only when remoteHostPlatform is darwin', () {
      expect(
        remapWebKeyCode('ControlLeft', mode: KeyRemapMode.auto, remoteHostPlatform: 'darwin'),
        'MetaLeft',
      );
      expect(
        remapWebKeyCode('MetaRight', mode: KeyRemapMode.auto, remoteHostPlatform: 'darwin'),
        'ControlRight',
      );
      expect(
        remapWebKeyCode('ControlLeft', mode: KeyRemapMode.auto, remoteHostPlatform: 'win32'),
        'ControlLeft',
      );
      expect(
        remapWebKeyCode('ControlLeft', mode: KeyRemapMode.auto, remoteHostPlatform: ''),
        'ControlLeft',
      );
      expect(
        remapWebKeyCode('ControlLeft', mode: KeyRemapMode.off, remoteHostPlatform: 'darwin'),
        'ControlLeft',
      );
      expect(
        remapWebKeyCode('ControlLeft', mode: KeyRemapMode.swapCmdCtrl, remoteHostPlatform: 'win32'),
        'MetaLeft',
      );
      expect(
        remapWebKeyCode('KeyC', mode: KeyRemapMode.swapCmdCtrl, remoteHostPlatform: 'darwin'),
        'KeyC',
      );
    });
  });

  group('v0.27.0 MachConfig tablet default & storage preservation', () {
    test('tablet defaults to 60M only when no saved user config exists', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();

      final phoneDefault = await storage.getMachConfig(isTablet: false);
      expect(phoneDefault.maxBitrateKbps, 40000);
      expect(phoneDefault.startBitrateKbps, 15000);

      final tabletDefault = await storage.getMachConfig(isTablet: true);
      expect(tabletDefault.maxBitrateKbps, 60000);
      expect(tabletDefault.startBitrateKbps, 20000);

      // Saving a custom config must never be overwritten by tablet default
      await storage.setMachConfig(const MachConfig(maxBitrateKbps: 30000, startBitrateKbps: 12000));
      final saved = await storage.getMachConfig(isTablet: true);
      expect(saved.maxBitrateKbps, 30000);
      expect(saved.startBitrateKbps, 12000);
    });
  });

  group('v0.27.0 EngineModeSlashCircle 248dp & HomeSettingsPage tablet two-pane', () {
    test('hitTestSector preserves 56-degree geometry & 6dp dead-zone at 248dp', () {
      expect(EngineModeSlashCircle.hitTestSector(const Offset(124, 124), 248.0), isNull);
      expect(EngineModeSlashCircle.hitTestSector(const Offset(60, 60), 248.0), EngineMode.cruise);
      expect(EngineModeSlashCircle.hitTestSector(const Offset(188, 188), 248.0), EngineMode.mach);
    });

    Widget buildSettingsApp(StorageService storage, {required bool isTablet}) {
      return MaterialApp(
        theme: buildAirDeskLightTheme(),
        darkTheme: buildAirDeskDarkTheme(),
        themeMode: ThemeMode.dark,
        home: HomeSettingsPage(
          storage: storage,
          initialEngineMode: EngineMode.cruise,
          machConfig: MachConfig.defaultForDevice(isTablet: isTablet),
          machTrafficGuardEnabled: true,
          decoderCaps: const VideoDecoderCapabilities(hevcHw: true, av1Hw: false, h264Hw: true),
          selectedPreset: ScenePreset.officeClear,
          preferHevc: true,
          allowOverlayTun: true,
          localTailscaleIp: '100.64.0.2',
          overlayIps: const ['100.64.0.2'],
          relayUrl: '',
          customIceRaw: '',
          forceTurnRelay: false,
          batteryExempt: true,
          onSelectPreset: (_) {},
          onToggleHevc: (_) {},
          onToggleAllowOverlayTun: (_) {},
          onRefreshOverlay: () async =>
              (tailscaleIp: '100.64.0.2', overlayIps: const ['100.64.0.2']),
          onAddRemoteHost: () {},
          onSaveRelayDefaults: ({
            required relayUrl,
            required customIce,
            required forceTurn,
          }) async {},
          onRequestBatteryExempt: () async => true,
        ),
      );
    }

    testWidgets('HomeSettingsPage renders two-pane navigation at 1280x800 without duplicate circle',
        (tester) async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      await tester.pumpWidget(buildSettingsApp(storage, isTablet: true));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      // Only the left-rail EngineModeSlashCircle should render in two-pane mode
      expect(find.byType(EngineModeSlashCircle), findsOneWidget);

      await tester.tap(find.text('外设与外观'));
      await tester.pumpAndSettle();
      expect(find.text('外接键盘 Cmd ↔ Ctrl 映射'), findsOneWidget);

      await tester.tap(find.text('运行与关于'));
      await tester.pumpAndSettle();
      expect(find.text('v0.27.0'), findsOneWidget);
    });

    testWidgets('HomeSettingsPage falls back cleanly to single-pane at 420x800 split-screen',
        (tester) async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();
      tester.view.physicalSize = const Size(420, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      await tester.pumpWidget(buildSettingsApp(storage, isTablet: false));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);

      final scrollable = find.byType(Scrollable).first;
      await tester.scrollUntilVisible(
        find.text('外接键盘 Cmd ↔ Ctrl 映射'),
        300,
        scrollable: scrollable,
      );
      expect(find.text('外接键盘 Cmd ↔ Ctrl 映射'), findsOneWidget);

      await tester.scrollUntilVisible(
        find.text('v0.27.0'),
        300,
        scrollable: scrollable,
      );
      expect(find.text('v0.27.0'), findsOneWidget);
    });
  });
}

// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:airdesk_app/models/airdesk_models.dart';
import 'package:airdesk_app/pages/home_connect_page.dart';
import 'package:airdesk_app/services/discovery_service.dart';
import 'package:airdesk_app/services/storage_service.dart';
import 'package:airdesk_app/services/webrtc_session_service.dart';
import 'package:airdesk_app/theme/airdesk_theme.dart';
import 'package:airdesk_app/widgets/home/device_book_section.dart';
import 'package:airdesk_app/widgets/stage/stage_telemetry_hud.dart';

class _NoopDiscoveryService extends DiscoveryService {
  _NoopDiscoveryService(super.storage);

  @override
  Future<List<AirDeskHostInfo>> discoverHosts({
    Duration timeout = const Duration(milliseconds: 1400),
  }) async =>
      const [];

  @override
  Future<AirDeskHostInfo?> probeSingleHttpHost(
    String ip, {
    int port = DiscoveryService.defaultPort,
    Duration timeout = const Duration(milliseconds: 900),
  }) async =>
      null;
}

double _contrastRatio(Color fg, Color bg) {
  final l1 = fg.computeLuminance();
  final l2 = bg.computeLuminance();
  final lighter = l1 > l2 ? l1 : l2;
  final darker = l1 > l2 ? l2 : l1;
  return (lighter + 0.05) / (darker + 0.05);
}

void main() {
  test('AirDeskColors light and dark primary text meet WCAG AAA contrast (>= 7.0)', () {
    expect(
      _contrastRatio(AirDeskColors.dark.textPrimary, AirDeskColors.dark.surface),
      greaterThanOrEqualTo(7.0),
    );
    expect(
      _contrastRatio(AirDeskColors.light.textPrimary, AirDeskColors.light.surface),
      greaterThanOrEqualTo(7.0),
    );
    expect(parseAirDeskThemeMode('light'), ThemeMode.light);
    expect(parseAirDeskThemeMode('dark'), ThemeMode.dark);
    expect(parseAirDeskThemeMode('system'), ThemeMode.system);
    expect(parseAirDeskThemeMode('unknown'), ThemeMode.system);
    expect(serializeAirDeskThemeMode(ThemeMode.light), 'light');
    expect(serializeAirDeskThemeMode(ThemeMode.dark), 'dark');
    expect(serializeAirDeskThemeMode(ThemeMode.system), 'system');
  });

  testWidgets('BuildContext.adColors falls back safely inside bare MaterialApp', (tester) async {
    late AirDeskColors resolvedLight;
    late AirDeskColors resolvedDark;

    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData.light(),
        home: Builder(
          builder: (ctx) {
            resolvedLight = ctx.adColors;
            return const SizedBox.shrink();
          },
        ),
      ),
    );
    expect(resolvedLight.canvas, AirDeskColors.light.canvas);

    await tester.pumpWidget(
      MaterialApp(
        key: const ValueKey('bare-dark'),
        theme: ThemeData.dark(),
        home: Builder(
          builder: (ctx) {
            resolvedDark = ctx.adColors;
            return const SizedBox.shrink();
          },
        ),
      ),
    );
    expect(resolvedDark.canvas, AirDeskColors.dark.canvas);
  });

  testWidgets('DeviceBookSection connects on row tap and opens more sheet on trailing icon',
      (tester) async {
    SavedHostProfile? connected;
    final profile = SavedHostProfile(
      hostId: 'host-demo-1',
      hostLabel: '书房台式机',
      lastLanIp: '192.168.1.88',
      lastLanPort: 47820,
      lastUsedMs: 1700000000000,
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: buildAirDeskLightTheme(),
        home: Scaffold(
          body: Padding(
            padding: const EdgeInsets.all(16),
            child: DeviceBookSection(
              profiles: [profile],
              discoveredHosts: const [],
              relayProbeStatus: const {},
              profileHasToken: const {'host-demo-1': true},
              busy: false,
              scanning: false,
              onRefresh: () {},
              onConnect: (p) => connected = p,
              onDelete: (_) {},
              onEditMac: (_) {},
            ),
          ),
        ),
      ),
    );

    expect(find.text('我的电脑'), findsOneWidget);
    expect(find.text('书房台式机'), findsOneWidget);

    await tester.tap(find.text('书房台式机'));
    await tester.pump();
    expect(connected?.hostId, 'host-demo-1');

    await tester.tap(find.byIcon(Icons.more_horiz_rounded));
    await tester.pumpAndSettle();
    expect(find.text('连接这台电脑'), findsOneWidget);
    expect(find.text('查看连接信息'), findsOneWidget);
    expect(find.text('移出我的电脑'), findsOneWidget);
  });

  testWidgets('HomeConnectPage renders without overflow on 360x640 with 1.3x text scale',
      (tester) async {
    SharedPreferences.setMockInitialValues({});
    tester.view.physicalSize = const Size(360, 640);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final storage = StorageService();
    final discovery = _NoopDiscoveryService(storage);
    final session = WebRtcSessionService(storage);
    addTearDown(session.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: buildAirDeskLightTheme(),
        builder: (ctx, child) => MediaQuery(
          data: MediaQuery.of(ctx).copyWith(textScaler: const TextScaler.linear(1.3)),
          child: child!,
        ),
        home: HomeConnectPage(
          storage: storage,
          discovery: discovery,
          session: session,
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 200));

    expect(find.text('AirDesk'), findsOneWidget);
    expect(find.text('连接电脑'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('StageTelemetryHud toggles between compact pill and expanded detail on tap',
      (tester) async {
    SharedPreferences.setMockInitialValues({});
    final storage = StorageService();
    final session = WebRtcSessionService(storage);
    addTearDown(session.dispose);

    await tester.pumpWidget(
      MaterialApp(
        theme: buildAirDeskDarkTheme(),
        home: Scaffold(
          body: Center(
            child: StageTelemetryHud(session: session),
          ),
        ),
      ),
    );

    expect(find.textContaining('fps'), findsOneWidget);
    expect(find.textContaining('PC:'), findsNothing);

    await tester.tap(find.byType(StageTelemetryHud));
    await tester.pump();

    expect(find.textContaining('PC:'), findsOneWidget);
    expect(find.textContaining('手机:'), findsOneWidget);
  });
}

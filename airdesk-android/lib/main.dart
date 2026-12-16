// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'models/airdesk_models.dart';
import 'pages/home_connect_page.dart';
import 'services/discovery_service.dart';
import 'services/storage_service.dart';
import 'services/webrtc_session_service.dart';
import 'theme/airdesk_theme.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await WebRTC.initialize(
    options: {
      'zeroPlayoutDelay': true,
      'bypassVoiceProcessing': true,
      'androidAudioConfiguration': AndroidAudioConfiguration.media.toMap(),
      'networkIgnoreMask': ['adapterTypeVpn', 'adapterTypeLoopback'],
    },
  );
  runApp(const AirDeskApp());
}

class AirDeskApp extends StatefulWidget {
  const AirDeskApp({super.key});

  @override
  State<AirDeskApp> createState() => _AirDeskAppState();
}

class _AirDeskAppState extends State<AirDeskApp> {
  late final StorageService _storage;
  late final DiscoveryService _discovery;
  late final WebRtcSessionService _session;
  final ValueNotifier<ThemeMode> _themeMode = ValueNotifier<ThemeMode>(ThemeMode.system);
  final ValueNotifier<EngineMode> _engineMode = ValueNotifier<EngineMode>(EngineMode.cruise);

  @override
  void initState() {
    super.initState();
    _storage = StorageService();
    _discovery = DiscoveryService(_storage);
    _session = WebRtcSessionService(_storage);
    _session.addListener(_syncEngineModeFromSession);
    _loadInitialPreferences();
  }

  void _syncEngineModeFromSession() {
    if (_engineMode.value != _session.engineMode) {
      _engineMode.value = _session.engineMode;
    }
  }

  Future<void> _loadInitialPreferences() async {
    final raw = await _storage.getAppThemeMode();
    final savedEngine = await _storage.getEngineMode();
    await _session.refreshEnginePreferences();
    if (!mounted) return;
    _themeMode.value = parseAirDeskThemeMode(raw);
    _engineMode.value = savedEngine;
  }

  @override
  void dispose() {
    _session.removeListener(_syncEngineModeFromSession);
    _themeMode.dispose();
    _engineMode.dispose();
    _session.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<ThemeMode>(
      valueListenable: _themeMode,
      builder: (_, mode, _) {
        return ValueListenableBuilder<EngineMode>(
          valueListenable: _engineMode,
          builder: (_, engineMode, _) {
            return MaterialApp(
              title: 'AirDesk',
              debugShowCheckedModeBanner: false,
              theme: buildAirDeskLightTheme(engineMode: engineMode),
              darkTheme: buildAirDeskDarkTheme(engineMode: engineMode),
              themeMode: mode,
              home: HomeConnectPage(
                storage: _storage,
                discovery: _discovery,
                session: _session,
                themeModeNotifier: _themeMode,
                engineModeNotifier: _engineMode,
              ),
            );
          },
        );
      },
    );
  }
}

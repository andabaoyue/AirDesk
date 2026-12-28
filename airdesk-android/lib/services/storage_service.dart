import 'dart:convert';
import 'package:shared_preferences/shared_preferences.dart';
import '../models/airdesk_models.dart';
import 'traffic_meter.dart';

class RecentHostEntry {
  final String ip;
  final int port;
  final String hostname;
  final int lastUsedMs;

  const RecentHostEntry({
    required this.ip,
    required this.port,
    required this.hostname,
    required this.lastUsedMs,
  });

  Map<String, dynamic> toJson() => {
        'ip': ip,
        'port': port,
        'hostname': hostname,
        'lastUsedMs': lastUsedMs,
      };

  factory RecentHostEntry.fromJson(Map<String, dynamic> j) => RecentHostEntry(
        ip: (j['ip'] ?? '').toString(),
        port: (j['port'] as num?)?.toInt() ?? 47820,
        hostname: (j['hostname'] ?? '').toString(),
        lastUsedMs: (j['lastUsedMs'] as num?)?.toInt() ?? 0,
      );
}

class StorageService {
  static const _kTokensMap = 'airdesk_trusted_tokens_v1';
  static const _kRelayHostIdsMap = 'airdesk_relay_host_ids_v1';
  static const _kTrafficStatsJson = 'airdesk_traffic_stats_v1';
  static const _kRecentHosts = 'airdesk_recent_hosts_v1';
  static const _kRemoteHosts = 'airdesk_remote_hosts_v1';
  static const _kSavedHostProfiles = 'airdesk_saved_host_profiles_v1';
  static const _kAllowOverlayTun = 'airdesk_allow_overlay_tun_v1';
  static const _kRemoteRelayUrl = 'airdesk_remote_relay_url_v1';
  static const _kCustomIceUrl = 'airdesk_custom_ice_url_v1';
  static const _kForceTurnRelay = 'airdesk_force_turn_relay_v1';
  static const _kPreset = 'airdesk_scene_preset_v1';
  static const _kScaleMode = 'airdesk_scale_mode_v1';
  static const _kFillRatio = 'airdesk_fill_ratio_v1';
  static const _kInputMode = 'airdesk_input_mode_v1';
  static const _kJitterMs = 'airdesk_jitter_ms_v1';
  static const _kShowHud = 'airdesk_show_hud_v2';
  static const _kDeviceLabel = 'airdesk_device_label_v1';
  static const _kPreferHevc = 'airdesk_prefer_hevc_v1';
  static const _kCruiseCasLevel = 'airdesk_cruise_cas_level_v1';
  static const _kCruiseSmartHevc = 'airdesk_cruise_smart_hevc_v2';
  static const _kPointerCapture = 'airdesk_pointer_capture_v1';
  static const _kAutoClipboard = 'airdesk_auto_clipboard_v1';
  static const _kTouchpadSplitLayout = 'airdesk_touchpad_split_v1';
  static const _kTouchpadLeftHanded = 'airdesk_touchpad_left_handed_v1';
  static const _kShowShortcutBar = 'airdesk_show_shortcut_bar_v1';
  static const _kShortcutBarItems = 'airdesk_shortcut_bar_items_v1';
  static const _kStreamOrientation = 'airdesk_stream_orientation_v1';
  static const _kAppThemeMode = 'app_theme_mode';
  static const _kEngineMode = 'engine_mode';
  static const _kMachConfigJson = 'mach_config_json';
  static const _kMachTrafficGuardEnabled = 'mach_traffic_guard_enabled';
  static const _kMobileAgentMode = 'airdesk_mobile_agent_mode_v1';
  static const _kMobileAgentAutoDowngradeFull =
      'airdesk_mobile_agent_auto_downgrade_full_v1';
  static const _kMobileAgentAuditJson = 'airdesk_mobile_agent_audit_v1';

  Future<Map<String, String>> _getTokensMap() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_kTokensMap);
    if (raw == null || raw.isEmpty) return {};
    try {
      final decoded = jsonDecode(raw) as Map<String, dynamic>;
      return decoded.map((k, v) => MapEntry(k, v.toString()));
    } catch (_) {
      return {};
    }
  }

  Future<String?> getTokenForKey(String key) async {
    final map = await _getTokensMap();
    return map[key];
  }

  Future<void> saveTokenForKey(String key, String token) async {
    final prefs = await SharedPreferences.getInstance();
    final map = await _getTokensMap();
    map[key] = token;
    await prefs.setString(_kTokensMap, jsonEncode(map));
  }

  Future<void> removeTokenForKey(String key) async {
    final prefs = await SharedPreferences.getInstance();
    final map = await _getTokensMap();
    map.remove(key);
    await prefs.setString(_kTokensMap, jsonEncode(map));
  }

  Future<String?> getTokenForRelay(String baseKey, {String? hostId}) async {
    final cleanHostId = hostId?.trim() ?? '';
    final tokensMap = await _getTokensMap();
    if (cleanHostId.isNotEmpty) {
      final scoped = tokensMap['$baseKey:$cleanHostId'];
      if (scoped != null && scoped.isNotEmpty) return scoped;
    }
    final legacy = tokensMap[baseKey];
    if (legacy == null || legacy.isEmpty) return null;
    if (cleanHostId.isEmpty) return legacy;
    final savedLegacyHostId = await getHostIdForKey(baseKey);
    if (savedLegacyHostId != null &&
        savedLegacyHostId.isNotEmpty &&
        savedLegacyHostId == cleanHostId) {
      return legacy;
    }
    return null;
  }

  Future<void> removeTokenForRelay(String baseKey, {String? hostId}) async {
    final cleanHostId = hostId?.trim() ?? '';
    final prefs = await SharedPreferences.getInstance();
    final tokensMap = await _getTokensMap();
    var changed = false;
    if (cleanHostId.isNotEmpty && tokensMap.remove('$baseKey:$cleanHostId') != null) {
      changed = true;
    }
    if (cleanHostId.isEmpty) {
      if (tokensMap.remove(baseKey) != null) changed = true;
    } else {
      final savedLegacyHostId = await getHostIdForKey(baseKey);
      if (savedLegacyHostId != null &&
          savedLegacyHostId.isNotEmpty &&
          savedLegacyHostId == cleanHostId) {
        if (tokensMap.remove(baseKey) != null) changed = true;
      }
    }
    if (changed) {
      await prefs.setString(_kTokensMap, jsonEncode(tokensMap));
    }
  }

  /// Key for a direct-connection token scoped to the host's stable identity.
  ///
  /// Direct connections used to key tokens on `ip:port` alone, so moving
  /// between LAN and Tailscale (a different address for the same machine) lost
  /// the token and forced a fresh pairing code. The `host:` prefix keeps this
  /// namespace disjoint from relay keys (`relay:...:<hostId>`).
  static String hostTokenKey(String hostId) => 'host:${hostId.trim()}';

  /// Look up a direct-connection token, requiring endpoint binding by default
  /// so an unverified LAN host spoofing another machine's [hostId] via
  /// `/api/discover` cannot harvest a 7-day trusted token.
  ///
  /// Resolution order:
  ///   1. Check whether `ip:port` is already bound (direct key exists or a saved
  ///      profile for [hostId] records this exact `lastLanIp:lastLanPort`).
  ///   2. `host:<hostId>` only when bound (or [allowUnboundHostId] is true, or
  ///      no IP was supplied).
  ///   3. Legacy `<ip>:<port>`, backfilled into `host:<hostId>` on a hit.
  Future<String?> getTokenForHost(
    String ip,
    int port, {
    String? hostId,
    bool allowUnboundHostId = false,
  }) async {
    final cleanIp = ip.trim();
    final cleanHostId = hostId?.trim() ?? '';
    final tokensMap = await _getTokensMap();
    final directKey = cleanIp.isNotEmpty ? '$cleanIp:$port' : '';
    final direct = directKey.isNotEmpty ? tokensMap[directKey] : null;
    final hasDirectKey = direct != null && direct.isNotEmpty;

    var isBoundToProfile = false;
    if (cleanHostId.isNotEmpty && cleanIp.isNotEmpty && !hasDirectKey) {
      final profiles = await getSavedHostProfiles();
      for (final p in profiles) {
        if (p.hostId != cleanHostId) continue;
        final savedPort = p.lastLanPort > 0 ? p.lastLanPort : 47820;
        if (p.lastLanIp.trim() == cleanIp && savedPort == port) {
          isBoundToProfile = true;
          break;
        }
      }
    }

    final endpointAllowed =
        allowUnboundHostId || cleanIp.isEmpty || hasDirectKey || isBoundToProfile;

    if (cleanHostId.isNotEmpty && endpointAllowed) {
      final scoped = tokensMap[hostTokenKey(cleanHostId)];
      if (scoped != null && scoped.isNotEmpty) return scoped;
    }

    if (direct != null && direct.isNotEmpty) {
      if (cleanHostId.isNotEmpty) {
        // Backfill so the next connection on a bound endpoint hits host:<id>.
        await saveTokenForKey(hostTokenKey(cleanHostId), direct);
      }
      return direct;
    }

    if (cleanHostId.isNotEmpty && (allowUnboundHostId || isBoundToProfile)) {
      final profiles = await getSavedHostProfiles();
      for (final p in profiles) {
        if (p.hostId != cleanHostId) continue;
        final lastIp = p.lastLanIp.trim();
        if (lastIp.isEmpty || p.lastLanPort <= 0) continue;
        final legacy = tokensMap['$lastIp:${p.lastLanPort}'];
        if (legacy != null && legacy.isNotEmpty) {
          await saveTokenForKey(hostTokenKey(cleanHostId), legacy);
          return legacy;
        }
      }
    }
    return null;
  }

  /// Persist a direct-connection token under both the address and the hostId.
  ///
  /// Writing both keeps older builds (address-only) working while letting this
  /// build survive an address change.
  Future<void> saveTokenForHost(
    String ip,
    int port,
    String token, {
    String? hostId,
  }) async {
    await saveTokenForKey('$ip:$port', token);
    final cleanHostId = hostId?.trim() ?? '';
    if (cleanHostId.isNotEmpty) {
      await saveTokenForKey(hostTokenKey(cleanHostId), token);
    }
  }

  /// Drop a direct-connection token from every key it could live under.
  ///
  /// Both keys must go: leaving `host:<hostId>` behind would resurrect a token
  /// the host has already rejected, producing a connect/fail loop. Because
  /// saveTokenForHost() also writes per-address keys, every address key holding
  /// this exact token is removed too - otherwise the token survives under the
  /// previous address and the next lookup finds it again.
  Future<void> removeTokenForHost(String ip, int port, {String? hostId}) async {
    final cleanHostId = hostId?.trim() ?? '';
    final prefs = await SharedPreferences.getInstance();
    final tokensMap = await _getTokensMap();
    var changed = false;

    final hostKey = cleanHostId.isEmpty ? null : hostTokenKey(cleanHostId);
    // The token we are about to forget, used to find sibling address keys.
    final doomed = tokensMap[hostKey] ?? tokensMap['$ip:$port'];

    if (tokensMap.remove('$ip:$port') != null) changed = true;
    if (hostKey != null && tokensMap.remove(hostKey) != null) changed = true;

    if (doomed != null && doomed.isNotEmpty) {
      for (final key in tokensMap.keys.toList()) {
        if (tokensMap[key] == doomed) {
          tokensMap.remove(key);
          changed = true;
        }
      }
    }

    if (changed) {
      await prefs.setString(_kTokensMap, jsonEncode(tokensMap));
    }
  }

  Future<Map<String, String>> _getHostIdsMap() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_kRelayHostIdsMap);
    if (raw == null || raw.isEmpty) return {};
    try {
      final decoded = jsonDecode(raw) as Map<String, dynamic>;
      return decoded.map((k, v) => MapEntry(k, v.toString()));
    } catch (_) {
      return {};
    }
  }

  Future<String?> getHostIdForKey(String key) async {
    final map = await _getHostIdsMap();
    final val = map[key]?.trim();
    return (val != null && val.isNotEmpty) ? val : null;
  }

  Future<void> saveHostIdForKey(String key, String hostId) async {
    final clean = hostId.trim();
    if (clean.isEmpty) return;
    final prefs = await SharedPreferences.getInstance();
    final map = await _getHostIdsMap();
    map[key] = clean;
    await prefs.setString(_kRelayHostIdsMap, jsonEncode(map));
  }

  Future<void> removeHostIdForKey(String key) async {
    final prefs = await SharedPreferences.getInstance();
    final map = await _getHostIdsMap();
    map.remove(key);
    await prefs.setString(_kRelayHostIdsMap, jsonEncode(map));
  }

  Future<List<RecentHostEntry>> getRecentHosts() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_kRecentHosts);
    if (raw == null || raw.isEmpty) return [];
    try {
      final arr = jsonDecode(raw) as List<dynamic>;
      return arr
          .whereType<Map<String, dynamic>>()
          .map(RecentHostEntry.fromJson)
          .where((e) => e.ip.isNotEmpty)
          .toList()
        ..sort((a, b) => b.lastUsedMs.compareTo(a.lastUsedMs));
    } catch (_) {
      return [];
    }
  }

  Future<void> saveRecentHost(String ip, int port, String hostname) async {
    final prefs = await SharedPreferences.getInstance();
    final current = await getRecentHosts();
    current.removeWhere((e) => e.ip == ip && e.port == port);
    current.insert(
      0,
      RecentHostEntry(
        ip: ip,
        port: port,
        hostname: hostname,
        lastUsedMs: DateTime.now().millisecondsSinceEpoch,
      ),
    );
    if (current.length > 6) current.removeRange(6, current.length);
    await prefs.setString(
      _kRecentHosts,
      jsonEncode(current.map((e) => e.toJson()).toList()),
    );
  }

  Future<ScenePreset> getScenePreset() async {
    final prefs = await SharedPreferences.getInstance();
    return ScenePreset.fromId(prefs.getString(_kPreset));
  }

  Future<void> setScenePreset(ScenePreset preset) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kPreset, preset.id);
  }

  Future<ViewScaleMode> getViewScaleMode() async {
    final prefs = await SharedPreferences.getInstance();
    return ViewScaleMode.fromId(prefs.getString(_kScaleMode));
  }

  Future<void> setViewScaleMode(ViewScaleMode mode) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kScaleMode, mode.id);
  }

  Future<double> getFillRatio() async {
    final prefs = await SharedPreferences.getInstance();
    final val = prefs.getDouble(_kFillRatio);
    return (val ?? 1.0).clamp(0.0, 1.0);
  }

  Future<void> setFillRatio(double ratio) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setDouble(_kFillRatio, ratio.clamp(0.0, 1.0));
  }

  Future<InputControlMode> getInputControlMode() async {
    final prefs = await SharedPreferences.getInstance();
    return InputControlMode.fromId(prefs.getString(_kInputMode));
  }

  Future<void> setInputControlMode(InputControlMode mode) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kInputMode, mode.id);
  }

  Future<int> getJitterMs() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getInt(_kJitterMs) ?? 0;
  }

  Future<void> setJitterMs(int ms) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setInt(_kJitterMs, ms);
  }

  Future<bool> getShowHud() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kShowHud) ?? false;
  }

  Future<void> setShowHud(bool show) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kShowHud, show);
  }

  Future<bool> getTouchpadSplitLayout() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kTouchpadSplitLayout) ?? true;
  }

  Future<void> setTouchpadSplitLayout(bool enabled) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kTouchpadSplitLayout, enabled);
  }

  Future<bool> getTouchpadLeftHanded() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kTouchpadLeftHanded) ?? false;
  }

  Future<void> setTouchpadLeftHanded(bool leftHanded) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kTouchpadLeftHanded, leftHanded);
  }

  Future<bool> getShowShortcutBar() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kShowShortcutBar) ?? true;
  }

  Future<void> setShowShortcutBar(bool show) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kShowShortcutBar, show);
  }

  Future<String?> getShortcutBarItemsJson() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_kShortcutBarItems);
  }

  Future<void> setShortcutBarItemsJson(String rawJson) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kShortcutBarItems, rawJson);
  }

  Future<String> getStreamOrientation() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = (prefs.getString(_kStreamOrientation) ?? 'landscape').trim().toLowerCase();
    if (raw == 'portrait' || raw == 'landscape' || raw == 'auto') return raw;
    return 'landscape';
  }

  Future<void> setStreamOrientation(String orientation) async {
    final prefs = await SharedPreferences.getInstance();
    final norm = orientation.trim().toLowerCase();
    final safe = (norm == 'portrait' || norm == 'landscape' || norm == 'auto') ? norm : 'landscape';
    await prefs.setString(_kStreamOrientation, safe);
  }

  Future<String> getDeviceLabel(String defaultLabel) async {
    final prefs = await SharedPreferences.getInstance();
    final val = prefs.getString(_kDeviceLabel);
    if (val != null && val.trim().isNotEmpty) return val.trim();
    return defaultLabel;
  }

  Future<void> setDeviceLabel(String label) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kDeviceLabel, label.trim());
  }

  Future<List<SavedRemoteHost>> getRemoteHosts() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_kRemoteHosts);
    if (raw == null || raw.isEmpty) return [];
    try {
      final arr = jsonDecode(raw) as List<dynamic>;
      return arr
          .whereType<Map<String, dynamic>>()
          .map(SavedRemoteHost.fromJson)
          .where((e) => e.ip.isNotEmpty)
          .toList()
        ..sort((a, b) => b.lastUsedMs.compareTo(a.lastUsedMs));
    } catch (_) {
      return [];
    }
  }

  Future<void> saveRemoteHost(SavedRemoteHost entry) async {
    final prefs = await SharedPreferences.getInstance();
    final current = await getRemoteHosts();
    current.removeWhere((e) => e.ip == entry.ip && e.port == entry.port);
    current.insert(0, entry);
    if (current.length > 12) current.removeRange(12, current.length);
    await prefs.setString(
      _kRemoteHosts,
      jsonEncode(current.map((e) => e.toJson()).toList()),
    );
  }

  Future<void> removeRemoteHost(String ip, int port) async {
    final prefs = await SharedPreferences.getInstance();
    final current = await getRemoteHosts();
    current.removeWhere((e) => e.ip == ip && e.port == port);
    await prefs.setString(
      _kRemoteHosts,
      jsonEncode(current.map((e) => e.toJson()).toList()),
    );
  }

  Future<bool> getAllowOverlayTun() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kAllowOverlayTun) ?? false;
  }

  Future<void> setAllowOverlayTun(bool allow) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kAllowOverlayTun, allow);
  }

  Future<String> getRemoteRelayUrl() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_kRemoteRelayUrl) ?? '';
  }

  Future<void> setRemoteRelayUrl(String url) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kRemoteRelayUrl, url.trim());
  }

  Future<String> getCustomIceUrl() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_kCustomIceUrl) ?? '';
  }

  Future<void> setCustomIceUrl(String url) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kCustomIceUrl, url.trim());
  }

  Future<bool> getForceTurnRelay() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kForceTurnRelay) ?? false;
  }

  Future<void> setForceTurnRelay(bool force) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kForceTurnRelay, force);
  }

  Future<bool> getPreferHevc() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kPreferHevc) ?? false;
  }

  Future<void> setPreferHevc(bool prefer) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kPreferHevc, prefer);
  }

  Future<String> getCruiseCasLevelWire() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_kCruiseCasLevel) ?? 'off';
  }

  Future<void> setCruiseCasLevelWire(String wireValue) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kCruiseCasLevel, wireValue);
  }

  Future<bool> getCruiseSmartHevcEnabled() async {
    final prefs = await SharedPreferences.getInstance();
    if (prefs.containsKey(_kCruiseSmartHevc)) {
      return prefs.getBool(_kCruiseSmartHevc) ?? false;
    }
    return false;
  }

  Future<void> setCruiseSmartHevcEnabled(bool enabled) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kCruiseSmartHevc, enabled);
    await prefs.setBool(_kPreferHevc, enabled);
  }

  Future<bool> getPointerCaptureEnabled() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kPointerCapture) ?? false;
  }

  Future<void> setPointerCaptureEnabled(bool enabled) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kPointerCapture, enabled);
  }

  Future<bool> getAutoSyncClipboard() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kAutoClipboard) ?? false;
  }

  Future<void> setAutoSyncClipboard(bool enabled) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kAutoClipboard, enabled);
  }

  Future<List<SavedHostProfile>> getSavedHostProfiles() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_kSavedHostProfiles);
    if (raw == null || raw.isEmpty) return [];
    try {
      final arr = jsonDecode(raw) as List<dynamic>;
      return arr
          .whereType<Map<String, dynamic>>()
          .map(SavedHostProfile.fromJson)
          .where((e) => e.hostId.isNotEmpty)
          .toList()
        ..sort((a, b) => b.lastUsedMs.compareTo(a.lastUsedMs));
    } catch (_) {
      return [];
    }
  }

  Future<void> upsertHostProfile(
    SavedHostProfile incoming, {
    bool allowClearMac = false,
  }) async {
    final cleanId = incoming.hostId.trim();
    if (cleanId.isEmpty) return;
    final prefs = await SharedPreferences.getInstance();
    final current = await getSavedHostProfiles();
    final idx = current.indexWhere((e) => e.hostId == cleanId);
    var merged = idx >= 0 ? current[idx].mergeWith(incoming) : incoming;
    if (allowClearMac && incoming.macAddress.isEmpty) {
      merged = merged.copyWith(macAddress: '');
    }
    if (idx >= 0) {
      current.removeAt(idx);
    }
    current.insert(0, merged);
    current.sort((a, b) => b.lastUsedMs.compareTo(a.lastUsedMs));
    if (current.length > 20) current.removeRange(20, current.length);
    await prefs.setString(
      _kSavedHostProfiles,
      jsonEncode(current.map((e) => e.toJson()).toList()),
    );
  }

  Future<void> removeHostProfile(String hostId) async {
    final cleanId = hostId.trim();
    if (cleanId.isEmpty) return;
    final prefs = await SharedPreferences.getInstance();
    final current = await getSavedHostProfiles();
    current.removeWhere((e) => e.hostId == cleanId);
    await prefs.setString(
      _kSavedHostProfiles,
      jsonEncode(current.map((e) => e.toJson()).toList()),
    );
  }

  Future<String> getAppThemeMode() async {
    final prefs = await SharedPreferences.getInstance();
    return switch (prefs.getString(_kAppThemeMode)) {
      'light' => 'light',
      'dark' => 'dark',
      _ => 'system',
    };
  }

  Future<void> setAppThemeMode(String mode) async {
    final prefs = await SharedPreferences.getInstance();
    final normalized = (mode == 'light' || mode == 'dark') ? mode : 'system';
    await prefs.setString(_kAppThemeMode, normalized);
  }

  Future<EngineMode> getEngineMode() async {
    final prefs = await SharedPreferences.getInstance();
    return parseEngineMode(prefs.getString(_kEngineMode));
  }

  Future<void> setEngineMode(EngineMode mode) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kEngineMode, serializeEngineMode(mode));
  }

  static const String _kKeyRemapMode = 'airdesk_key_remap_mode_v1';

  Future<MachConfig> getMachConfig({bool isTablet = false}) async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_kMachConfigJson);
    if (raw == null || raw.isEmpty) {
      return MachConfig.defaultForDevice(isTablet: isTablet);
    }
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map<String, dynamic>) {
        return MachConfig.fromJson(decoded);
      }
      if (decoded is Map) {
        return MachConfig.fromJson(Map<String, dynamic>.from(decoded));
      }
    } catch (_) {}
    return MachConfig.defaultForDevice(isTablet: isTablet);
  }

  Future<void> setMachConfig(MachConfig config) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kMachConfigJson, jsonEncode(config.toJson()));
  }

  Future<String> getKeyRemapMode() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_kKeyRemapMode);
    if (raw == 'off') return 'off';
    if (raw == 'swap_cmd_ctrl') return 'swap_cmd_ctrl';
    return 'auto';
  }

  Future<void> setKeyRemapMode(String mode) async {
    final prefs = await SharedPreferences.getInstance();
    final normalized = (mode == 'off' || mode == 'swap_cmd_ctrl') ? mode : 'auto';
    await prefs.setString(_kKeyRemapMode, normalized);
  }

  Future<bool> getMachTrafficGuardEnabled() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kMachTrafficGuardEnabled) ?? true;
  }

  Future<void> setMachTrafficGuardEnabled(bool enabled) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kMachTrafficGuardEnabled, enabled);
  }

  Future<TrafficStatsStoreData> getTrafficStats() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_kTrafficStatsJson);
    if (raw == null || raw.isEmpty) return const TrafficStatsStoreData();
    try {
      return TrafficStatsStoreData.fromJson(jsonDecode(raw));
    } catch (_) {
      return const TrafficStatsStoreData();
    }
  }

  Future<TrafficStatsStoreData> recordTrafficSession(TrafficSessionRecord entry) async {
    if (entry.totalBytes <= 0) return getTrafficStats();
    final cur = await getTrafficStats();
    final nextSessions = <TrafficSessionRecord>[entry, ...cur.sessions];
    if (nextSessions.length > 100) {
      nextSessions.removeRange(100, nextSessions.length);
    }
    final next = TrafficStatsStoreData(
      lifetimeRxBytes: cur.lifetimeRxBytes + entry.rxBytes,
      lifetimeTxBytes: cur.lifetimeTxBytes + entry.txBytes,
      lifetimeWanRxBytes: cur.lifetimeWanRxBytes + entry.wanRxBytes,
      lifetimeWanTxBytes: cur.lifetimeWanTxBytes + entry.wanTxBytes,
      lifetimeLocalRxBytes: cur.lifetimeLocalRxBytes + entry.localRxBytes,
      lifetimeLocalTxBytes: cur.lifetimeLocalTxBytes + entry.localTxBytes,
      sessions: nextSessions,
    );
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kTrafficStatsJson, jsonEncode(next.toJson()));
    return next;
  }

  Future<TrafficStatsStoreData> clearTrafficStats() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_kTrafficStatsJson);
    return const TrafficStatsStoreData();
  }

  Future<String> getMobileAgentMode() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = (prefs.getString(_kMobileAgentMode) ?? 'off').trim().toLowerCase();
    if (raw == 'readonly' || raw == 'confirm' || raw == 'full') return raw;
    return 'off';
  }

  Future<void> setMobileAgentMode(String mode) async {
    final prefs = await SharedPreferences.getInstance();
    final norm = mode.trim().toLowerCase();
    final safe =
        (norm == 'readonly' || norm == 'confirm' || norm == 'full') ? norm : 'off';
    await prefs.setString(_kMobileAgentMode, safe);
  }

  Future<bool> getMobileAgentAutoDowngradeFull() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_kMobileAgentAutoDowngradeFull) ?? true;
  }

  Future<void> setMobileAgentAutoDowngradeFull(bool enabled) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_kMobileAgentAutoDowngradeFull, enabled);
  }

  Future<String?> getMobileAgentAuditJson() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_kMobileAgentAuditJson);
  }

  Future<void> setMobileAgentAuditJson(String rawJson) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_kMobileAgentAuditJson, rawJson);
  }
}

class SavedRemoteHost {
  final String label;
  final String ip;
  final int port;
  final int lastUsedMs;

  const SavedRemoteHost({
    required this.label,
    required this.ip,
    this.port = 47820,
    required this.lastUsedMs,
  });

  Map<String, dynamic> toJson() => {
        'label': label,
        'ip': ip,
        'port': port,
        'lastUsedMs': lastUsedMs,
      };

  factory SavedRemoteHost.fromJson(Map<String, dynamic> j) => SavedRemoteHost(
        label: (j['label'] ?? '').toString(),
        ip: (j['ip'] ?? '').toString(),
        port: (j['port'] as num?)?.toInt() ?? 47820,
        lastUsedMs: (j['lastUsedMs'] as num?)?.toInt() ?? 0,
      );
}

class AirDeskHostInfo {
  final String hostId;
  final String hostname;
  final String ip;
  final int port;
  final String version;
  final List<String> allAddresses;
  final bool hasTrustedToken;
  final bool isUsb;

  const AirDeskHostInfo({
    this.hostId = '',
    required this.hostname,
    required this.ip,
    this.port = 47820,
    this.version = '',
    this.allAddresses = const [],
    this.hasTrustedToken = false,
    this.isUsb = false,
  });

  String get httpBaseUrl => 'http://$ip:$port';
  String get wsUrl => 'ws://$ip:$port/ws/signaling';
  String get hostKey => hostId.isNotEmpty ? hostId : '$hostname@$ip:$port';
}

class RelayHostProbeStatus {
  final bool online;
  final bool busy;

  const RelayHostProbeStatus({
    required this.online,
    this.busy = false,
  });

  factory RelayHostProbeStatus.fromJson(Map<String, dynamic> j) => RelayHostProbeStatus(
        online: j['online'] == true,
        busy: j['busy'] == true,
      );
}

enum SmartRouteChannel { usb, lan, relay, offline }

String sanitizeMacAddress(String? raw) {
  if (raw == null) return '';
  final trimmed = raw.trim().replaceAll('-', ':');
  if (!RegExp(r'^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$').hasMatch(trimmed)) {
    return '';
  }
  final upper = trimmed.toUpperCase();
  if (upper == '00:00:00:00:00:00' || upper == 'FF:FF:FF:FF:FF:FF') {
    return '';
  }
  return upper;
}

class SavedHostProfile {
  final String hostId;
  final String hostLabel;
  final String relayUrl;
  final String lastLanIp;
  final int lastLanPort;
  final String customIceRaw;
  final int lastUsedMs;
  final bool preferLanFirst;
  final String macAddress;

  const SavedHostProfile({
    required this.hostId,
    required this.hostLabel,
    this.relayUrl = '',
    this.lastLanIp = '',
    this.lastLanPort = 47820,
    this.customIceRaw = '',
    required this.lastUsedMs,
    this.preferLanFirst = true,
    this.macAddress = '',
  });

  SavedHostProfile copyWith({
    String? hostLabel,
    String? relayUrl,
    String? lastLanIp,
    int? lastLanPort,
    String? customIceRaw,
    int? lastUsedMs,
    bool? preferLanFirst,
    String? macAddress,
  }) {
    return SavedHostProfile(
      hostId: hostId,
      hostLabel: hostLabel ?? this.hostLabel,
      relayUrl: relayUrl ?? this.relayUrl,
      lastLanIp: lastLanIp ?? this.lastLanIp,
      lastLanPort: lastLanPort ?? this.lastLanPort,
      customIceRaw: customIceRaw ?? this.customIceRaw,
      lastUsedMs: lastUsedMs ?? this.lastUsedMs,
      preferLanFirst: preferLanFirst ?? this.preferLanFirst,
      macAddress: macAddress ?? this.macAddress,
    );
  }

  SavedHostProfile mergeWith(SavedHostProfile incoming) {
    final nextLabel = incoming.hostLabel.trim().isNotEmpty ? incoming.hostLabel.trim() : hostLabel;
    final nextRelay = incoming.relayUrl.trim().isNotEmpty ? incoming.relayUrl.trim() : relayUrl;
    final nextLanIp = incoming.lastLanIp.trim().isNotEmpty ? incoming.lastLanIp.trim() : lastLanIp;
    final nextLanPort =
        incoming.lastLanIp.trim().isNotEmpty && incoming.lastLanPort > 0
            ? incoming.lastLanPort
            : lastLanPort;
    final nextCustomIce =
        incoming.customIceRaw.trim().isNotEmpty ? incoming.customIceRaw.trim() : customIceRaw;
    final nextLastUsedMs = incoming.lastUsedMs > lastUsedMs ? incoming.lastUsedMs : lastUsedMs;
    final incomingMac = sanitizeMacAddress(incoming.macAddress);
    final nextMac = incomingMac.isNotEmpty ? incomingMac : sanitizeMacAddress(macAddress);
    return SavedHostProfile(
      hostId: hostId.isNotEmpty ? hostId : incoming.hostId,
      hostLabel: nextLabel,
      relayUrl: nextRelay,
      lastLanIp: nextLanIp,
      lastLanPort: nextLanPort,
      customIceRaw: nextCustomIce,
      lastUsedMs: nextLastUsedMs,
      preferLanFirst: incoming.preferLanFirst,
      macAddress: nextMac,
    );
  }

  Map<String, dynamic> toJson() => {
        'hostId': hostId,
        'hostLabel': hostLabel,
        'relayUrl': relayUrl,
        'lastLanIp': lastLanIp,
        'lastLanPort': lastLanPort,
        'customIceRaw': customIceRaw,
        'lastUsedMs': lastUsedMs,
        'preferLanFirst': preferLanFirst,
        if (macAddress.isNotEmpty) 'macAddress': macAddress,
      };

  factory SavedHostProfile.fromJson(Map<String, dynamic> j) => SavedHostProfile(
        hostId: (j['hostId'] ?? '').toString().trim(),
        hostLabel: (j['hostLabel'] ?? '').toString(),
        relayUrl: (j['relayUrl'] ?? '').toString().trim(),
        lastLanIp: (j['lastLanIp'] ?? '').toString().trim(),
        lastLanPort: (j['lastLanPort'] as num?)?.toInt() ?? 47820,
        customIceRaw: (j['customIceRaw'] ?? '').toString().trim(),
        lastUsedMs: (j['lastUsedMs'] as num?)?.toInt() ?? 0,
        preferLanFirst: j['preferLanFirst'] is bool ? j['preferLanFirst'] as bool : true,
        macAddress: sanitizeMacAddress(j['macAddress']?.toString()),
      );
}

class ResolvedHostRoute {
  final SmartRouteChannel channel;
  final String badgeText;
  final bool isOnline;
  final bool isBusy;

  const ResolvedHostRoute({
    required this.channel,
    required this.badgeText,
    required this.isOnline,
    this.isBusy = false,
  });
}

ResolvedHostRoute resolveSmartRoutePriority({
  required SavedHostProfile profile,
  AirDeskHostInfo? discoveredUsb,
  AirDeskHostInfo? discoveredLan,
  RelayHostProbeStatus? relayStatus,
}) {
  final relayOnline = relayStatus?.online == true;
  final relayBusy = relayOnline && relayStatus?.busy == true;

  if (!profile.preferLanFirst && relayOnline && profile.relayUrl.isNotEmpty) {
    return ResolvedHostRoute(
      channel: SmartRouteChannel.relay,
      badgeText: relayBusy ? '公网中继 · 忙碌' : '公网中继 · 在线',
      isOnline: true,
      isBusy: relayBusy,
    );
  }
  if (discoveredUsb != null) {
    return const ResolvedHostRoute(
      channel: SmartRouteChannel.usb,
      badgeText: 'USB 有线',
      isOnline: true,
    );
  }
  if (discoveredLan != null) {
    return const ResolvedHostRoute(
      channel: SmartRouteChannel.lan,
      badgeText: '局域网直连 · 0 流量',
      isOnline: true,
    );
  }
  if (relayOnline && profile.relayUrl.isNotEmpty) {
    return ResolvedHostRoute(
      channel: SmartRouteChannel.relay,
      badgeText: relayBusy ? '公网中继 · 忙碌' : '公网中继 · 在线',
      isOnline: true,
      isBusy: relayBusy,
    );
  }
  return const ResolvedHostRoute(
    channel: SmartRouteChannel.offline,
    badgeText: '离线',
    isOnline: false,
  );
}

enum ScenePreset {
  lanHighFps('lan_high_fps', '局域网高帧', '1080p@60 · 18Mbps · 锐利顺滑', '1080p', 60, 18000, 'detail'),
  officeClear('office_clear', '清晰办公', '1080p@60 · 10Mbps · 锐利跟手', '1080p', 60, 10000, 'detail'),
  nativeUltra('native_ultra', '极清原生', '原生@60 · 28Mbps · 点对点', 'native', 60, 28000, 'detail'),
  wanHighFps('wan_high_fps', '异地高帧', '1080p@60 · 12Mbps · 跨网甜点', '1080p', 60, 12000, 'detail'),
  wanEco('wan_eco', '蜂窝省流', '720p@30 · 4Mbps · 省流清晰', '720p', 30, 4000, 'detail');

  final String id;
  final String label;
  final String subtitle;
  final String resolution;
  final int fps;
  final int bitrateKbps;
  final String contentHint;

  const ScenePreset(
    this.id,
    this.label,
    this.subtitle,
    this.resolution,
    this.fps,
    this.bitrateKbps,
    this.contentHint,
  );

  static ScenePreset fromId(String? id) {
    switch (id) {
      case 'ultra_fast':
      case 'high_fps':
        return ScenePreset.lanHighFps;
      case 'remote_net':
        return ScenePreset.wanHighFps;
      case 'power_saver':
        return ScenePreset.wanEco;
    }
    return ScenePreset.values.firstWhere(
      (e) => e.id == id,
      orElse: () => ScenePreset.officeClear,
    );
  }
}

class PrivacyCurtainState {
  final bool supported;
  final bool allowRemote;
  final bool active;
  final String reason;

  const PrivacyCurtainState({
    this.supported = false,
    this.allowRemote = false,
    this.active = false,
    this.reason = '',
  });

  factory PrivacyCurtainState.fromJson(Map<String, dynamic> j) => PrivacyCurtainState(
        supported: j['supported'] == true,
        allowRemote: j['allowRemote'] == true,
        active: j['active'] == true,
        reason: (j['reason'] ?? '').toString(),
      );

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is PrivacyCurtainState &&
          runtimeType == other.runtimeType &&
          supported == other.supported &&
          allowRemote == other.allowRemote &&
          active == other.active &&
          reason == other.reason;

  @override
  int get hashCode => Object.hash(supported, allowRemote, active, reason);
}

enum ViewScaleMode {
  adaptiveFill('adaptive_fill', '自适应铺满'),
  contain('contain', '原比例完整'),
  freeZoom('free_zoom', '自由缩放漫游');

  final String id;
  final String label;

  const ViewScaleMode(this.id, this.label);

  static ViewScaleMode fromId(String? id) {
    if (id == 'cover' || id == 'adaptive_fill') {
      return ViewScaleMode.adaptiveFill;
    }
    return ViewScaleMode.values.firstWhere(
      (e) => e.id == id,
      orElse: () => ViewScaleMode.adaptiveFill,
    );
  }
}

enum InputControlMode {
  touchpad('touchpad', '笔记本触控板'),
  direct('direct', '屏幕直接触控');

  final String id;
  final String label;

  const InputControlMode(this.id, this.label);

  static InputControlMode fromId(String? id) {
    return InputControlMode.values.firstWhere(
      (e) => e.id == id,
      orElse: () => InputControlMode.direct,
    );
  }
}

enum EngineMode { cruise, mach }

extension EngineModeDisplay on EngineMode {
  String get badgeLabel => this == EngineMode.mach ? '音爆 · Mach' : '巡航 · Cruise';
  String get fullTitle => this == EngineMode.mach ? '音爆 · Mach' : '巡航 · Cruise';
}

EngineMode parseEngineMode(String? raw) {
  return raw?.trim().toLowerCase() == 'mach' ? EngineMode.mach : EngineMode.cruise;
}

String serializeEngineMode(EngineMode mode) {
  return mode == EngineMode.mach ? 'mach' : 'cruise';
}

class MachConfig {
  final int targetFps;
  final int maxBitrateKbps;
  final int startBitrateKbps;
  final int minBitrateKbps;
  final String codecPreference;
  final String pipelinePreference;
  final String chromaPreference;

  const MachConfig({
    this.targetFps = 60,
    this.maxBitrateKbps = 40000,
    this.startBitrateKbps = 15000,
    this.minBitrateKbps = 8000,
    this.codecPreference = 'auto',
    this.pipelinePreference = 'auto',
    this.chromaPreference = 'auto',
  });

  factory MachConfig.defaultForDevice({required bool isTablet}) {
    if (isTablet) {
      return const MachConfig(
        targetFps: 60,
        maxBitrateKbps: 60000,
        startBitrateKbps: 20000,
        minBitrateKbps: 8000,
        codecPreference: 'auto',
      );
    }
    return const MachConfig();
  }

  MachConfig copyWith({
    int? targetFps,
    int? maxBitrateKbps,
    int? startBitrateKbps,
    int? minBitrateKbps,
    String? codecPreference,
    String? pipelinePreference,
    String? chromaPreference,
  }) {
    final nextMax = (maxBitrateKbps ?? this.maxBitrateKbps).clamp(2000, 80000);
    final nextFpsRaw = targetFps ?? this.targetFps;
    final nextFps = (nextFpsRaw == 120 || nextFpsRaw == 90 || nextFpsRaw == 60) ? nextFpsRaw : 60;
    final nextStart = (startBitrateKbps ?? this.startBitrateKbps).clamp(500, nextMax);
    final maxMinAllowed = (nextMax * 0.6).round().clamp(500, nextMax);
    final nextMin = (minBitrateKbps ?? this.minBitrateKbps).clamp(500, maxMinAllowed);
    final rawCodec = (codecPreference ?? this.codecPreference).trim().toLowerCase();
    final nextCodec = (rawCodec == 'hevc' || rawCodec == 'h264' || rawCodec == 'av1' || rawCodec == 'auto')
        ? rawCodec
        : 'auto';
    final rawPipe = (pipelinePreference ?? this.pipelinePreference).trim().toLowerCase();
    final nextPipe = rawPipe == 'webrtc_only' ? 'webrtc_only' : 'auto';
    final rawChroma = (chromaPreference ?? this.chromaPreference).trim().toLowerCase();
    final nextChroma = (rawChroma == '444' || rawChroma == '420') ? rawChroma : 'auto';
    return MachConfig(
      targetFps: nextFps,
      maxBitrateKbps: nextMax,
      startBitrateKbps: nextStart,
      minBitrateKbps: nextMin,
      codecPreference: nextCodec,
      pipelinePreference: nextPipe,
      chromaPreference: nextChroma,
    );
  }

  Map<String, dynamic> toJson() => {
        'targetFps': targetFps,
        'maxBitrateKbps': maxBitrateKbps,
        'startBitrateKbps': startBitrateKbps,
        'minBitrateKbps': minBitrateKbps,
        'codecPreference': codecPreference,
        'pipelinePreference': pipelinePreference,
        'chromaPreference': chromaPreference,
      };

  factory MachConfig.fromJson(Map<String, dynamic>? json) {
    if (json == null) return const MachConfig();
    return const MachConfig().copyWith(
      targetFps: (json['targetFps'] as num?)?.toInt(),
      maxBitrateKbps: (json['maxBitrateKbps'] as num?)?.toInt(),
      startBitrateKbps: (json['startBitrateKbps'] as num?)?.toInt(),
      minBitrateKbps: (json['minBitrateKbps'] as num?)?.toInt(),
      codecPreference: json['codecPreference']?.toString(),
      pipelinePreference: json['pipelinePreference']?.toString(),
      chromaPreference: json['chromaPreference']?.toString(),
    );
  }

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is MachConfig &&
          runtimeType == other.runtimeType &&
          targetFps == other.targetFps &&
          maxBitrateKbps == other.maxBitrateKbps &&
          startBitrateKbps == other.startBitrateKbps &&
          minBitrateKbps == other.minBitrateKbps &&
          codecPreference == other.codecPreference &&
          pipelinePreference == other.pipelinePreference &&
          chromaPreference == other.chromaPreference;

  @override
  int get hashCode => Object.hash(
        targetFps,
        maxBitrateKbps,
        startBitrateKbps,
        minBitrateKbps,
        codecPreference,
        pipelinePreference,
        chromaPreference,
      );
}

class VideoDecoderCapabilities {
  final bool hevcHw;
  final bool av1Hw;
  final bool h264Hw;
  final bool hevcMain10Hw;
  final bool av1Main10Hw;
  final bool lowLatencyHw;
  final bool hevc444Hw;
  final int maxFps;
  final int maxBitrateKbps;

  const VideoDecoderCapabilities({
    this.hevcHw = false,
    this.av1Hw = false,
    this.h264Hw = true,
    this.hevcMain10Hw = false,
    this.av1Main10Hw = false,
    this.lowLatencyHw = false,
    this.hevc444Hw = false,
    this.maxFps = 60,
    this.maxBitrateKbps = 60000,
  });

  factory VideoDecoderCapabilities.fromMap(Map<dynamic, dynamic>? raw) {
    if (raw == null) return const VideoDecoderCapabilities();
    final rawFps = (raw['maxFps'] as num?)?.toInt() ?? 60;
    final rawBitrate = (raw['maxBitrateKbps'] as num?)?.toInt() ?? 60000;
    return VideoDecoderCapabilities(
      hevcHw: raw['hevcHw'] == true,
      av1Hw: raw['av1Hw'] == true,
      h264Hw: raw['h264Hw'] != false,
      hevcMain10Hw: raw['hevcMain10Hw'] == true,
      av1Main10Hw: raw['av1Main10Hw'] == true,
      lowLatencyHw: raw['lowLatencyHw'] == true,
      hevc444Hw: raw['hevc444Hw'] == true,
      maxFps: rawFps > 0 ? rawFps : 60,
      maxBitrateKbps: rawBitrate > 0 ? rawBitrate : 60000,
    );
  }

  Map<String, dynamic> toMachNativeClientCapsMap() => {
        'supported': hevcHw || av1Hw || h264Hw,
        'decoderKind': 'android_mediacodec',
        'hevc444': hevc444Hw,
        'hevc10': hevcMain10Hw,
        'hevc420': hevcHw,
        'av1444': false,
        'av1420': av1Hw,
        'h264444': false,
        'h264420': h264Hw,
        'lowLatency': lowLatencyHw,
      };

  Map<String, dynamic> toClientCapabilitiesMap() => {
        'dualEngineMach': true,
        'hevcHw': hevcHw,
        'av1Hw': av1Hw,
        'h264Hw': h264Hw,
        'maxFps': maxFps,
        'maxBitrateKbps': maxBitrateKbps,
      };

  String get summaryLabel {
    final parts = <String>[];
    if (hevcHw) parts.add('HEVC');
    if (av1Hw) parts.add('AV1');
    if (h264Hw) parts.add('H.264');
    return parts.isEmpty ? 'H.264' : '${parts.join(' / ')} 硬解';
  }
}

class HostVideoEncoders {
  final bool hevcHw;
  final bool av1Hw;
  final bool h264Hw;

  const HostVideoEncoders({
    this.hevcHw = false,
    this.av1Hw = false,
    this.h264Hw = true,
  });

  factory HostVideoEncoders.fromJson(dynamic raw) {
    if (raw is! Map) return const HostVideoEncoders();
    return HostVideoEncoders(
      hevcHw: raw['hevcHw'] == true,
      av1Hw: raw['av1Hw'] == true,
      h264Hw: raw['h264Hw'] != false,
    );
  }

  String get summaryLabel {
    final parts = <String>[];
    if (hevcHw) parts.add('HEVC');
    if (av1Hw) parts.add('AV1');
    if (h264Hw) parts.add('H.264');
    return parts.isEmpty ? 'H.264' : '${parts.join(' / ')} 硬编';
  }
}

class MachTrafficGuardPrompt {
  final int estimatedMbPerMin;
  final String reasonLabel;
  final bool isCellular;
  final bool isRelay;

  const MachTrafficGuardPrompt({
    required this.estimatedMbPerMin,
    required this.reasonLabel,
    this.isCellular = false,
    this.isRelay = false,
  });
}

class RemoteDisplayInfo {
  final String id;
  final String label;
  final int width;
  final int height;
  final double scaleFactor;
  final bool isPrimary;
  final int refreshRateHz;

  const RemoteDisplayInfo({
    required this.id,
    required this.label,
    required this.width,
    required this.height,
    required this.scaleFactor,
    required this.isPrimary,
    this.refreshRateHz = 60,
  });

  factory RemoteDisplayInfo.fromJson(Map<String, dynamic> json) {
    final rawHz = (json['refreshRateHz'] as num?)?.toInt() ?? 60;
    return RemoteDisplayInfo(
      id: (json['id'] ?? '').toString(),
      label: (json['label'] ?? '显示器').toString(),
      width: (json['width'] as num?)?.toInt() ?? 1920,
      height: (json['height'] as num?)?.toInt() ?? 1080,
      scaleFactor: (json['scaleFactor'] as num?)?.toDouble() ?? 1.0,
      isPrimary: json['isPrimary'] == true,
      refreshRateHz: rawHz > 0 ? rawHz : 60,
    );
  }
}

class TelemetrySnapshot {
  // PC TX (diag:tx)
  final num? txFps;
  final num? encodeMs;
  final String encoder;
  final bool? txHw;
  final String codec;
  final String codecProfile;
  final int? txKbps;
  final double? txMbps;
  final int? targetKbps;
  final String abrState;
  final int? txW;
  final int? txH;
  final String limitReason;
  final int? rttMs;
  final String contentHint;
  final int? txTargetFps;
  final int? txEffectiveBitrateKbps;
  final String txCapReason;
  final bool staticBoostActive;
  final String? codecFallbackReason;

  // Phone RX (inbound-rtp)
  final num? rxFps;
  final num? decodeMs;
  final String decoder;
  final bool? rxHw;
  final int? jbMs;
  final int? jbTargetMs;
  final int? jbMinMs;
  final int? jbSettingMs;
  final int? dropped;
  final int? freezes;
  final int? rxW;
  final int? rxH;
  final String routeTransport;
  final bool jbBloated;

  const TelemetrySnapshot({
    this.txFps,
    this.encodeMs,
    this.encoder = '',
    this.txHw,
    this.codec = '',
    this.codecProfile = '',
    this.txKbps,
    this.txMbps,
    this.targetKbps,
    this.abrState = 'normal',
    this.txW,
    this.txH,
    this.limitReason = 'none',
    this.rttMs,
    this.contentHint = '',
    this.txTargetFps,
    this.txEffectiveBitrateKbps,
    this.txCapReason = '',
    this.staticBoostActive = false,
    this.codecFallbackReason,
    this.rxFps,
    this.decodeMs,
    this.decoder = '',
    this.rxHw,
    this.jbMs,
    this.jbTargetMs,
    this.jbMinMs,
    this.jbSettingMs,
    this.dropped,
    this.freezes,
    this.rxW,
    this.rxH,
    this.routeTransport = '',
    this.jbBloated = false,
  });

  bool get isEncodeBottlenecked {
    final enc = encodeMs?.toDouble();
    if (enc == null || enc <= 0) return false;
    final fps = (txTargetFps != null && txTargetFps! > 0) ? txTargetFps! : 60;
    return enc > (1000.0 / fps) * 0.85;
  }

  TelemetrySnapshot copyWithTx(Map<String, dynamic> d) {
    return TelemetrySnapshot(
      txFps: d['txFps'] as num?,
      encodeMs: d['encodeMs'] as num?,
      encoder: (d['encoder'] ?? '').toString(),
      txHw: d['hw'] is bool ? d['hw'] as bool : null,
      codec: (d['codec'] ?? '').toString(),
      codecProfile: (d['profile'] ?? '').toString(),
      txKbps: (d['txKbps'] as num?)?.toInt(),
      txMbps: (d['txMbps'] as num?)?.toDouble(),
      targetKbps: (d['targetKbps'] as num?)?.toInt(),
      abrState: (d['abrState'] ?? 'normal').toString(),
      txW: (d['w'] as num?)?.toInt(),
      txH: (d['h'] as num?)?.toInt(),
      limitReason: (d['limit'] ?? 'none').toString(),
      rttMs: (d['rttMs'] as num?)?.toInt() ?? rttMs,
      contentHint: (d['contentHint'] ?? '').toString(),
      txTargetFps: (d['targetFps'] as num?)?.toInt() ?? txTargetFps,
      txEffectiveBitrateKbps: (d['effectiveBitrateKbps'] as num?)?.toInt() ?? txEffectiveBitrateKbps,
      txCapReason: (d['capReason'] ?? '').toString(),
      staticBoostActive: d['staticBoostActive'] == true,
      codecFallbackReason: d['codecFallbackReason'] is String && (d['codecFallbackReason'] as String).isNotEmpty
          ? d['codecFallbackReason'] as String
          : null,
      rxFps: rxFps,
      decodeMs: decodeMs,
      decoder: decoder,
      rxHw: rxHw,
      jbMs: jbMs,
      jbTargetMs: jbTargetMs,
      jbMinMs: jbMinMs,
      jbSettingMs: jbSettingMs,
      dropped: dropped,
      freezes: freezes,
      rxW: rxW,
      rxH: rxH,
      routeTransport: routeTransport,
      jbBloated: jbBloated,
    );
  }

  TelemetrySnapshot copyWithRx({
    num? rxFps,
    num? decodeMs,
    String? decoder,
    bool? rxHw,
    int? jbMs,
    int? jbTargetMs,
    int? jbMinMs,
    int? jbSettingMs,
    int? dropped,
    int? freezes,
    int? rxW,
    int? rxH,
    int? rttMs,
    String? routeTransport,
    bool? jbBloated,
  }) {
    return TelemetrySnapshot(
      txFps: txFps,
      encodeMs: encodeMs,
      encoder: encoder,
      txHw: txHw,
      codec: codec,
      codecProfile: codecProfile,
      txKbps: txKbps,
      txMbps: txMbps,
      targetKbps: targetKbps,
      abrState: abrState,
      txW: txW,
      txH: txH,
      limitReason: limitReason,
      rttMs: rttMs ?? this.rttMs,
      contentHint: contentHint,
      txTargetFps: txTargetFps,
      txEffectiveBitrateKbps: txEffectiveBitrateKbps,
      txCapReason: txCapReason,
      staticBoostActive: staticBoostActive,
      codecFallbackReason: codecFallbackReason,
      rxFps: rxFps ?? this.rxFps,
      decodeMs: decodeMs ?? this.decodeMs,
      decoder: decoder ?? this.decoder,
      rxHw: rxHw ?? this.rxHw,
      jbMs: jbMs ?? this.jbMs,
      jbTargetMs: jbTargetMs ?? this.jbTargetMs,
      jbMinMs: jbMinMs ?? this.jbMinMs,
      jbSettingMs: jbSettingMs ?? this.jbSettingMs,
      dropped: dropped ?? this.dropped,
      freezes: freezes ?? this.freezes,
      rxW: rxW ?? this.rxW,
      rxH: rxH ?? this.rxH,
      routeTransport: routeTransport ?? this.routeTransport,
      jbBloated: jbBloated ?? this.jbBloated,
    );
  }
}

enum FileTransferState {
  negotiating,
  transferring,
  finalizing,
  completed,
  failed,
}

class FileTransferProgress {
  final String id;
  final String name;
  final int totalBytes;
  final int transferredBytes;
  final bool isOutgoing;
  final FileTransferState state;
  final String message;
  final String? savedPath;

  const FileTransferProgress({
    required this.id,
    required this.name,
    required this.totalBytes,
    required this.transferredBytes,
    required this.isOutgoing,
    required this.state,
    this.message = '',
    this.savedPath,
  });

  double get progress =>
      totalBytes > 0 ? (transferredBytes / totalBytes).clamp(0.0, 1.0) : 1.0;

  FileTransferProgress copyWith({
    int? transferredBytes,
    FileTransferState? state,
    String? message,
    String? savedPath,
  }) {
    return FileTransferProgress(
      id: id,
      name: name,
      totalBytes: totalBytes,
      transferredBytes: transferredBytes ?? this.transferredBytes,
      isOutgoing: isOutgoing,
      state: state ?? this.state,
      message: message ?? this.message,
      savedPath: savedPath ?? this.savedPath,
    );
  }
}

class HostDisplayMode {
  final int width;
  final int height;
  final int refreshRate;
  final bool aspectMatch;
  final bool recommended;

  const HostDisplayMode({
    required this.width,
    required this.height,
    required this.refreshRate,
    this.aspectMatch = false,
    this.recommended = false,
  });

  String get key => '${width}x$height@$refreshRate';
  String get resolutionLabel => '$width×$height';
  String get fullLabel => '$width×$height @ ${refreshRate}Hz';
  double get aspectRatio => height > 0 ? width / height : 1.0;

  bool sameMode(HostDisplayMode? other) =>
      other != null &&
      width == other.width &&
      height == other.height &&
      refreshRate == other.refreshRate;

  bool sameResolution(HostDisplayMode? other) =>
      other != null && width == other.width && height == other.height;

  factory HostDisplayMode.fromJson(Map<String, dynamic> j) {
    final w = (j['width'] as num?)?.round() ?? 0;
    final h = (j['height'] as num?)?.round() ?? 0;
    final hz = ((j['refreshRate'] as num?)?.round() ?? 60).clamp(1, 1000);
    return HostDisplayMode(
      width: w,
      height: h,
      refreshRate: hz,
      aspectMatch: j['aspectMatch'] == true,
      recommended: j['recommended'] == true,
    );
  }

  Map<String, dynamic> toJson() => {
        'width': width,
        'height': height,
        'refreshRate': refreshRate,
        'aspectMatch': aspectMatch,
        'recommended': recommended,
      };

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is HostDisplayMode &&
          runtimeType == other.runtimeType &&
          width == other.width &&
          height == other.height &&
          refreshRate == other.refreshRate &&
          aspectMatch == other.aspectMatch &&
          recommended == other.recommended;

  @override
  int get hashCode =>
      Object.hash(width, height, refreshRate, aspectMatch, recommended);
}

class ModifiedDisplayEntry {
  final String deviceName;
  final HostDisplayMode? originalMode;
  final HostDisplayMode? currentMode;
  final bool confirmed;

  const ModifiedDisplayEntry({
    required this.deviceName,
    this.originalMode,
    this.currentMode,
    this.confirmed = false,
  });

  factory ModifiedDisplayEntry.fromJson(Map<String, dynamic> j) {
    final origRaw = j['originalMode'];
    final curRaw = j['currentMode'];
    return ModifiedDisplayEntry(
      deviceName: (j['deviceName'] ?? '').toString(),
      originalMode: origRaw is Map<String, dynamic>
          ? HostDisplayMode.fromJson(origRaw)
          : (origRaw is Map
              ? HostDisplayMode.fromJson(Map<String, dynamic>.from(origRaw))
              : null),
      currentMode: curRaw is Map<String, dynamic>
          ? HostDisplayMode.fromJson(curRaw)
          : (curRaw is Map
              ? HostDisplayMode.fromJson(Map<String, dynamic>.from(curRaw))
              : null),
      confirmed: j['confirmed'] == true,
    );
  }
}

class HostDisplayModeState {
  final String status;
  final String deviceName;
  final HostDisplayMode? currentMode;
  final HostDisplayMode? originalMode;
  final int confirmDeadlineMs;
  final int confirmRemainingMs;
  final bool hasModifiedMode;
  final List<ModifiedDisplayEntry> modifiedDevices;
  final bool ok;
  final String error;

  const HostDisplayModeState({
    this.status = 'idle',
    this.deviceName = '',
    this.currentMode,
    this.originalMode,
    this.confirmDeadlineMs = 0,
    this.confirmRemainingMs = 0,
    this.hasModifiedMode = false,
    this.modifiedDevices = const [],
    this.ok = true,
    this.error = '',
  });

  bool get isPendingConfirm => status == 'pending_confirm';

  bool isModifiedForDevice(String targetDeviceName) {
    if (targetDeviceName.isEmpty) return hasModifiedMode;
    return modifiedDevices.any((e) => e.deviceName == targetDeviceName);
  }

  HostDisplayMode? originalModeForDevice(String targetDeviceName) {
    if (targetDeviceName.isEmpty) return originalMode;
    for (final entry in modifiedDevices) {
      if (entry.deviceName == targetDeviceName) {
        return entry.originalMode;
      }
    }
    return targetDeviceName == deviceName ? originalMode : null;
  }

  factory HostDisplayModeState.fromJson(Map<String, dynamic> j) {
    final curRaw = j['currentMode'];
    final origRaw = j['originalMode'];
    final listRaw = j['modifiedDevices'];
    final modifiedList = <ModifiedDisplayEntry>[];
    if (listRaw is List) {
      for (final item in listRaw) {
        if (item is Map<String, dynamic>) {
          modifiedList.add(ModifiedDisplayEntry.fromJson(item));
        } else if (item is Map) {
          modifiedList.add(
            ModifiedDisplayEntry.fromJson(Map<String, dynamic>.from(item)),
          );
        }
      }
    }
    return HostDisplayModeState(
      status: (j['status'] ?? 'idle').toString(),
      deviceName: (j['deviceName'] ?? '').toString(),
      currentMode: curRaw is Map<String, dynamic>
          ? HostDisplayMode.fromJson(curRaw)
          : (curRaw is Map
              ? HostDisplayMode.fromJson(Map<String, dynamic>.from(curRaw))
              : null),
      originalMode: origRaw is Map<String, dynamic>
          ? HostDisplayMode.fromJson(origRaw)
          : (origRaw is Map
              ? HostDisplayMode.fromJson(Map<String, dynamic>.from(origRaw))
              : null),
      confirmDeadlineMs: (j['confirmDeadlineMs'] as num?)?.toInt() ?? 0,
      confirmRemainingMs: (j['confirmRemainingMs'] as num?)?.toInt() ?? 0,
      hasModifiedMode: j['hasModifiedMode'] == true,
      modifiedDevices: modifiedList,
      ok: j['ok'] is bool ? j['ok'] == true : true,
      error: (j['error'] ?? '').toString(),
    );
  }
}

class HostDisplayModesSnapshot {
  final bool ok;
  final String error;
  final String displayId;
  final String deviceName;
  final HostDisplayMode? current;
  final List<HostDisplayMode> modes;
  final bool exactAspectMatch;
  final HostDisplayMode? recommendedMode;
  final String fallbackNotice;
  final HostDisplayModeState? state;

  const HostDisplayModesSnapshot({
    this.ok = false,
    this.error = '',
    this.displayId = '',
    this.deviceName = '',
    this.current,
    this.modes = const [],
    this.exactAspectMatch = false,
    this.recommendedMode,
    this.fallbackNotice = '',
    this.state,
  });

  factory HostDisplayModesSnapshot.fromJson(Map<String, dynamic> j) {
    final rawModes = j['modes'];
    final parsedModes = <HostDisplayMode>[];
    if (rawModes is List) {
      for (final item in rawModes) {
        if (item is Map<String, dynamic>) {
          final m = HostDisplayMode.fromJson(item);
          if (m.width >= 800 && m.height >= 600) {
            parsedModes.add(m);
          }
        } else if (item is Map) {
          final m = HostDisplayMode.fromJson(Map<String, dynamic>.from(item));
          if (m.width >= 800 && m.height >= 600) {
            parsedModes.add(m);
          }
        }
      }
    }
    final curRaw = j['current'];
    final recRaw = j['recommendedMode'];
    final stRaw = j['state'];
    return HostDisplayModesSnapshot(
      ok: j['ok'] == true,
      error: (j['error'] ?? '').toString(),
      displayId: (j['displayId'] ?? '').toString(),
      deviceName: (j['deviceName'] ?? '').toString(),
      current: curRaw is Map<String, dynamic>
          ? HostDisplayMode.fromJson(curRaw)
          : (curRaw is Map
              ? HostDisplayMode.fromJson(Map<String, dynamic>.from(curRaw))
              : null),
      modes: parsedModes,
      exactAspectMatch: j['exactAspectMatch'] == true,
      recommendedMode: recRaw is Map<String, dynamic>
          ? HostDisplayMode.fromJson(recRaw)
          : (recRaw is Map
              ? HostDisplayMode.fromJson(Map<String, dynamic>.from(recRaw))
              : null),
      fallbackNotice: (j['fallbackNotice'] ?? '').toString(),
      state: stRaw is Map<String, dynamic>
          ? HostDisplayModeState.fromJson(stRaw)
          : (stRaw is Map
              ? HostDisplayModeState.fromJson(Map<String, dynamic>.from(stRaw))
              : null),
    );
  }
}

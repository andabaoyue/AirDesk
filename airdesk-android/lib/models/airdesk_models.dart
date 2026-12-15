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
  lanHighFps('lan_high_fps', '局域网高帧', '1080p@60 · 16Mbps · 硬编顺滑', '1080p', 60, 16000, ''),
  officeClear('office_clear', '清晰办公', '1080p@30 · 10Mbps · 锐利稳帧', '1080p', 30, 10000, 'detail'),
  nativeUltra('native_ultra', '极清原生', '原生@30 · 25Mbps · 点对点', 'native', 30, 25000, 'detail'),
  wanHighFps('wan_high_fps', '异地高帧', '1080p@60 · 8Mbps · 跨网流畅', '1080p', 60, 8000, ''),
  wanEco('wan_eco', '蜂窝省流', '720p@30 · 2.5Mbps · 省流稳连', '720p', 30, 2500, '');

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

class RemoteDisplayInfo {
  final String id;
  final String label;
  final int width;
  final int height;
  final double scaleFactor;
  final bool isPrimary;

  const RemoteDisplayInfo({
    required this.id,
    required this.label,
    required this.width,
    required this.height,
    required this.scaleFactor,
    required this.isPrimary,
  });

  factory RemoteDisplayInfo.fromJson(Map<String, dynamic> json) {
    return RemoteDisplayInfo(
      id: (json['id'] ?? '').toString(),
      label: (json['label'] ?? '显示器').toString(),
      width: (json['width'] as num?)?.toInt() ?? 1920,
      height: (json['height'] as num?)?.toInt() ?? 1080,
      scaleFactor: (json['scaleFactor'] as num?)?.toDouble() ?? 1.0,
      isPrimary: json['isPrimary'] == true,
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

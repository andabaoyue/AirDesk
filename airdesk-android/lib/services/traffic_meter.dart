// AirDesk — Pure traffic metering & formatting helper (resilient to ICE restart & live engine switch)

String formatTrafficBytes(int bytes) {
  final n = bytes < 0 ? 0 : bytes;
  if (n < 1024) return '$n B';
  if (n < 1024 * 1024) return '${(n / 1024).toStringAsFixed(1)} KB';
  if (n < 1024 * 1024 * 1024) {
    final mb = n / (1024 * 1024);
    return '${mb.toStringAsFixed(mb >= 100 ? 1 : 2)} MB';
  }
  return '${(n / (1024 * 1024 * 1024)).toStringAsFixed(2)} GB';
}

String formatTrafficRate(double bytesPerSec) {
  final n = bytesPerSec < 0 ? 0.0 : bytesPerSec;
  if (n < 1024) return '${n.round()} B/s';
  if (n < 1024 * 1024) return '${(n / 1024).toStringAsFixed(1)} KB/s';
  final mb = n / (1024 * 1024);
  return '${mb.toStringAsFixed(mb >= 100 ? 1 : 2)} MB/s';
}

String formatTrafficDuration(int durationMs) {
  final totalSec = durationMs <= 0 ? 0 : (durationMs / 1000).round();
  if (totalSec < 60) return '$totalSec秒';
  final mins = totalSec ~/ 60;
  final secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? '$mins分$secs秒' : '$mins分钟';
  final hrs = mins ~/ 60;
  final remMins = mins % 60;
  return remMins > 0 ? '$hrs小时$remMins分' : '$hrs小时';
}

/// Identifies whether a persisted route label represents zero-cellular local/USB direct traffic.
bool isLocalFreeRoute(String route) {
  final norm = route.trim().toLowerCase();
  return norm == 'lan' || norm == 'lan 直连' || norm == 'usb 直连' || norm == 'usb';
}

class TrafficSessionRecord {
  final String id;
  final String hostLabel;
  final String hostId;
  final int startedAtMs;
  final int endedAtMs;
  final String engineMode;
  final String route;
  final int rxBytes;
  final int txBytes;
  final int? _wanRxBytes;
  final int? _wanTxBytes;
  final int? _localRxBytes;
  final int? _localTxBytes;

  const TrafficSessionRecord({
    required this.id,
    required this.hostLabel,
    this.hostId = '',
    required this.startedAtMs,
    required this.endedAtMs,
    this.engineMode = 'cruise',
    this.route = '',
    required this.rxBytes,
    required this.txBytes,
    int? wanRxBytes,
    int? wanTxBytes,
    int? localRxBytes,
    int? localTxBytes,
  })  : _wanRxBytes = wanRxBytes,
        _wanTxBytes = wanTxBytes,
        _localRxBytes = localRxBytes,
        _localTxBytes = localTxBytes;

  int get totalBytes => rxBytes + txBytes;

  int get wanRxBytes => _wanRxBytes ?? (isLocalFreeRoute(route) ? 0 : rxBytes);
  int get wanTxBytes => _wanTxBytes ?? (isLocalFreeRoute(route) ? 0 : txBytes);
  int get localRxBytes => _localRxBytes ?? (isLocalFreeRoute(route) ? rxBytes : 0);
  int get localTxBytes => _localTxBytes ?? (isLocalFreeRoute(route) ? txBytes : 0);

  int get wanTotalBytes => wanRxBytes + wanTxBytes;
  int get localTotalBytes => localRxBytes + localTxBytes;
  bool get isMixedTraffic => wanTotalBytes > 0 && localTotalBytes > 0;
  bool get isPureLocalFree => localTotalBytes > 0 && wanTotalBytes == 0;

  Map<String, dynamic> toJson() => {
        'id': id,
        'hostLabel': hostLabel,
        'hostId': hostId,
        'startedAtMs': startedAtMs,
        'endedAtMs': endedAtMs,
        'engineMode': engineMode,
        'route': route,
        'rxBytes': rxBytes,
        'txBytes': txBytes,
        'wanRxBytes': wanRxBytes,
        'wanTxBytes': wanTxBytes,
        'localRxBytes': localRxBytes,
        'localTxBytes': localTxBytes,
      };

  static TrafficSessionRecord? fromJson(dynamic raw) {
    if (raw is! Map) return null;
    final hasSplit = raw.containsKey('wanRxBytes') ||
        raw.containsKey('wanTxBytes') ||
        raw.containsKey('localRxBytes') ||
        raw.containsKey('localTxBytes');
    int? wanRx;
    int? wanTx;
    int? localRx;
    int? localTx;
    int rx;
    int tx;
    if (hasSplit) {
      wanRx = ((raw['wanRxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
      wanTx = ((raw['wanTxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
      localRx = ((raw['localRxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
      localTx = ((raw['localTxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
      rx = wanRx + localRx;
      tx = wanTx + localTx;
    } else {
      rx = ((raw['rxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
      tx = ((raw['txBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
    }
    if (rx + tx <= 0) return null;
    final start = ((raw['startedAtMs'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
    final endRaw = (raw['endedAtMs'] as num?)?.round() ?? start;
    final end = endRaw < start ? start : endRaw;
    final labelRaw = (raw['hostLabel'] ?? '').toString().trim();
    return TrafficSessionRecord(
      id: (raw['id'] ?? '$start').toString(),
      hostLabel: labelRaw.isEmpty ? '远程电脑' : labelRaw,
      hostId: (raw['hostId'] ?? '').toString(),
      startedAtMs: start,
      endedAtMs: end,
      engineMode: raw['engineMode']?.toString() == 'mach' ? 'mach' : 'cruise',
      route: (raw['route'] ?? '').toString().trim(),
      rxBytes: rx,
      txBytes: tx,
      wanRxBytes: wanRx,
      wanTxBytes: wanTx,
      localRxBytes: localRx,
      localTxBytes: localTx,
    );
  }
}

class TrafficStatsStoreData {
  final int lifetimeRxBytes;
  final int lifetimeTxBytes;
  final int lifetimeWanRxBytes;
  final int lifetimeWanTxBytes;
  final int lifetimeLocalRxBytes;
  final int lifetimeLocalTxBytes;
  final List<TrafficSessionRecord> sessions;

  const TrafficStatsStoreData({
    this.lifetimeRxBytes = 0,
    this.lifetimeTxBytes = 0,
    this.lifetimeWanRxBytes = 0,
    this.lifetimeWanTxBytes = 0,
    this.lifetimeLocalRxBytes = 0,
    this.lifetimeLocalTxBytes = 0,
    this.sessions = const [],
  });

  int get lifetimeTotalBytes => lifetimeRxBytes + lifetimeTxBytes;
  int get lifetimeWanTotalBytes => lifetimeWanRxBytes + lifetimeWanTxBytes;
  int get lifetimeLocalTotalBytes => lifetimeLocalRxBytes + lifetimeLocalTxBytes;

  Map<String, dynamic> toJson() => {
        'lifetimeRxBytes': lifetimeRxBytes,
        'lifetimeTxBytes': lifetimeTxBytes,
        'lifetimeWanRxBytes': lifetimeWanRxBytes,
        'lifetimeWanTxBytes': lifetimeWanTxBytes,
        'lifetimeLocalRxBytes': lifetimeLocalRxBytes,
        'lifetimeLocalTxBytes': lifetimeLocalTxBytes,
        'sessions': sessions.map((s) => s.toJson()).toList(),
      };

  factory TrafficStatsStoreData.fromJson(dynamic raw) {
    if (raw is! Map) return const TrafficStatsStoreData();
    final listRaw = raw['sessions'];
    final sessions = <TrafficSessionRecord>[];
    if (listRaw is List) {
      for (final item in listRaw) {
        final rec = TrafficSessionRecord.fromJson(item);
        if (rec != null) sessions.add(rec);
        if (sessions.length >= 100) break;
      }
    }

    final hasSplit = raw.containsKey('lifetimeWanRxBytes') ||
        raw.containsKey('lifetimeWanTxBytes') ||
        raw.containsKey('lifetimeLocalRxBytes') ||
        raw.containsKey('lifetimeLocalTxBytes');

    if (hasSplit) {
      final wanRx = ((raw['lifetimeWanRxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
      final wanTx = ((raw['lifetimeWanTxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
      final localRx = ((raw['lifetimeLocalRxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
      final localTx = ((raw['lifetimeLocalTxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
      return TrafficStatsStoreData(
        lifetimeRxBytes: wanRx + localRx,
        lifetimeTxBytes: wanTx + localTx,
        lifetimeWanRxBytes: wanRx,
        lifetimeWanTxBytes: wanTx,
        lifetimeLocalRxBytes: localRx,
        lifetimeLocalTxBytes: localTx,
        sessions: sessions,
      );
    }

    // Legacy v1 JSON: derive local-free bytes from retained sessions, conservatively assign any truncated remainder to WAN.
    final legacyRx = ((raw['lifetimeRxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
    final legacyTx = ((raw['lifetimeTxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
    var sessLocalRx = 0;
    var sessLocalTx = 0;
    for (final s in sessions) {
      sessLocalRx += s.localRxBytes;
      sessLocalTx += s.localTxBytes;
    }
    final localRx = sessLocalRx.clamp(0, legacyRx);
    final localTx = sessLocalTx.clamp(0, legacyTx);
    final wanRx = legacyRx - localRx;
    final wanTx = legacyTx - localTx;
    return TrafficStatsStoreData(
      lifetimeRxBytes: legacyRx,
      lifetimeTxBytes: legacyTx,
      lifetimeWanRxBytes: wanRx,
      lifetimeWanTxBytes: wanTx,
      lifetimeLocalRxBytes: localRx,
      lifetimeLocalTxBytes: localTx,
      sessions: sessions,
    );
  }
}

class TrafficMeter {
  final int Function() nowMs;

  bool _active = false;
  String _sessionId = '';
  String _hostLabel = '远程电脑';
  String _hostId = '';
  String _engineMode = 'cruise';
  String _route = '';
  int _startedAtMs = 0;

  int _wanRxBytes = 0;
  int _wanTxBytes = 0;
  int _localRxBytes = 0;
  int _localTxBytes = 0;
  final Map<String, ({int rx, int tx})> _pairBytes = {};

  int _lastSampleAtMs = 0;

  double rxBytesPerSec = 0;
  double txBytesPerSec = 0;

  TrafficMeter({int Function()? nowMs})
      : nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);

  bool get active => _active;
  int get wanRxBytes => _wanRxBytes;
  int get wanTxBytes => _wanTxBytes;
  int get wanTotalBytes => _wanRxBytes + _wanTxBytes;
  int get localRxBytes => _localRxBytes;
  int get localTxBytes => _localTxBytes;
  int get localTotalBytes => _localRxBytes + _localTxBytes;
  int get rxBytes => _wanRxBytes + _localRxBytes;
  int get txBytes => _wanTxBytes + _localTxBytes;
  int get totalBytes => rxBytes + txBytes;

  void startSession({
    required String hostLabel,
    String hostId = '',
    String engineMode = 'cruise',
    String route = '',
  }) {
    final now = nowMs();
    _active = true;
    _sessionId = '$now';
    _hostLabel = hostLabel.trim().isEmpty ? '远程电脑' : hostLabel.trim();
    _hostId = hostId;
    _engineMode = engineMode == 'mach' ? 'mach' : 'cruise';
    _route = route;
    _startedAtMs = now;
    _wanRxBytes = 0;
    _wanTxBytes = 0;
    _localRxBytes = 0;
    _localTxBytes = 0;
    _pairBytes.clear();
    _lastSampleAtMs = now;
    rxBytesPerSec = 0;
    txBytesPerSec = 0;
  }

  void updateMeta({String? hostLabel, String? hostId, String? engineMode, String? route}) {
    if (!_active) return;
    if (hostLabel != null && hostLabel.trim().isNotEmpty) _hostLabel = hostLabel.trim();
    if (hostId != null && hostId.trim().isNotEmpty) _hostId = hostId.trim();
    if (engineMode == 'mach' || engineMode == 'cruise') _engineMode = engineMode!;
    if (route != null && route.trim().isNotEmpty) _route = route.trim();
  }

  void commitSegment() {
    if (!_active) return;
    _pairBytes.clear();
    _lastSampleAtMs = nowMs();
    rxBytesPerSec = 0;
    txBytesPerSec = 0;
  }

  void updateCounters(
    int rawRxBytes,
    int rawTxBytes, {
    String pairId = '',
    bool isLocalFree = false,
  }) {
    if (!_active) return;
    final now = nowMs();
    final rx = rawRxBytes < 0 ? 0 : rawRxBytes;
    final tx = rawTxBytes < 0 ? 0 : rawTxBytes;
    final key = pairId.trim().isNotEmpty ? pairId.trim() : '__default__';
    final prev = _pairBytes[key];
    if (prev != null && (rx < prev.rx || tx < prev.tx)) {
      if (isLocalFree) {
        _localRxBytes += rx;
        _localTxBytes += tx;
      } else {
        _wanRxBytes += rx;
        _wanTxBytes += tx;
      }
      _pairBytes[key] = (rx: rx, tx: tx);
      rxBytesPerSec = 0;
      txBytesPerSec = 0;
      _lastSampleAtMs = now;
      return;
    }
    final deltaRx = rx - (prev?.rx ?? 0);
    final deltaTx = tx - (prev?.tx ?? 0);
    final rawDtSec = (now - _lastSampleAtMs) / 1000.0;
    final dtSec = rawDtSec < 0.2 ? 0.2 : rawDtSec;
    if (_lastSampleAtMs > 0) {
      rxBytesPerSec = (deltaRx / dtSec).clamp(0.0, double.infinity);
      txBytesPerSec = (deltaTx / dtSec).clamp(0.0, double.infinity);
    }
    if (isLocalFree) {
      _localRxBytes += deltaRx;
      _localTxBytes += deltaTx;
    } else {
      _wanRxBytes += deltaRx;
      _wanTxBytes += deltaTx;
    }
    _pairBytes[key] = (rx: rx, tx: tx);
    _lastSampleAtMs = now;
  }

  TrafficSessionRecord? finishSession() {
    if (!_active) return null;
    final wanRx = _wanRxBytes;
    final wanTx = _wanTxBytes;
    final localRx = _localRxBytes;
    final localTx = _localTxBytes;
    final rx = wanRx + localRx;
    final tx = wanTx + localTx;
    final endedAt = nowMs();
    _active = false;
    _wanRxBytes = 0;
    _wanTxBytes = 0;
    _localRxBytes = 0;
    _localTxBytes = 0;
    _pairBytes.clear();
    rxBytesPerSec = 0;
    txBytesPerSec = 0;
    if (rx + tx <= 0) return null;
    return TrafficSessionRecord(
      id: _sessionId,
      hostLabel: _hostLabel,
      hostId: _hostId,
      startedAtMs: _startedAtMs,
      endedAtMs: endedAt,
      engineMode: _engineMode,
      route: _route,
      rxBytes: rx,
      txBytes: tx,
      wanRxBytes: wanRx,
      wanTxBytes: wanTx,
      localRxBytes: localRx,
      localTxBytes: localTx,
    );
  }
}

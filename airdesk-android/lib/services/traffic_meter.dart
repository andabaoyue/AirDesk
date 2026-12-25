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
  });

  int get totalBytes => rxBytes + txBytes;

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
      };

  static TrafficSessionRecord? fromJson(dynamic raw) {
    if (raw is! Map) return null;
    final rx = ((raw['rxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
    final tx = ((raw['txBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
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
    );
  }
}

class TrafficStatsStoreData {
  final int lifetimeRxBytes;
  final int lifetimeTxBytes;
  final List<TrafficSessionRecord> sessions;

  const TrafficStatsStoreData({
    this.lifetimeRxBytes = 0,
    this.lifetimeTxBytes = 0,
    this.sessions = const [],
  });

  int get lifetimeTotalBytes => lifetimeRxBytes + lifetimeTxBytes;

  Map<String, dynamic> toJson() => {
        'lifetimeRxBytes': lifetimeRxBytes,
        'lifetimeTxBytes': lifetimeTxBytes,
        'sessions': sessions.map((s) => s.toJson()).toList(),
      };

  factory TrafficStatsStoreData.fromJson(dynamic raw) {
    if (raw is! Map) return const TrafficStatsStoreData();
    final rx = ((raw['lifetimeRxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
    final tx = ((raw['lifetimeTxBytes'] as num?)?.round() ?? 0).clamp(0, 1 << 60);
    final listRaw = raw['sessions'];
    final sessions = <TrafficSessionRecord>[];
    if (listRaw is List) {
      for (final item in listRaw) {
        final rec = TrafficSessionRecord.fromJson(item);
        if (rec != null) sessions.add(rec);
        if (sessions.length >= 100) break;
      }
    }
    return TrafficStatsStoreData(
      lifetimeRxBytes: rx,
      lifetimeTxBytes: tx,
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

  int _baseRxBytes = 0;
  int _baseTxBytes = 0;
  final Map<String, ({int rx, int tx})> _pairBytes = {};

  int _lastSampleAtMs = 0;

  double rxBytesPerSec = 0;
  double txBytesPerSec = 0;

  TrafficMeter({int Function()? nowMs})
      : nowMs = nowMs ?? (() => DateTime.now().millisecondsSinceEpoch);

  bool get active => _active;
  int get rxBytes => _baseRxBytes + _pairBytes.values.fold(0, (acc, e) => acc + e.rx);
  int get txBytes => _baseTxBytes + _pairBytes.values.fold(0, (acc, e) => acc + e.tx);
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
    _baseRxBytes = 0;
    _baseTxBytes = 0;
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
    for (final e in _pairBytes.values) {
      _baseRxBytes += e.rx;
      _baseTxBytes += e.tx;
    }
    _pairBytes.clear();
    _lastSampleAtMs = nowMs();
    rxBytesPerSec = 0;
    txBytesPerSec = 0;
  }

  void updateCounters(int rawRxBytes, int rawTxBytes, {String pairId = ''}) {
    if (!_active) return;
    final now = nowMs();
    final rx = rawRxBytes < 0 ? 0 : rawRxBytes;
    final tx = rawTxBytes < 0 ? 0 : rawTxBytes;
    final key = pairId.trim().isNotEmpty ? pairId.trim() : '__default__';
    final prev = _pairBytes[key];
    if (prev != null && (rx < prev.rx || tx < prev.tx)) {
      _baseRxBytes += prev.rx;
      _baseTxBytes += prev.tx;
      _pairBytes[key] = (rx: rx, tx: tx);
      rxBytesPerSec = 0;
      txBytesPerSec = 0;
      _lastSampleAtMs = now;
      return;
    }
    final prevRx = prev?.rx ?? 0;
    final prevTx = prev?.tx ?? 0;
    final rawDtSec = (now - _lastSampleAtMs) / 1000.0;
    final dtSec = rawDtSec < 0.2 ? 0.2 : rawDtSec;
    if (_lastSampleAtMs > 0) {
      rxBytesPerSec = ((rx - prevRx) / dtSec).clamp(0.0, double.infinity);
      txBytesPerSec = ((tx - prevTx) / dtSec).clamp(0.0, double.infinity);
    }
    _pairBytes[key] = (rx: rx, tx: tx);
    _lastSampleAtMs = now;
  }

  TrafficSessionRecord? finishSession() {
    if (!_active) return null;
    final rx = rxBytes;
    final tx = txBytes;
    final endedAt = nowMs();
    _active = false;
    _baseRxBytes = 0;
    _baseTxBytes = 0;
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
    );
  }
}

enum JitterBufferAction {
  softReclamp,
  hardEscalate,
}

class JitterBufferProfile {
  final int softMs;
  final int hardMs;
  final int healthyMs;
  final int softCooldownMs;
  final int hardCooldownMs;

  const JitterBufferProfile({
    required this.softMs,
    required this.hardMs,
    required this.healthyMs,
    this.softCooldownMs = 6000,
    this.hardCooldownMs = 20000,
  });

  static const lan = JitterBufferProfile(
    softMs: 85,
    hardMs: 160,
    healthyMs: 45,
    softCooldownMs: 3000,
    hardCooldownMs: 8000,
  );
  static const wan = JitterBufferProfile(
    softMs: 105,
    hardMs: 195,
    healthyMs: 55,
    softCooldownMs: 3500,
    hardCooldownMs: 10000,
  );
  static const mach = JitterBufferProfile(
    softMs: 90,
    hardMs: 190,
    healthyMs: 50,
    softCooldownMs: 4000,
    hardCooldownMs: 10000,
  );
}

class JitterBufferDecision {
  final JitterBufferAction action;
  final bool jbBloated;
  final bool requestTrackRebind;
  final bool sendPli;

  const JitterBufferDecision({
    required this.action,
    required this.jbBloated,
    required this.requestTrackRebind,
    required this.sendPli,
  });
}

/// Pure Dart port of desktop `jitter-buffer-guard.mjs` for Android WebRTC RX self-healing
/// and `diag:rx` `jbBloated` feedback to Host ABR.
class JitterBufferGuard {
  static const int _softStreakRequired = 2;
  static const int _hardStreakRequired = 3;
  static const int _healthyStreakRequired = 3;
  static const int _softCooldownMs = 6000;
  static const int _hardCooldownMs = 20000;
  static const int _rebindCooldownMs = 30000;
  static const int _rebindThresholdMs = 600;

  int _softStreak = 0;
  int _hardStreak = 0;
  int _healthyStreak = 0;
  int _lastSoftHealAtMs = 0;
  int _lastHardHealAtMs = 0;
  int _lastRebindAtMs = 0;
  bool _jbBloated = false;
  int _healCount = 0;

  bool get jbBloated => _jbBloated;
  int get healCount => _healCount;

  void reset() {
    _softStreak = 0;
    _hardStreak = 0;
    _healthyStreak = 0;
    _lastSoftHealAtMs = 0;
    _lastHardHealAtMs = 0;
    _lastRebindAtMs = 0;
    _jbBloated = false;
    _healCount = 0;
  }

  JitterBufferDecision? evaluate({
    required bool isWan,
    required num? rxFps,
    int? jbMs,
    int? jbTargetMs,
    int? jbMinMs,
    int? nowMs,
    JitterBufferProfile? profileOverride,
  }) {
    if (rxFps == null || rxFps <= 0) return null;
    final hasAny =
        (jbMs != null && jbMs >= 0) ||
        (jbTargetMs != null && jbTargetMs >= 0) ||
        (jbMinMs != null && jbMinMs >= 0);
    if (!hasAny) return null;

    final ts = nowMs ?? DateTime.now().millisecondsSinceEpoch;
    final profile = profileOverride ?? (isWan ? JitterBufferProfile.wan : JitterBufferProfile.lan);
    final softCooldown = profile.softCooldownMs > 0 ? profile.softCooldownMs : _softCooldownMs;
    final hardCooldown = profile.hardCooldownMs > 0 ? profile.hardCooldownMs : _hardCooldownMs;
    final realJbClean = jbMs != null && jbMs >= 0 && jbMs <= 30;
    final observedMs = realJbClean
        ? jbMs
        : ((jbMs ?? 0) > (jbTargetMs ?? 0) ? (jbMs ?? 0) : (jbTargetMs ?? 0));

    if (observedMs > profile.hardMs) {
      _healthyStreak = 0;
      _softStreak += 1;
      _hardStreak += 1;

      if (_hardStreak >= _hardStreakRequired &&
          (_lastHardHealAtMs == 0 || ts - _lastHardHealAtMs >= hardCooldown)) {
        _lastHardHealAtMs = ts;
        _lastSoftHealAtMs = ts;
        _hardStreak = 0;
        _softStreak = 0;
        _jbBloated = true;
        _healCount += 1;
        final canRebind = observedMs > _rebindThresholdMs &&
            (_lastRebindAtMs == 0 || ts - _lastRebindAtMs >= _rebindCooldownMs);
        if (canRebind) {
          _lastRebindAtMs = ts;
        }
        return JitterBufferDecision(
          action: JitterBufferAction.hardEscalate,
          jbBloated: true,
          requestTrackRebind: canRebind,
          sendPli: true,
        );
      }
    } else if (observedMs > profile.softMs) {
      _healthyStreak = 0;
      _hardStreak = 0;
      _softStreak += 1;
    } else if (observedMs <= profile.healthyMs) {
      _softStreak = 0;
      _hardStreak = 0;
      _healthyStreak += 1;
      if (_healthyStreak >= _healthyStreakRequired && _jbBloated) {
        _jbBloated = false;
        _healthyStreak = 0;
      }
      return null;
    } else {
      _softStreak = 0;
      _hardStreak = 0;
      _healthyStreak = 0;
      return null;
    }

    if (_softStreak >= _softStreakRequired &&
        (_lastSoftHealAtMs == 0 || ts - _lastSoftHealAtMs >= softCooldown)) {
      _lastSoftHealAtMs = ts;
      _softStreak = 0;
      _healCount += 1;
      return JitterBufferDecision(
        action: JitterBufferAction.softReclamp,
        jbBloated: _jbBloated,
        requestTrackRebind: false,
        sendPli: true,
      );
    }

    return null;
  }
}

/// Computes elapsed seconds between two WebRTC `StatsReport.timestamp` values.
/// Android `flutter_webrtc` reports libwebrtc timestamps in microseconds (~1e15),
/// while web/iOS report milliseconds (~1e12). Normalizes both to seconds.
double computeStatsDeltaSeconds(double currentTs, double prevTs) {
  final rawDt = currentTs - prevTs;
  if (rawDt <= 0) return 0.0;
  if (currentTs > 1e14 || rawDt > 100000.0) {
    return rawDt / 1000000.0;
  }
  return rawDt / 1000.0;
}

import 'dart:math' as math;

import '../models/airdesk_models.dart';

class PhoneAspectPickResult {
  final HostDisplayMode? mode;
  final bool exactAspectMatch;
  final String honestNotice;

  const PhoneAspectPickResult({
    required this.mode,
    required this.exactAspectMatch,
    this.honestNotice = '',
  });
}

class GroupedDisplayModes {
  final List<HostDisplayMode> commonModes;
  final List<HostDisplayMode> allModes;

  const GroupedDisplayModes({
    required this.commonModes,
    required this.allModes,
  });
}

/// Preferred refresh rate selector for phone remote control:
/// 1) 60Hz first, then 59Hz (Windows 59.94Hz EDID truncation)
/// 2) Closest to 60Hz among >= 50Hz candidates (avoids wasting decode/power on 144Hz+)
/// 3) Fallback to highest available refresh rate
HostDisplayMode? pickPreferredRefreshRate(List<HostDisplayMode> sameResModes) {
  if (sameResModes.isEmpty) return null;
  final sorted = List<HostDisplayMode>.from(sameResModes);
  sorted.sort((a, b) {
    final a5960 = a.refreshRate >= 59 && a.refreshRate <= 60;
    final b5960 = b.refreshRate >= 59 && b.refreshRate <= 60;
    if (a5960 != b5960) return a5960 ? -1 : 1;
    if (a5960 && b5960 && a.refreshRate != b.refreshRate) {
      if (a.refreshRate == 60) return -1;
      if (b.refreshRate == 60) return 1;
      return b.refreshRate.compareTo(a.refreshRate);
    }

    final aGe50 = a.refreshRate >= 50;
    final bGe50 = b.refreshRate >= 50;
    if (aGe50 != bGe50) return aGe50 ? -1 : 1;
    if (aGe50 && bGe50) {
      final aDist = (a.refreshRate - 60).abs();
      final bDist = (b.refreshRate - 60).abs();
      if (aDist != bDist) return aDist.compareTo(bDist);
    }
    return b.refreshRate.compareTo(a.refreshRate);
  });
  return sorted.first;
}

Map<String, List<HostDisplayMode>> _groupByResolution(List<HostDisplayMode> modes) {
  final map = <String, List<HostDisplayMode>>{};
  for (final m in modes) {
    if (m.width < 800 || m.height < 600) continue;
    final k = '${m.width}x${m.height}';
    map.putIfAbsent(k, () => <HostDisplayMode>[]).add(m);
  }
  return map;
}

/// Preset 1: Touch-friendly quick resolution for phone screens.
/// - Identifies host aspect family (16:9 vs 16:10 vs other)
/// - Skips 720p/800p when hostScaleFactor >= 1.5 to prevent clipped Windows dialogs
/// - Applies 59~60Hz refresh rate preference
HostDisplayMode? pickTouchFriendlyMode({
  required List<HostDisplayMode> modes,
  HostDisplayMode? currentMode,
  double hostScaleFactor = 1.0,
}) {
  final byRes = _groupByResolution(modes);
  if (byRes.isEmpty) return null;

  final uniqueResBestHz = byRes.values
      .map(pickPreferredRefreshRate)
      .whereType<HostDisplayMode>()
      .toList();
  if (uniqueResBestHz.isEmpty) return null;

  // Determine host screen aspect ratio from currentMode or highest-res mode.
  final refMode = currentMode ??
      (List<HostDisplayMode>.from(uniqueResBestHz)
            ..sort((a, b) => (b.width * b.height).compareTo(a.width * a.height)))
          .first;
  final hostAspect = refMode.aspectRatio;
  final highDpi = hostScaleFactor >= 1.5;

  HostDisplayMode? findByDims(int w, int h) {
    final list = byRes['${w}x$h'];
    if (list == null || list.isEmpty) return null;
    return pickPreferredRefreshRate(list);
  }

  List<(int, int)> priorityList = const [];
  if (hostAspect >= 1.70 && hostAspect <= 1.85) {
    // 16:9 family
    priorityList = highDpi
        ? const [(1600, 900), (1920, 1080), (1280, 720)]
        : const [(1600, 900), (1280, 720), (1920, 1080)];
  } else if (hostAspect >= 1.52 && hostAspect <= 1.69) {
    // 16:10 family
    priorityList = highDpi
        ? const [(1440, 900), (1920, 1200), (1680, 1050), (1280, 800)]
        : const [(1440, 900), (1280, 800), (1920, 1200), (1680, 1050)];
  }

  for (final (w, h) in priorityList) {
    final hit = findByDims(w, h);
    if (hit != null) return hit;
  }

  // Other aspect ratios (21:9, 4:3, 3:2) or non-standard EDIDs:
  // Filter modes within 3% of hostAspect first.
  final sameAspect = uniqueResBestHz
      .where((m) => (m.aspectRatio - hostAspect).abs() / hostAspect <= 0.03)
      .toList();
  final pool = sameAspect.isNotEmpty ? sameAspect : uniqueResBestHz;

  int bucketScore(HostDisplayMode m) {
    if (m.height >= 800 && m.height <= 960) {
      if (highDpi && m.height <= 800) return 2;
      return 0;
    }
    if (m.height >= 720 && m.height < 800) {
      return highDpi ? 3 : 1;
    }
    if (m.height > 960 && m.height <= 1080) {
      return highDpi ? 1 : 2;
    }
    if (m.height > 1080 && m.height <= 1200) {
      return highDpi ? 2 : 3;
    }
    return 4;
  }

  pool.sort((a, b) {
    final sa = bucketScore(a);
    final sb = bucketScore(b);
    if (sa != sb) return sa.compareTo(sb);
    final da = (a.height - 900).abs();
    final db = (b.height - 900).abs();
    if (da != db) return da.compareTo(db);
    return b.width.compareTo(a.width);
  });

  return pool.first;
}

String _formatRatioLabel(double aspect) {
  if ((aspect - 20 / 9).abs() <= 0.08) return '20:9';
  if ((aspect - 21 / 9).abs() <= 0.08) return '21:9';
  if ((aspect - 19.5 / 9).abs() <= 0.06) return '19.5:9';
  if ((aspect - 16 / 9).abs() <= 0.04) return '16:9';
  if ((aspect - 16 / 10).abs() <= 0.04) return '16:10';
  return '${aspect.toStringAsFixed(2)}:1';
}

/// Preset 2: Match phone landscape aspect ratio (capped at <=1080p/1200p for readability),
/// with honest fallback notice when host EDID lacks 20:9 / ultrawide modes.
PhoneAspectPickResult pickPhoneAspectMode({
  required List<HostDisplayMode> modes,
  required double phoneWidthPx,
  required double phoneHeightPx,
  ViewScaleMode scaleMode = ViewScaleMode.adaptiveFill,
  double fillRatio = 1.0,
}) {
  final byRes = _groupByResolution(modes);
  if (byRes.isEmpty) {
    return const PhoneAspectPickResult(
      mode: null,
      exactAspectMatch: false,
      honestNotice: '',
    );
  }

  final uniqueResBestHz = byRes.values
      .map(pickPreferredRefreshRate)
      .whereType<HostDisplayMode>()
      .toList();

  final longSide = math.max(phoneWidthPx, phoneHeightPx);
  final shortSide = math.max(1.0, math.min(phoneWidthPx, phoneHeightPx));
  final phoneAspect = longSide > 0 ? longSide / shortSide : 16 / 9;

  // Cap resolution at 1080p (or 1920x1200 for 16:10) so text remains legible on phone.
  var legiblePool = uniqueResBestHz
      .where((m) => m.height <= 1080 || (m.height <= 1200 && m.width <= 1920))
      .toList();
  if (legiblePool.isEmpty) {
    // All modes are >1080p: pick the smallest available resolution as fallback pool.
    legiblePool = List<HostDisplayMode>.from(uniqueResBestHz)
      ..sort((a, b) => (a.width * a.height).compareTo(b.width * b.height));
    legiblePool = [legiblePool.first];
  }

  final exactMatches = legiblePool
      .where((m) => (m.aspectRatio - phoneAspect).abs() / phoneAspect <= 0.02)
      .toList();

  if (exactMatches.isNotEmpty) {
    exactMatches.sort((a, b) => (b.width * b.height).compareTo(a.width * a.height));
    return PhoneAspectPickResult(
      mode: exactMatches.first,
      exactAspectMatch: true,
      honestNotice: '',
    );
  }

  // Honest fallback: pick closest aspect ratio, then highest legible clarity.
  final fallbackPool = List<HostDisplayMode>.from(legiblePool);
  fallbackPool.sort((a, b) {
    final da = (a.aspectRatio - phoneAspect).abs();
    final db = (b.aspectRatio - phoneAspect).abs();
    if ((da - db).abs() > 0.005) return da.compareTo(db);
    return (b.width * b.height).compareTo(a.width * a.height);
  });

  final chosen = fallbackPool.first;
  final phoneRatioText = _formatRatioLabel(phoneAspect);
  final isFullAdaptive =
      scaleMode == ViewScaleMode.adaptiveFill && fillRatio >= 0.95;
  final honestNotice = isFullAdaptive
      ? '宿主机未提供 $phoneRatioText 模式，已匹配 ${chosen.resolutionLabel}（当前已开启自适应铺满）'
      : '宿主机未提供 $phoneRatioText 模式，已匹配 ${chosen.resolutionLabel}，可在下方「自适应铺满」调节填充度去黑边';

  return PhoneAspectPickResult(
    mode: chosen,
    exactAspectMatch: false,
    honestNotice: honestNotice,
  );
}

const Set<(int, int)> _commonResolutionWhitelist = {
  (1280, 720),
  (1280, 800),
  (1440, 900),
  (1600, 900),
  (1680, 1050),
  (1920, 1080),
  (1920, 1200),
  (2560, 1440),
  (2560, 1600),
};

/// Groups host modes into Common (deduplicated by resolution, preferred Hz,
/// always including currentMode and originalMode) and All (full list sorted desc).
GroupedDisplayModes groupDisplayModes({
  required List<HostDisplayMode> modes,
  HostDisplayMode? currentMode,
  HostDisplayMode? originalMode,
}) {
  final valid = modes.where((m) => m.width >= 800 && m.height >= 600).toList();
  final byRes = _groupByResolution(valid);

  final commonMap = <String, HostDisplayMode>{};
  for (final entry in byRes.entries) {
    final sample = entry.value.first;
    if (_commonResolutionWhitelist.contains((sample.width, sample.height))) {
      final preferred = pickPreferredRefreshRate(entry.value);
      if (preferred != null) {
        commonMap[preferred.key] = preferred;
      }
    }
  }

  void ensureIncluded(HostDisplayMode? m) {
    if (m == null || m.width < 800 || m.height < 600) return;
    if (commonMap.values.any((existing) => existing.sameMode(m))) return;
    commonMap[m.key] = m;
  }

  ensureIncluded(currentMode);
  ensureIncluded(originalMode);

  final commonList = commonMap.values.toList()
    ..sort((a, b) {
      if (a.width != b.width) return a.width.compareTo(b.width);
      if (a.height != b.height) return a.height.compareTo(b.height);
      return a.refreshRate.compareTo(b.refreshRate);
    });

  final allList = List<HostDisplayMode>.from(valid)
    ..sort((a, b) {
      if (a.width != b.width) return b.width.compareTo(a.width);
      if (a.height != b.height) return b.height.compareTo(a.height);
      return b.refreshRate.compareTo(a.refreshRate);
    });

  return GroupedDisplayModes(
    commonModes: commonList,
    allModes: allList,
  );
}

/// Monotonic Stopwatch-based countdown immune to cross-device clock skew.
class DisplayConfirmClock {
  final int totalMs;
  final int Function() _elapsedMsProvider;

  DisplayConfirmClock({
    required int confirmRemainingMs,
    int Function()? elapsedMsProvider,
  })  : totalMs =
            (confirmRemainingMs > 0 ? confirmRemainingMs : 15000).clamp(1000, 30000),
        _elapsedMsProvider =
            elapsedMsProvider ?? _defaultElapsedProvider(Stopwatch()..start());

  static int Function() _defaultElapsedProvider(Stopwatch sw) =>
      () => sw.elapsedMilliseconds;

  int get remainingMs {
    final elapsed = _elapsedMsProvider();
    return math.max(0, totalMs - math.max(0, elapsed));
  }

  int get remainingSeconds => (remainingMs / 1000).ceil();

  bool get isExpired => remainingMs <= 0;
}

String formatDisplayModeError(String code) {
  switch (code) {
    case 'control_disabled':
      return '当前为只读观看模式，无法修改电脑分辨率';
    case 'ephemeral_forbidden':
      return '临时单次授权会话禁止修改电脑分辨率';
    case 'unsupported_platform':
      return '仅支持 Windows 被控端修改分辨率';
    case 'data_only_session':
      return '当前为纯数据会话，不支持修改分辨率';
    case 'no_active_session':
      return '当前无活跃会话，无法修改分辨率';
    case 'helper_timeout':
    case 'helper_unavailable':
      return '电脑端辅助进程响应超时，请重试';
    case 'invalid_mode':
      return '无效的分辨率参数';
    case 'enum_failed':
      return '获取电脑分辨率列表失败，请刷新重试';
    case 'set_mode_failed':
      return '电脑端应用新分辨率失败';
    default:
      return code.isEmpty ? '操作失败，请重试' : '分辨率操作失败（$code）';
  }
}

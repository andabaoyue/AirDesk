import 'dart:math' as math;
import 'package:flutter/widgets.dart';

enum AirDeskWindowClass { compact, medium, expanded }

class AirDeskLayoutMetrics {
  final Size size;
  final AirDeskWindowClass windowClass;
  final bool isTabletDevice;
  final bool useTwoPane;
  final bool isSplitScreenNarrow;
  final double leftPaneWidth;
  final double settingsNavWidth;
  final double slashCircleDiameter;
  final double stageDrawerWidth;
  final bool stageDrawerFloating;
  final double touchpadGainScale;

  const AirDeskLayoutMetrics({
    required this.size,
    required this.windowClass,
    required this.isTabletDevice,
    required this.useTwoPane,
    required this.isSplitScreenNarrow,
    required this.leftPaneWidth,
    required this.settingsNavWidth,
    required this.slashCircleDiameter,
    required this.stageDrawerWidth,
    required this.stageDrawerFloating,
    required this.touchpadGainScale,
  });

  static bool isCurrentDeviceTablet() {
    try {
      final views = WidgetsBinding.instance.platformDispatcher.views;
      if (views.isEmpty) return false;
      final first = views.first;
      final dpr = first.devicePixelRatio > 0 ? first.devicePixelRatio : 1.0;
      return fromSize(first.physicalSize / dpr).isTabletDevice;
    } catch (_) {
      return false;
    }
  }

  static AirDeskLayoutMetrics fromSize(Size size) {
    final width = size.width;
    final height = size.height;
    final shortest = math.min(width, height);

    final AirDeskWindowClass windowClass;
    if (width >= 840 && shortest >= 520) {
      windowClass = AirDeskWindowClass.expanded;
    } else if (width >= 600) {
      windowClass = AirDeskWindowClass.medium;
    } else {
      windowClass = AirDeskWindowClass.compact;
    }

    final isTabletDevice = shortest >= 600;
    final useTwoPane = width >= 720 && shortest >= 520;
    final isSplitScreenNarrow = width < 600 && height > 600;

    final leftPaneWidth = (width * 0.42).clamp(340.0, 440.0).toDouble();
    final settingsNavWidth = (width * 0.32).clamp(268.0, 320.0).toDouble();
    final slashCircleDiameter = useTwoPane
        ? 248.0
        : (width < 360 ? 204.0 : 220.0);

    final stageDrawerFloating = width >= 720;
    final stageDrawerWidth = stageDrawerFloating
        ? math.min(388.0, math.max(320.0, width * 0.42))
        : (width < 520
            ? math.min(340.0, width * 0.84)
            : math.min(360.0, math.max(304.0, width * 0.56)));

    final touchpadGainScale = (width / 800.0).clamp(0.9, 1.45).toDouble();

    return AirDeskLayoutMetrics(
      size: size,
      windowClass: windowClass,
      isTabletDevice: isTabletDevice,
      useTwoPane: useTwoPane,
      isSplitScreenNarrow: isSplitScreenNarrow,
      leftPaneWidth: leftPaneWidth,
      settingsNavWidth: settingsNavWidth,
      slashCircleDiameter: slashCircleDiameter,
      stageDrawerWidth: stageDrawerWidth,
      stageDrawerFloating: stageDrawerFloating,
      touchpadGainScale: touchpadGainScale,
    );
  }
}

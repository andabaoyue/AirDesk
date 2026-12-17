import 'dart:math' as math;
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../../models/airdesk_models.dart';
import '../../theme/airdesk_theme.dart';

class EngineModeSlashCircle extends StatelessWidget {
  final EngineMode mode;
  final ValueChanged<EngineMode> onSelectMode;
  final bool enabled;
  final double? diameterOverride;

  const EngineModeSlashCircle({
    super.key,
    required this.mode,
    required this.onSelectMode,
    this.enabled = true,
    this.diameterOverride,
  });

  static const double slashAngleDeg = 56.0;
  static const double deadZoneHalfDp = 6.0;

  static final double _slashRad = slashAngleDeg * math.pi / 180.0;
  static final double _slashSin = math.sin(_slashRad);
  static final double _slashCos = math.cos(_slashRad);

  /// Pure geometric hit-test for the seamless 56° `/` (top-right to bottom-left) split circle.
  /// Returns null when the tap is outside the circle or inside the 6dp seam dead-zone.
  static EngineMode? hitTestSector(Offset localPosition, double diameter) {
    final radius = diameter / 2.0;
    final dx = localPosition.dx - radius;
    final dy = localPosition.dy - radius;
    final distFromCenter = math.sqrt(dx * dx + dy * dy);
    if (distFromCenter > radius) return null;

    // Unit normal pointing toward bottom-right for 56° `/` through center: (+sin56°, +cos56°).
    final signedNormal = dx * _slashSin + dy * _slashCos;
    if (signedNormal.abs() < deadZoneHalfDp) return null;
    return signedNormal < 0 ? EngineMode.cruise : EngineMode.mach;
  }

  /// Soft desaturation + slight dim matrix for unselected character portrait.
  static ColorFilter _unselectedPortraitFilter(bool isDark) {
    final s = 0.50;
    final b = isDark ? 0.72 : 0.88;
    final inv = 1.0 - s;
    const rLum = 0.2126;
    const gLum = 0.7152;
    const bLum = 0.0722;
    return ColorFilter.matrix(<double>[
      (rLum * inv + s) * b, gLum * inv * b, bLum * inv * b, 0, 0,
      rLum * inv * b, (gLum * inv + s) * b, bLum * inv * b, 0, 0,
      rLum * inv * b, gLum * inv * b, (bLum * inv + s) * b, 0, 0,
      0, 0, 0, 1, 0,
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final screenW = MediaQuery.sizeOf(context).width;
    final diameter = diameterOverride ?? (screenW < 360 ? 204.0 : 220.0);
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    final animDuration = reduceMotion ? Duration.zero : const Duration(milliseconds: 220);

    final cruiseSelected = mode == EngineMode.cruise;
    final machSelected = mode == EngineMode.mach;

    final cruiseAccent = isDark ? AirDeskColors.dark.accent : AirDeskColors.light.accent;
    final machAccent = isDark ? AirDeskColors.darkMach.accent : AirDeskColors.lightMach.accent;

    // Scheme A radial backlight palettes (dark & light)
    final Color cruiseInner = isDark
        ? (cruiseSelected ? const Color(0xFF285592) : const Color(0xFF1D283A))
        : (cruiseSelected ? const Color(0xFFEBF4FF) : const Color(0xFFF2F5F9));
    final Color cruiseOuter = isDark
        ? (cruiseSelected ? const Color(0xFF0E1C34) : const Color(0xFF131822))
        : (cruiseSelected ? const Color(0xFFBCD7F6) : const Color(0xFFE4EAF1));

    final Color machInner = isDark
        ? (machSelected ? const Color(0xFF78381B) : const Color(0xFF251E2A))
        : (machSelected ? const Color(0xFFFFF3E8) : const Color(0xFFF7F5F2));
    final Color machOuter = isDark
        ? (machSelected ? const Color(0xFF241621) : const Color(0xFF17141D))
        : (machSelected ? const Color(0xFFFCCFA8) : const Color(0xFFECEAE6));

    final chulanAsset = cruiseSelected
        ? 'assets/modes/chulan_smile.png'
        : 'assets/modes/chulan_normal.png';
    final hakimiAsset = machSelected
        ? 'assets/modes/hakimi_smile.webp'
        : 'assets/modes/hakimi_normal.webp';

    final chulanW = diameter * 0.51;
    final chulanH = chulanW * 1.36;
    final hakimiSize = diameter * 0.57;

    Widget chulanImg = Image.asset(
      chulanAsset,
      width: chulanW,
      height: chulanH,
      fit: BoxFit.contain,
      filterQuality: FilterQuality.none,
      gaplessPlayback: true,
      errorBuilder: (_, _, _) => const SizedBox.shrink(),
    );
    if (!cruiseSelected) {
      chulanImg = ColorFiltered(
        colorFilter: _unselectedPortraitFilter(isDark),
        child: chulanImg,
      );
    }

    Widget hakimiImg = Image.asset(
      hakimiAsset,
      width: hakimiSize,
      height: hakimiSize,
      fit: BoxFit.contain,
      filterQuality: FilterQuality.medium,
      gaplessPlayback: true,
      errorBuilder: (_, _, _) => const SizedBox.shrink(),
    );
    if (!machSelected) {
      hakimiImg = ColorFiltered(
        colorFilter: _unselectedPortraitFilter(isDark),
        child: hakimiImg,
      );
    }

    return Semantics(
      container: true,
      label: '运行模式切换，当前为${mode.fullTitle}',
      child: Center(
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTapUp: enabled
              ? (details) {
                  final target = hitTestSector(details.localPosition, diameter);
                  if (target != null && target != mode) {
                    onSelectMode(target);
                  }
                }
              : null,
          child: SizedBox(
            width: diameter,
            height: diameter,
            child: Stack(
              clipBehavior: Clip.hardEdge,
              children: [
                // Upper-left sector: 巡航 · Cruise (Chulan pixel portrait)
                Positioned.fill(
                  child: Semantics(
                    button: true,
                    selected: cruiseSelected,
                    label: '巡航 Cruise',
                    child: ClipPath(
                      clipper: const _SlashSectorClipper(isUpperLeft: true),
                      child: AnimatedContainer(
                        duration: animDuration,
                        curve: Curves.easeOutCubic,
                        decoration: BoxDecoration(
                          gradient: RadialGradient(
                            center: const Alignment(-0.44, -0.24),
                            radius: 0.92,
                            colors: [cruiseInner, cruiseOuter],
                          ),
                        ),
                        child: Stack(
                          clipBehavior: Clip.hardEdge,
                          children: [
                            Positioned(
                              left: diameter * 0.27 - chulanW / 2,
                              top: diameter * 0.49 - chulanH / 2,
                              width: chulanW,
                              height: chulanH,
                              child: chulanImg,
                            ),
                            Positioned(
                              left: diameter * 0.23,
                              top: diameter * 0.595,
                              child: FractionalTranslation(
                                translation: const Offset(-0.5, -0.5),
                                child: _ModePillBadge(
                                  titleZh: '巡航',
                                  titleEn: 'Cruise',
                                  isDark: isDark,
                                  active: cruiseSelected,
                                  accentColor: cruiseAccent,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
                // Lower-right sector: 音爆 · Mach (Hajimi HD portrait)
                Positioned.fill(
                  child: Semantics(
                    button: true,
                    selected: machSelected,
                    label: '音爆 Mach',
                    child: ClipPath(
                      clipper: const _SlashSectorClipper(isUpperLeft: false),
                      child: AnimatedContainer(
                        duration: animDuration,
                        curve: Curves.easeOutCubic,
                        decoration: BoxDecoration(
                          gradient: RadialGradient(
                            center: const Alignment(0.44, 0.24),
                            radius: 0.92,
                            colors: [machInner, machOuter],
                          ),
                        ),
                        child: Stack(
                          clipBehavior: Clip.hardEdge,
                          children: [
                            Positioned(
                              left: diameter * 0.70 - hakimiSize / 2,
                              top: diameter * 0.67 - hakimiSize / 2,
                              width: hakimiSize,
                              height: hakimiSize,
                              child: hakimiImg,
                            ),
                            Positioned(
                              left: diameter * 0.64,
                              top: diameter * 0.77,
                              child: FractionalTranslation(
                                translation: const Offset(-0.5, -0.5),
                                child: _ModePillBadge(
                                  titleZh: '音爆',
                                  titleEn: 'Mach',
                                  isDark: isDark,
                                  active: machSelected,
                                  accentColor: machAccent,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
                // Unified outer ring + selected half-arc + crisp 56° diagonal divider
                IgnorePointer(
                  child: CustomPaint(
                    size: Size(diameter, diameter),
                    painter: _UnifiedSlashRingPainter(
                      isDark: isDark,
                      cruiseSelected: cruiseSelected,
                      accentColor: cruiseSelected ? cruiseAccent : machAccent,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _ModePillBadge extends StatelessWidget {
  final String titleZh;
  final String titleEn;
  final bool isDark;
  final bool active;
  final Color accentColor;

  const _ModePillBadge({
    required this.titleZh,
    required this.titleEn,
    required this.isDark,
    required this.active,
    required this.accentColor,
  });

  @override
  Widget build(BuildContext context) {
    final bgColor = isDark
        ? (active ? const Color(0xD60E121A) : const Color(0xB212141A))
        : (active ? const Color(0xE8FFFFFF) : const Color(0xC8F8FAFC));
    final borderColor = active
        ? accentColor.withValues(alpha: isDark ? 0.82 : 0.78)
        : (isDark ? const Color(0x2EFFFFFF) : const Color(0x24111318));
    final zhColor = isDark
        ? (active ? const Color(0xFFF8FAFC) : const Color(0xE0BAC2D0))
        : (active ? const Color(0xFF111318) : const Color(0xE05F6C7E));
    final enColor = active
        ? (isDark ? accentColor.withValues(alpha: 0.95) : accentColor)
        : (isDark ? const Color(0xD28E96A6) : const Color(0xD2788494));

    final clampedScaler = MediaQuery.textScalerOf(context).clamp(
      minScaleFactor: 0.9,
      maxScaleFactor: 1.05,
    );

    return MediaQuery(
      data: MediaQuery.of(context).copyWith(textScaler: clampedScaler),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(
          color: bgColor,
          borderRadius: BorderRadius.circular(999),
          border: Border.all(color: borderColor, width: active ? 1.3 : 1.0),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.baseline,
          textBaseline: TextBaseline.alphabetic,
          children: [
            Text(
              titleZh,
              style: TextStyle(
                fontSize: 11,
                fontWeight: FontWeight.w700,
                color: zhColor,
                height: 1.1,
              ),
            ),
            const SizedBox(width: 3.5),
            Text(
              titleEn,
              style: TextStyle(
                fontSize: 8.5,
                fontWeight: FontWeight.w600,
                color: enColor,
                height: 1.1,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _SlashSectorClipper extends CustomClipper<Path> {
  final bool isUpperLeft;

  const _SlashSectorClipper({required this.isUpperLeft});

  @override
  Path getClip(Size size) {
    final radius = math.min(size.width, size.height) / 2.0;
    final center = Offset(size.width / 2.0, size.height / 2.0);
    final circlePath = Path()..addOval(Rect.fromCircle(center: center, radius: radius));

    final cot56 = EngineModeSlashCircle._slashCos / EngineModeSlashCircle._slashSin;
    final topX = center.dx + center.dy * cot56;
    final botX = center.dx - (size.height - center.dy) * cot56;

    final halfPlane = Path();
    if (isUpperLeft) {
      halfPlane.moveTo(0, 0);
      halfPlane.lineTo(topX, 0);
      halfPlane.lineTo(botX, size.height);
      halfPlane.lineTo(0, size.height);
      halfPlane.close();
    } else {
      halfPlane.moveTo(topX, 0);
      halfPlane.lineTo(size.width, 0);
      halfPlane.lineTo(size.width, size.height);
      halfPlane.lineTo(botX, size.height);
      halfPlane.close();
    }
    return Path.combine(PathOperation.intersect, circlePath, halfPlane);
  }

  @override
  bool shouldReclip(covariant _SlashSectorClipper oldClipper) {
    return oldClipper.isUpperLeft != isUpperLeft;
  }
}

class _UnifiedSlashRingPainter extends CustomPainter {
  final bool isDark;
  final bool cruiseSelected;
  final Color accentColor;

  const _UnifiedSlashRingPainter({
    required this.isDark,
    required this.cruiseSelected,
    required this.accentColor,
  });

  @override
  void paint(Canvas canvas, Size size) {
    final radius = math.min(size.width, size.height) / 2.0 - 1.2;
    final center = Offset(size.width / 2.0, size.height / 2.0);
    final rect = Rect.fromCircle(center: center, radius: radius);

    // Subtle full outer ring
    final baseRingPaint = Paint()
      ..color = isDark ? const Color(0x2EFFFFFF) : const Color(0x24111318)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.4;
    canvas.drawCircle(center, radius, baseRingPaint);

    // Highlighted 180° arc on selected half (0 rad = 3 o'clock, clockwise)
    final startAngle = cruiseSelected
        ? math.pi - EngineModeSlashCircle._slashRad
        : -EngineModeSlashCircle._slashRad;
    final activeArcPaint = Paint()
      ..color = accentColor
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.4
      ..strokeCap = StrokeCap.round;
    canvas.drawArc(rect, startAngle, math.pi, false, activeArcPaint);

    // Crisp 56° diagonal divider line flush to circle rim
    final dx = radius * EngineModeSlashCircle._slashCos;
    final dy = radius * EngineModeSlashCircle._slashSin;
    final slashPaint = Paint()
      ..color = accentColor.withValues(alpha: 0.92)
      ..strokeWidth = 1.8
      ..strokeCap = StrokeCap.round;
    canvas.drawLine(
      Offset(center.dx - dx, center.dy + dy),
      Offset(center.dx + dx, center.dy - dy),
      slashPaint,
    );
  }

  @override
  bool shouldRepaint(covariant _UnifiedSlashRingPainter oldDelegate) {
    return oldDelegate.isDark != isDark ||
        oldDelegate.cruiseSelected != cruiseSelected ||
        oldDelegate.accentColor != accentColor;
  }
}

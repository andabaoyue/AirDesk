import 'dart:math' as math;
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../../models/airdesk_models.dart';
import '../../theme/airdesk_theme.dart';

class EngineModeSlashCircle extends StatelessWidget {
  final EngineMode mode;
  final ValueChanged<EngineMode> onSelectMode;
  final bool enabled;

  const EngineModeSlashCircle({
    super.key,
    required this.mode,
    required this.onSelectMode,
    this.enabled = true,
  });

  static const double seamGapDp = 5.0;
  static const double deadZoneHalfDp = 6.0;
  static const double activeOffsetDp = 3.0;

  /// Pure geometric hit-test for the `/` (top-right to bottom-left) split circle.
  /// Returns null when the tap is outside the circle or inside the 6dp seam dead-zone.
  static EngineMode? hitTestSector(Offset localPosition, double diameter) {
    final radius = diameter / 2.0;
    final dx = localPosition.dx - radius;
    final dy = localPosition.dy - radius;
    final distFromCenter = math.sqrt(dx * dx + dy * dy);
    if (distFromCenter > radius) return null;

    // Diagonal `/` passes through (radius, radius) with equation dx + dy = 0.
    // Signed distance along normal (+1/sqrt(2), +1/sqrt(2)) is (dx + dy) / sqrt(2).
    final signedNormal = (dx + dy) / math.sqrt2;
    if (signedNormal.abs() < deadZoneHalfDp) return null;
    return signedNormal < 0 ? EngineMode.cruise : EngineMode.mach;
  }

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final screenW = MediaQuery.sizeOf(context).width;
    final diameter = screenW < 360 ? 180.0 : 192.0;
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    final animDuration = reduceMotion ? Duration.zero : const Duration(milliseconds: 240);

    final cruiseAccent = isDark ? AirDeskColors.dark.accent : AirDeskColors.light.accent;
    final cruiseSoft = isDark ? AirDeskColors.dark.accentSoft : AirDeskColors.light.accentSoft;
    final machAccent = isDark ? AirDeskColors.darkMach.accent : AirDeskColors.lightMach.accent;
    final machSoft = isDark ? AirDeskColors.darkMach.accentSoft : AirDeskColors.lightMach.accentSoft;

    final cruiseSelected = mode == EngineMode.cruise;
    final machSelected = mode == EngineMode.mach;
    final activeAccent = cruiseSelected ? cruiseAccent : machAccent;

    const unitDiag = 1.0 / math.sqrt2;
    final cruiseShift = cruiseSelected
        ? const Offset(-activeOffsetDp * unitDiag, -activeOffsetDp * unitDiag)
        : Offset.zero;
    final machShift = machSelected
        ? const Offset(activeOffsetDp * unitDiag, activeOffsetDp * unitDiag)
        : Offset.zero;

    return Semantics(
      container: true,
      label: '运行模式切换，当前为${mode.fullTitle}',
      child: Center(
        child: SizedBox(
          width: diameter + activeOffsetDp * 2,
          height: diameter + activeOffsetDp * 2,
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
                  clipBehavior: Clip.none,
                  children: [
                    // Upper-left sector: 巡航 · Cruise
                    AnimatedPositioned(
                      duration: animDuration,
                      curve: Curves.easeOutCubic,
                      left: cruiseShift.dx,
                      top: cruiseShift.dy,
                      width: diameter,
                      height: diameter,
                      child: Semantics(
                        button: true,
                        selected: cruiseSelected,
                        label: '巡航 Cruise，省流弱网稳连',
                        child: ClipPath(
                          clipper: const _SlashSectorClipper(
                            isUpperLeft: true,
                            seamGap: seamGapDp,
                          ),
                          child: AnimatedOpacity(
                            duration: animDuration,
                            opacity: cruiseSelected ? 1.0 : 0.56,
                            child: CustomPaint(
                              painter: _SectorSurfacePainter(
                                isUpperLeft: true,
                                seamGap: seamGapDp,
                                fillColor: cruiseSelected ? cruiseSoft : c.surfaceSubtle,
                                borderColor: cruiseSelected ? cruiseAccent : c.divider,
                                borderWidth: cruiseSelected ? 1.8 : 1.0,
                              ),
                              child: Align(
                                alignment: const Alignment(-0.56, -0.52),
                                child: SizedBox(
                                  width: diameter * 0.48,
                                  child: Column(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      CustomPaint(
                                        size: const Size(20, 20),
                                        painter: _PaperPlaneIconPainter(
                                          color: cruiseSelected ? cruiseAccent : c.textSecondary,
                                        ),
                                      ),
                                      const SizedBox(height: 5),
                                      Text(
                                        '巡航',
                                        style: TextStyle(
                                          fontSize: 15,
                                          fontWeight: FontWeight.w700,
                                          color: cruiseSelected ? c.textPrimary : c.textSecondary,
                                          height: 1.1,
                                        ),
                                      ),
                                      const SizedBox(height: 2),
                                      Text(
                                        'Cruise',
                                        style: TextStyle(
                                          fontSize: 10.5,
                                          fontWeight: FontWeight.w600,
                                          color: cruiseSelected ? cruiseAccent : c.textTertiary,
                                          height: 1.1,
                                        ),
                                      ),
                                      const SizedBox(height: 2),
                                      Text(
                                        '省流 · 稳连',
                                        style: TextStyle(
                                          fontSize: 9.5,
                                          color: c.textTertiary,
                                          height: 1.1,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                    // Lower-right sector: 音爆 · Mach
                    AnimatedPositioned(
                      duration: animDuration,
                      curve: Curves.easeOutCubic,
                      left: machShift.dx,
                      top: machShift.dy,
                      width: diameter,
                      height: diameter,
                      child: Semantics(
                        button: true,
                        selected: machSelected,
                        label: '音爆 Mach，满码极致原画',
                        child: ClipPath(
                          clipper: const _SlashSectorClipper(
                            isUpperLeft: false,
                            seamGap: seamGapDp,
                          ),
                          child: AnimatedOpacity(
                            duration: animDuration,
                            opacity: machSelected ? 1.0 : 0.56,
                            child: CustomPaint(
                              painter: _SectorSurfacePainter(
                                isUpperLeft: false,
                                seamGap: seamGapDp,
                                fillColor: machSelected ? machSoft : c.surfaceSubtle,
                                borderColor: machSelected ? machAccent : c.divider,
                                borderWidth: machSelected ? 1.8 : 1.0,
                              ),
                              child: Align(
                                alignment: const Alignment(0.56, 0.52),
                                child: SizedBox(
                                  width: diameter * 0.48,
                                  child: Column(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      CustomPaint(
                                        size: const Size(20, 20),
                                        painter: _MachShockwaveIconPainter(
                                          color: machSelected ? machAccent : c.textSecondary,
                                        ),
                                      ),
                                      const SizedBox(height: 5),
                                      Text(
                                        '音爆',
                                        style: TextStyle(
                                          fontSize: 15,
                                          fontWeight: FontWeight.w700,
                                          color: machSelected ? c.textPrimary : c.textSecondary,
                                          height: 1.1,
                                        ),
                                      ),
                                      const SizedBox(height: 2),
                                      Text(
                                        'Mach',
                                        style: TextStyle(
                                          fontSize: 10.5,
                                          fontWeight: FontWeight.w600,
                                          color: machSelected ? machAccent : c.textTertiary,
                                          height: 1.1,
                                        ),
                                      ),
                                      const SizedBox(height: 2),
                                      Text(
                                        '满码 · 原画',
                                        style: TextStyle(
                                          fontSize: 9.5,
                                          color: c.textTertiary,
                                          height: 1.1,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                    // Subtle accent diagonal seam light strip
                    IgnorePointer(
                      child: CustomPaint(
                        size: Size(diameter, diameter),
                        painter: _SlashSeamGlowPainter(accentColor: activeAccent),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _SlashSectorClipper extends CustomClipper<Path> {
  final bool isUpperLeft;
  final double seamGap;

  const _SlashSectorClipper({
    required this.isUpperLeft,
    required this.seamGap,
  });

  @override
  Path getClip(Size size) {
    final radius = math.min(size.width, size.height) / 2.0;
    final center = Offset(size.width / 2.0, size.height / 2.0);
    final circlePath = Path()..addOval(Rect.fromCircle(center: center, radius: radius));

    final halfGapDiag = (seamGap / 2.0) * math.sqrt2;
    final halfPlane = Path();
    if (isUpperLeft) {
      // Region where x + y <= w - halfGapDiag
      halfPlane.moveTo(-radius, -radius);
      halfPlane.lineTo(size.width + radius, -radius);
      halfPlane.lineTo(size.width - halfGapDiag, 0);
      halfPlane.lineTo(0, size.height - halfGapDiag);
      halfPlane.lineTo(-radius, size.height + radius);
      halfPlane.close();
    } else {
      // Region where x + y >= w + halfGapDiag
      halfPlane.moveTo(size.width + radius, -radius);
      halfPlane.lineTo(size.width + radius, size.height + radius);
      halfPlane.lineTo(-radius, size.height + radius);
      halfPlane.lineTo(halfGapDiag, size.height);
      halfPlane.lineTo(size.width, halfGapDiag);
      halfPlane.close();
    }
    return Path.combine(PathOperation.intersect, circlePath, halfPlane);
  }

  @override
  bool shouldReclip(covariant _SlashSectorClipper oldClipper) {
    return oldClipper.isUpperLeft != isUpperLeft || oldClipper.seamGap != seamGap;
  }
}

class _SectorSurfacePainter extends CustomPainter {
  final bool isUpperLeft;
  final double seamGap;
  final Color fillColor;
  final Color borderColor;
  final double borderWidth;

  const _SectorSurfacePainter({
    required this.isUpperLeft,
    required this.seamGap,
    required this.fillColor,
    required this.borderColor,
    required this.borderWidth,
  });

  @override
  void paint(Canvas canvas, Size size) {
    final clipper = _SlashSectorClipper(isUpperLeft: isUpperLeft, seamGap: seamGap);
    final path = clipper.getClip(size);
    final fillPaint = Paint()
      ..color = fillColor
      ..style = PaintingStyle.fill;
    canvas.drawPath(path, fillPaint);

    final strokePaint = Paint()
      ..color = borderColor
      ..style = PaintingStyle.stroke
      ..strokeWidth = borderWidth;
    canvas.drawPath(path, strokePaint);
  }

  @override
  bool shouldRepaint(covariant _SectorSurfacePainter oldDelegate) {
    return oldDelegate.fillColor != fillColor ||
        oldDelegate.borderColor != borderColor ||
        oldDelegate.borderWidth != borderWidth;
  }
}

class _SlashSeamGlowPainter extends CustomPainter {
  final Color accentColor;

  const _SlashSeamGlowPainter({required this.accentColor});

  @override
  void paint(Canvas canvas, Size size) {
    final r = math.min(size.width, size.height) / 2.0;
    final inset = r * 0.24;
    final p1 = Offset(size.width - inset, inset);
    final p2 = Offset(inset, size.height - inset);
    final paint = Paint()
      ..color = accentColor.withValues(alpha: 0.55)
      ..strokeWidth = 1.6
      ..strokeCap = StrokeCap.round;
    canvas.drawLine(p1, p2, paint);
  }

  @override
  bool shouldRepaint(covariant _SlashSeamGlowPainter oldDelegate) {
    return oldDelegate.accentColor != accentColor;
  }
}

class _PaperPlaneIconPainter extends CustomPainter {
  final Color color;

  const _PaperPlaneIconPainter({required this.color});

  @override
  void paint(Canvas canvas, Size size) {
    final p = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    final path = Path()
      ..moveTo(size.width * 0.12, size.height * 0.50)
      ..lineTo(size.width * 0.88, size.height * 0.14)
      ..lineTo(size.width * 0.62, size.height * 0.86)
      ..lineTo(size.width * 0.44, size.height * 0.56)
      ..close();
    canvas.drawPath(path, p);
    canvas.drawLine(
      Offset(size.width * 0.44, size.height * 0.56),
      Offset(size.width * 0.88, size.height * 0.14),
      p,
    );
  }

  @override
  bool shouldRepaint(covariant _PaperPlaneIconPainter oldDelegate) =>
      oldDelegate.color != color;
}

class _MachShockwaveIconPainter extends CustomPainter {
  final Color color;

  const _MachShockwaveIconPainter({required this.color});

  @override
  void paint(Canvas canvas, Size size) {
    final p = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    // Supersonic nose cone chevron + dual shock arcs
    final cone = Path()
      ..moveTo(size.width * 0.30, size.height * 0.20)
      ..lineTo(size.width * 0.84, size.height * 0.50)
      ..lineTo(size.width * 0.30, size.height * 0.80);
    canvas.drawPath(cone, p);
    canvas.drawLine(
      Offset(size.width * 0.14, size.height * 0.50),
      Offset(size.width * 0.64, size.height * 0.50),
      p,
    );
    canvas.drawArc(
      Rect.fromCircle(center: Offset(size.width * 0.42, size.height * 0.50), radius: size.width * 0.28),
      -math.pi * 0.36,
      math.pi * 0.72,
      false,
      p..strokeWidth = 1.35,
    );
  }

  @override
  bool shouldRepaint(covariant _MachShockwaveIconPainter oldDelegate) =>
      oldDelegate.color != color;
}

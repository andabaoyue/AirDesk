// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../models/airdesk_models.dart';

@immutable
class AirDeskColors extends ThemeExtension<AirDeskColors> {
  final Color canvas;
  final Color surface;
  final Color surfaceSubtle;
  final Color surfaceHover;
  final Color divider;
  final Color borderStrong;
  final Color textPrimary;
  final Color textSecondary;
  final Color textTertiary;
  final Color accent;
  final Color accentSoft;
  final Color accentText;
  final Color ok;
  final Color okSoft;
  final Color warn;
  final Color warnSoft;
  final Color danger;
  final Color dangerSoft;

  const AirDeskColors({
    required this.canvas,
    required this.surface,
    required this.surfaceSubtle,
    required this.surfaceHover,
    required this.divider,
    required this.borderStrong,
    required this.textPrimary,
    required this.textSecondary,
    required this.textTertiary,
    required this.accent,
    required this.accentSoft,
    required this.accentText,
    required this.ok,
    required this.okSoft,
    required this.warn,
    required this.warnSoft,
    required this.danger,
    required this.dangerSoft,
  });

  /// Neutral Obsidian (pure neutral charcoal, zero cold-blue Slate cast)
  static const AirDeskColors dark = AirDeskColors(
    canvas: Color(0xFF0D0E10),
    surface: Color(0xFF16171B),
    surfaceSubtle: Color(0xFF1E2026),
    surfaceHover: Color(0xFF262932),
    divider: Color(0x14FFFFFF),
    borderStrong: Color(0x26FFFFFF),
    textPrimary: Color(0xFFF4F4F6),
    textSecondary: Color(0xFF9A9DA6),
    textTertiary: Color(0xFF686B75),
    accent: Color(0xFF2F6FEB),
    accentSoft: Color(0x242F6FEB),
    accentText: Color(0xFF6BA3FF),
    ok: Color(0xFF22C55E),
    okSoft: Color(0x1F22C55E),
    warn: Color(0xFFEAB308),
    warnSoft: Color(0x1FEAB308),
    danger: Color(0xFFEF4444),
    dangerSoft: Color(0x1FEF4444),
  );

  /// Clean Paper (soft paper off-white with crisp elevated surfaces)
  static const AirDeskColors light = AirDeskColors(
    canvas: Color(0xFFF5F5F7),
    surface: Color(0xFFFFFFFF),
    surfaceSubtle: Color(0xFFEFEFF2),
    surfaceHover: Color(0xFFE5E6EB),
    divider: Color(0x14000000),
    borderStrong: Color(0x24000000),
    textPrimary: Color(0xFF111215),
    textSecondary: Color(0xFF5E626E),
    textTertiary: Color(0xFF8C909C),
    accent: Color(0xFF1F60D6),
    accentSoft: Color(0x1A1F60D6),
    accentText: Color(0xFF1F60D6),
    ok: Color(0xFF15803D),
    okSoft: Color(0x1615803D),
    warn: Color(0xFFB45309),
    warnSoft: Color(0x16B45309),
    danger: Color(0xFFDC2626),
    dangerSoft: Color(0x14DC2626),
  );

  /// Mach Mode Dark (Aviation Amber Orange #F97316, strictly distinct from warn #EAB308)
  static const AirDeskColors darkMach = AirDeskColors(
    canvas: Color(0xFF0D0E10),
    surface: Color(0xFF16171B),
    surfaceSubtle: Color(0xFF1E2026),
    surfaceHover: Color(0xFF262932),
    divider: Color(0x14FFFFFF),
    borderStrong: Color(0x26FFFFFF),
    textPrimary: Color(0xFFF4F4F6),
    textSecondary: Color(0xFF9A9DA6),
    textTertiary: Color(0xFF686B75),
    accent: Color(0xFFF97316),
    accentSoft: Color(0x29F97316),
    accentText: Color(0xFFFDBA74),
    ok: Color(0xFF22C55E),
    okSoft: Color(0x1F22C55E),
    warn: Color(0xFFEAB308),
    warnSoft: Color(0x1FEAB308),
    danger: Color(0xFFEF4444),
    dangerSoft: Color(0x1FEF4444),
  );

  /// Mach Mode Light (Deep Burnt Orange #C2410C, strictly distinct from warn #B45309)
  static const AirDeskColors lightMach = AirDeskColors(
    canvas: Color(0xFFF5F5F7),
    surface: Color(0xFFFFFFFF),
    surfaceSubtle: Color(0xFFEFEFF2),
    surfaceHover: Color(0xFFE5E6EB),
    divider: Color(0x14000000),
    borderStrong: Color(0x24000000),
    textPrimary: Color(0xFF111215),
    textSecondary: Color(0xFF5E626E),
    textTertiary: Color(0xFF8C909C),
    accent: Color(0xFFC2410C),
    accentSoft: Color(0x1AC2410C),
    accentText: Color(0xFFC2410C),
    ok: Color(0xFF15803D),
    okSoft: Color(0x1615803D),
    warn: Color(0xFFB45309),
    warnSoft: Color(0x16B45309),
    danger: Color(0xFFDC2626),
    dangerSoft: Color(0x14DC2626),
  );

  @override
  AirDeskColors copyWith({
    Color? canvas,
    Color? surface,
    Color? surfaceSubtle,
    Color? surfaceHover,
    Color? divider,
    Color? borderStrong,
    Color? textPrimary,
    Color? textSecondary,
    Color? textTertiary,
    Color? accent,
    Color? accentSoft,
    Color? accentText,
    Color? ok,
    Color? okSoft,
    Color? warn,
    Color? warnSoft,
    Color? danger,
    Color? dangerSoft,
  }) {
    return AirDeskColors(
      canvas: canvas ?? this.canvas,
      surface: surface ?? this.surface,
      surfaceSubtle: surfaceSubtle ?? this.surfaceSubtle,
      surfaceHover: surfaceHover ?? this.surfaceHover,
      divider: divider ?? this.divider,
      borderStrong: borderStrong ?? this.borderStrong,
      textPrimary: textPrimary ?? this.textPrimary,
      textSecondary: textSecondary ?? this.textSecondary,
      textTertiary: textTertiary ?? this.textTertiary,
      accent: accent ?? this.accent,
      accentSoft: accentSoft ?? this.accentSoft,
      accentText: accentText ?? this.accentText,
      ok: ok ?? this.ok,
      okSoft: okSoft ?? this.okSoft,
      warn: warn ?? this.warn,
      warnSoft: warnSoft ?? this.warnSoft,
      danger: danger ?? this.danger,
      dangerSoft: dangerSoft ?? this.dangerSoft,
    );
  }

  @override
  AirDeskColors lerp(ThemeExtension<AirDeskColors>? other, double t) {
    if (other is! AirDeskColors) return this;
    return AirDeskColors(
      canvas: Color.lerp(canvas, other.canvas, t) ?? canvas,
      surface: Color.lerp(surface, other.surface, t) ?? surface,
      surfaceSubtle: Color.lerp(surfaceSubtle, other.surfaceSubtle, t) ?? surfaceSubtle,
      surfaceHover: Color.lerp(surfaceHover, other.surfaceHover, t) ?? surfaceHover,
      divider: Color.lerp(divider, other.divider, t) ?? divider,
      borderStrong: Color.lerp(borderStrong, other.borderStrong, t) ?? borderStrong,
      textPrimary: Color.lerp(textPrimary, other.textPrimary, t) ?? textPrimary,
      textSecondary: Color.lerp(textSecondary, other.textSecondary, t) ?? textSecondary,
      textTertiary: Color.lerp(textTertiary, other.textTertiary, t) ?? textTertiary,
      accent: Color.lerp(accent, other.accent, t) ?? accent,
      accentSoft: Color.lerp(accentSoft, other.accentSoft, t) ?? accentSoft,
      accentText: Color.lerp(accentText, other.accentText, t) ?? accentText,
      ok: Color.lerp(ok, other.ok, t) ?? ok,
      okSoft: Color.lerp(okSoft, other.okSoft, t) ?? okSoft,
      warn: Color.lerp(warn, other.warn, t) ?? warn,
      warnSoft: Color.lerp(warnSoft, other.warnSoft, t) ?? warnSoft,
      danger: Color.lerp(danger, other.danger, t) ?? danger,
      dangerSoft: Color.lerp(dangerSoft, other.dangerSoft, t) ?? dangerSoft,
    );
  }
}

extension AirDeskThemeContext on BuildContext {
  AirDeskColors get adColors {
    final theme = Theme.of(this);
    final ext = theme.extension<AirDeskColors>();
    if (ext != null) return ext;
    return theme.brightness == Brightness.light
        ? AirDeskColors.light
        : AirDeskColors.dark;
  }
}

ThemeMode parseAirDeskThemeMode(String raw) {
  switch (raw) {
    case 'light':
      return ThemeMode.light;
    case 'dark':
      return ThemeMode.dark;
    default:
      return ThemeMode.system;
  }
}

String serializeAirDeskThemeMode(ThemeMode mode) {
  switch (mode) {
    case ThemeMode.light:
      return 'light';
    case ThemeMode.dark:
      return 'dark';
    case ThemeMode.system:
      return 'system';
  }
}

ThemeData _buildAirDeskTheme(Brightness brightness, AirDeskColors c) {
  final isDark = brightness == Brightness.dark;
  final scheme = isDark
      ? ColorScheme.dark(
          primary: c.accent,
          onPrimary: Colors.white,
          secondary: c.ok,
          onSecondary: Colors.white,
          surface: c.surface,
          onSurface: c.textPrimary,
          error: c.danger,
          onError: Colors.white,
          outline: c.borderStrong,
          outlineVariant: c.divider,
        )
      : ColorScheme.light(
          primary: c.accent,
          onPrimary: Colors.white,
          secondary: c.ok,
          onSecondary: Colors.white,
          surface: c.surface,
          onSurface: c.textPrimary,
          error: c.danger,
          onError: Colors.white,
          outline: c.borderStrong,
          outlineVariant: c.divider,
        );

  return ThemeData(
    useMaterial3: true,
    brightness: brightness,
    colorScheme: scheme,
    scaffoldBackgroundColor: c.canvas,
    canvasColor: c.canvas,
    dividerColor: c.divider,
    extensions: [c],
    appBarTheme: AppBarTheme(
      backgroundColor: c.canvas,
      foregroundColor: c.textPrimary,
      elevation: 0,
      scrolledUnderElevation: 0,
      surfaceTintColor: Colors.transparent,
      titleTextStyle: TextStyle(
        color: c.textPrimary,
        fontSize: 20,
        fontWeight: FontWeight.w700,
        letterSpacing: -0.2,
      ),
    ),
    dividerTheme: DividerThemeData(
      color: c.divider,
      thickness: 1,
      space: 1,
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: c.surfaceSubtle,
      hintStyle: TextStyle(color: c.textTertiary, fontSize: 14),
      labelStyle: TextStyle(color: c.textSecondary, fontSize: 13.5),
      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: BorderSide.none,
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: BorderSide(color: c.divider, width: 1),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: BorderSide(color: c.accent, width: 1.5),
      ),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        backgroundColor: c.accent,
        foregroundColor: Colors.white,
        elevation: 0,
        minimumSize: const Size(0, 48),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        textStyle: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        foregroundColor: c.textPrimary,
        elevation: 0,
        minimumSize: const Size(0, 48),
        side: BorderSide(color: c.borderStrong, width: 1),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        textStyle: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(
        foregroundColor: c.accentText,
        minimumSize: const Size(48, 48),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
        textStyle: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
      ),
    ),
    bottomSheetTheme: BottomSheetThemeData(
      backgroundColor: c.surface,
      surfaceTintColor: Colors.transparent,
      showDragHandle: true,
      dragHandleColor: c.borderStrong,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
    ),
    dialogTheme: DialogThemeData(
      backgroundColor: c.surface,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
    ),
    snackBarTheme: SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      elevation: 4,
      backgroundColor: isDark ? const Color(0xF023252C) : const Color(0xF218191D),
      contentTextStyle: const TextStyle(color: Color(0xFFF4F4F6), fontSize: 13.5),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: isDark ? c.borderStrong : Colors.transparent),
      ),
    ),
    floatingActionButtonTheme: FloatingActionButtonThemeData(
      backgroundColor: c.accent,
      foregroundColor: Colors.white,
      elevation: 2,
      highlightElevation: 4,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
    ),
  );
}

ThemeData buildAirDeskLightTheme({EngineMode engineMode = EngineMode.cruise}) =>
    _buildAirDeskTheme(
      Brightness.light,
      engineMode == EngineMode.mach ? AirDeskColors.lightMach : AirDeskColors.light,
    );

ThemeData buildAirDeskDarkTheme({EngineMode engineMode = EngineMode.cruise}) =>
    _buildAirDeskTheme(
      Brightness.dark,
      engineMode == EngineMode.mach ? AirDeskColors.darkMach : AirDeskColors.dark,
    );

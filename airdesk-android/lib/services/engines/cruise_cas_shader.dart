import 'dart:ui' as ui;

/// Three-tier AMD FidelityFX CAS sharpening preset for Cruise mode.
enum CruiseCasLevel {
  off('off', '关闭', 0.0),
  standard('standard', '标准锐化', 0.45),
  text('text', '文字增强', 0.80);

  final String wireValue;
  final String label;
  final double sharpness;

  const CruiseCasLevel(this.wireValue, this.label, this.sharpness);

  static CruiseCasLevel fromWire(String? raw) {
    final norm = (raw ?? '').trim().toLowerCase();
    for (final v in CruiseCasLevel.values) {
      if (v.wireValue == norm) return v;
    }
    return CruiseCasLevel.off;
  }
}

/// Manages Impeller FragmentProgram/FragmentShader lifecycle for Cruise CAS.
///
/// - Checks [ui.ImageFilter.isShaderFilterSupported] before instantiating any shader.
/// - Reuses a single [ui.FragmentShader] instance across frames (never allocated in build()).
/// - Gracefully trips a circuit breaker on load/runtime error so native Texture stays visible.
class CruiseCasShaderController {
  static const String _assetPath = 'shaders/cas_sharpen.frag';

  static bool get isShaderSupported => ui.ImageFilter.isShaderFilterSupported;

  ui.FragmentProgram? _program;
  ui.FragmentShader? _shader;
  bool _loading = false;
  bool _failed = false;
  bool _disposed = false;
  String? _fallbackReason;

  bool get isReady => !_disposed && !_failed && _shader != null && isShaderSupported;
  bool get hasFailed => _failed;
  String? get fallbackReason => _fallbackReason;

  Future<bool> ensureLoaded() async {
    if (_disposed) return false;
    if (!isShaderSupported) {
      _fallbackReason = 'skia_unsupported';
      return false;
    }
    if (_shader != null && !_failed) return true;
    if (_failed) return false;
    if (_loading) return false;

    _loading = true;
    try {
      final program = await ui.FragmentProgram.fromAsset(_assetPath);
      if (_disposed) return false;
      _program = program;
      _shader = program.fragmentShader();
      _fallbackReason = null;
      return true;
    } catch (e) {
      _failed = true;
      _fallbackReason = 'shader_load_failed: $e';
      return false;
    } finally {
      _loading = false;
    }
  }

  /// Builds an [ui.ImageFilter] backed by the cached FragmentShader, or returns null
  /// when [level] is [CruiseCasLevel.off] or the device/driver is on the fallback path.
  ui.ImageFilter? buildImageFilter(CruiseCasLevel level) {
    if (level == CruiseCasLevel.off || !isReady || _shader == null) {
      return null;
    }
    try {
      // Float index 0, 1 = uSize (auto-populated by Impeller ImageFilter.shader)
      // Float index 2    = uSharpness
      _shader!.setFloat(2, level.sharpness);
      return ui.ImageFilter.shader(_shader!);
    } catch (e) {
      _failed = true;
      _fallbackReason = 'shader_runtime_failed: $e';
      return null;
    }
  }

  void dispose() {
    _disposed = true;
    try {
      _shader?.dispose();
    } catch (_) {}
    _shader = null;
    _program = null;
  }
}

import 'dart:math' as math;
import 'dart:ui' show Offset;

/// Snaps the second tap of a double-click onto the exact coordinates of the first.
///
/// Why this exists: Windows only reports a double-click when the two clicks land
/// within `SM_CXDOUBLECLK` / `SM_CYDOUBLECLK` pixels of each other (4x4 on a stock
/// system) inside `GetDoubleClickTime()` milliseconds. In direct-touch mode every
/// tap re-sends an absolute pointer position derived from where the finger landed,
/// so a sub-dp wobble on a 2560px-wide desktop already moves the cursor several
/// physical pixels. The pair then degrades into two independent single clicks, and
/// the second one lands on the already-selected desktop icon label — which starts
/// an inline rename instead of launching the app.
///
/// The snap only applies when the second tap is close enough in both time and
/// space to plausibly be the same intent. Neighbouring desktop icons sit far
/// apart compared to the radius, so two deliberate single clicks are never
/// merged into a double-click.
class DoubleTapSnapper {
  DoubleTapSnapper({
    this.maxGap = const Duration(milliseconds: 360),
    this.radiusRatio = 0.02,
    this.minRadiusPx = 24.0,
    this.maxRadiusPx = 64.0,
  });

  /// Longest interval between the two taps that still counts as one gesture.
  ///
  /// Deliberately shorter than the desktop's 500ms: Windows measures press-to-press
  /// while this is called on release, so one tap duration is already spent.
  final Duration maxGap;

  /// Snap radius as a fraction of the desktop video width.
  final double radiusRatio;

  /// Lower clamp for [radiusFor], so a low-resolution host still gets a usable radius.
  final double minRadiusPx;

  /// Upper clamp for [radiusFor], so a huge host does not swallow distinct clicks.
  final double maxRadiusPx;

  Offset? _anchor;
  DateTime? _anchorAt;

  /// Snap radius in host (desktop) pixels for a video [videoWidthPx] wide.
  double radiusFor(double videoWidthPx) {
    if (!videoWidthPx.isFinite || videoWidthPx <= 0) return minRadiusPx;
    return (videoWidthPx * radiusRatio).clamp(minRadiusPx, maxRadiusPx);
  }

  /// Returns the normalized position that should actually be sent to the host.
  ///
  /// Identical to [position] unless it qualifies as the second tap of a
  /// double-click, in which case the first tap's exact position is returned.
  /// A qualifying pair is consumed: a third tap always starts a fresh pair.
  Offset snap(
    Offset position, {
    required double videoWidthPx,
    required double videoHeightPx,
    DateTime? now,
  }) {
    final at = now ?? DateTime.now();
    final anchor = _anchor;
    final anchorAt = _anchorAt;

    if (anchor != null && anchorAt != null && !at.isBefore(anchorAt)) {
      final gap = at.difference(anchorAt);
      if (gap <= maxGap) {
        final widthValid = videoWidthPx.isFinite && videoWidthPx > 0;
        // Without a usable width there is no way to turn a normalized offset
        // into host pixels, and a zero scale would make every pair measure 0 px
        // apart — i.e. taps at opposite corners of the screen would be snapped
        // onto each other. Skip snapping entirely rather than guess a scale;
        // the tap below simply becomes the new anchor.
        if (widthValid) {
          final height = (videoHeightPx.isFinite && videoHeightPx > 0)
              ? videoHeightPx
              : videoWidthPx;
          final dx = (position.dx - anchor.dx) * videoWidthPx;
          final dy = (position.dy - anchor.dy) * height;
          final distance = math.sqrt(dx * dx + dy * dy);
          if (distance <= radiusFor(videoWidthPx)) {
            reset();
            return anchor;
          }
        }
      }
    }

    _anchor = position;
    _anchorAt = at;
    return position;
  }

  /// Drops the pending anchor. Call on any gesture that is not a plain tap:
  /// drag, long press, multi-touch, app backgrounding or stage teardown.
  void reset() {
    _anchor = null;
    _anchorAt = null;
  }

  /// Whether an anchor is currently pending. Exposed for tests and diagnostics.
  bool get hasPendingAnchor => _anchor != null;
}

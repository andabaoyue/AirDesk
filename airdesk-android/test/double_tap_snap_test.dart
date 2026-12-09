import 'package:airdesk_app/services/double_tap_snap.dart';
import 'package:flutter_test/flutter_test.dart';

/// Reference geometry: a 2560x1600 host streamed to a phone.
const double _hostW = 2560;
const double _hostH = 1600;

void main() {
  group('DoubleTapSnapper radius', () {
    test('scales with host width and clamps to sane bounds', () {
      final snap = DoubleTapSnapper();
      // 2560 * 0.02 = 51.2 px, inside the 24..64 clamp.
      expect(snap.radiusFor(2560), closeTo(51.2, 0.001));
      // Tiny hosts fall back to the floor instead of an unusable radius.
      expect(snap.radiusFor(800), 24.0);
      // Huge hosts stop growing so distinct clicks are never merged.
      expect(snap.radiusFor(8000), 64.0);
      // Degenerate input must not throw or produce NaN.
      expect(snap.radiusFor(0), 24.0);
      expect(snap.radiusFor(double.nan), 24.0);
    });
  });

  group('DoubleTapSnapper snapping', () {
    test('second tap within tolerance snaps to the first tap pixel', () {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);
      const first = Offset(0.5000, 0.5000);
      // ~20 host px off in x: inside the 51.2 px radius, outside Windows' 4 px.
      const second = Offset(0.5078, 0.5000);

      final a = snap.snap(first, videoWidthPx: _hostW, videoHeightPx: _hostH, now: t0);
      expect(a, first, reason: 'first tap must pass through untouched');

      final b = snap.snap(
        second,
        videoWidthPx: _hostW,
        videoHeightPx: _hostH,
        now: t0.add(const Duration(milliseconds: 120)),
      );
      expect(b, first, reason: 'second tap must be pinned to the first tap');
    });

    test('vertical wobble is measured in host pixels too', () {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);
      const first = Offset(0.4, 0.4);
      // 30 host px down in y.
      const second = Offset(0.4, 0.41875);

      snap.snap(first, videoWidthPx: _hostW, videoHeightPx: _hostH, now: t0);
      final b = snap.snap(
        second,
        videoWidthPx: _hostW,
        videoHeightPx: _hostH,
        now: t0.add(const Duration(milliseconds: 100)),
      );
      expect(b, first);
    });

    test('taps too far apart in time are two independent clicks', () {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);
      const first = Offset(0.5, 0.5);
      const second = Offset(0.5001, 0.5001);

      snap.snap(first, videoWidthPx: _hostW, videoHeightPx: _hostH, now: t0);
      final b = snap.snap(
        second,
        videoWidthPx: _hostW,
        videoHeightPx: _hostH,
        now: t0.add(const Duration(milliseconds: 500)),
      );
      expect(b, second, reason: 'past maxGap the tap must not be snapped');
    });

    test('taps too far apart in space are two independent clicks', () {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);
      const first = Offset(0.30, 0.5);
      // 256 host px away: far beyond the 51.2 px radius, like two desktop icons.
      const second = Offset(0.40, 0.5);

      snap.snap(first, videoWidthPx: _hostW, videoHeightPx: _hostH, now: t0);
      final b = snap.snap(
        second,
        videoWidthPx: _hostW,
        videoHeightPx: _hostH,
        now: t0.add(const Duration(milliseconds: 80)),
      );
      expect(b, second, reason: 'a distant tap must stay where the finger landed');
    });

    test('a snapped pair is consumed so a third tap starts fresh', () {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);
      const first = Offset(0.5, 0.5);
      const second = Offset(0.502, 0.5);

      snap.snap(first, videoWidthPx: _hostW, videoHeightPx: _hostH, now: t0);
      final snapped = snap.snap(
        second,
        videoWidthPx: _hostW,
        videoHeightPx: _hostH,
        now: t0.add(const Duration(milliseconds: 90)),
      );
      expect(snapped, first);
      expect(snap.hasPendingAnchor, isFalse);

      // Third tap within the window must NOT snap back to `first` again.
      final third = snap.snap(
        second,
        videoWidthPx: _hostW,
        videoHeightPx: _hostH,
        now: t0.add(const Duration(milliseconds: 150)),
      );
      expect(third, second);
    });

    test('reset drops the anchor so the next tap is never snapped', () {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);
      const first = Offset(0.5, 0.5);
      const second = Offset(0.5005, 0.5);

      snap.snap(first, videoWidthPx: _hostW, videoHeightPx: _hostH, now: t0);
      expect(snap.hasPendingAnchor, isTrue);

      snap.reset();
      expect(snap.hasPendingAnchor, isFalse);

      final b = snap.snap(
        second,
        videoWidthPx: _hostW,
        videoHeightPx: _hostH,
        now: t0.add(const Duration(milliseconds: 90)),
      );
      expect(b, second);
    });

    test('unknown host size falls back to width for the y scale', () {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);
      const first = Offset(0.5, 0.5);
      const second = Offset(0.5, 0.505);

      snap.snap(first, videoWidthPx: _hostW, videoHeightPx: 0, now: t0);
      final b = snap.snap(
        second,
        videoWidthPx: _hostW,
        videoHeightPx: 0,
        now: t0.add(const Duration(milliseconds: 90)),
      );
      expect(b, first, reason: 'y distance must still be computed from a valid scale');
    });
  });

  // A width that is zero or non-finite carries no distance information at all.
  // Treating it as a 0 px scale collapses every pair to distance 0, which is
  // always inside the radius, so two taps at opposite corners of the screen get
  // snapped together. This is what a first frame looks like: neither dimension
  // has been reported yet, so both scales are unusable.
  group('DoubleTapSnapper with an unusable video size', () {
    const first = Offset(0.1, 0.1);
    const second = Offset(0.9, 0.9);

    void expectNoSnapAcrossScreen(double badWidth, double badHeight) {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);

      final a = snap.snap(first, videoWidthPx: badWidth, videoHeightPx: badHeight, now: t0);
      expect(a, first);

      final b = snap.snap(
        second,
        videoWidthPx: badWidth,
        videoHeightPx: badHeight,
        now: t0.add(const Duration(milliseconds: 100)),
      );
      expect(
        b,
        second,
        reason: 'w=$badWidth h=$badHeight must not snap opposite corners together',
      );
    }

    test('both dimensions 0 does not snap opposite corners', () {
      expectNoSnapAcrossScreen(0, 0);
    });

    test('negative width and height do not snap opposite corners', () {
      expectNoSnapAcrossScreen(-1, -1);
    });

    test('NaN width and height do not snap opposite corners', () {
      expectNoSnapAcrossScreen(double.nan, double.nan);
    });

    test('infinite width and height do not snap opposite corners', () {
      expectNoSnapAcrossScreen(double.infinity, double.infinity);
    });

    test('a valid width with an unusable height still snaps', () {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);
      const near = Offset(0.105, 0.1);

      snap.snap(first, videoWidthPx: _hostW, videoHeightPx: double.nan, now: t0);
      final b = snap.snap(
        near,
        videoWidthPx: _hostW,
        videoHeightPx: double.nan,
        now: t0.add(const Duration(milliseconds: 90)),
      );
      expect(b, first, reason: 'height must fall back to the valid width');
    });

    test('an unusable size still records the new anchor', () {
      final snap = DoubleTapSnapper();
      final t0 = DateTime(2026, 12, 9, 12, 0, 0);

      snap.snap(first, videoWidthPx: 0, videoHeightPx: 0, now: t0);
      expect(snap.hasPendingAnchor, isTrue);

      // Once a real size arrives, a near tap must snap back to the anchor that
      // the unusable-size tap recorded — proving that tap was not swallowed.
      final near = const Offset(0.105, 0.105);
      final b = snap.snap(
        near,
        videoWidthPx: _hostW,
        videoHeightPx: _hostH,
        now: t0.add(const Duration(milliseconds: 100)),
      );
      expect(b, first, reason: 'the unusable-size tap became the anchor at (0.1,0.1)');
    });
  });
}

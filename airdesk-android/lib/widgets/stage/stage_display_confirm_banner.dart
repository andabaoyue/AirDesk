import 'dart:async';
import 'dart:ui' show FontFeature;
// ignore: deprecated_member_use
import 'package:flutter/material.dart';

import '../../models/airdesk_models.dart';
import '../../services/display_mode_selector.dart';
import '../../theme/airdesk_theme.dart';

class StageDisplayConfirmBanner extends StatefulWidget {
  final HostDisplayModeState state;
  final VoidCallback onConfirm;
  final VoidCallback onRevert;

  const StageDisplayConfirmBanner({
    super.key,
    required this.state,
    required this.onConfirm,
    required this.onRevert,
  });

  @override
  State<StageDisplayConfirmBanner> createState() => _StageDisplayConfirmBannerState();
}

class _StageDisplayConfirmBannerState extends State<StageDisplayConfirmBanner> {
  late DisplayConfirmClock _clock;
  Timer? _ticker;
  int _remainSec = 15;
  bool _expired = false;

  @override
  void initState() {
    super.initState();
    _restartClock();
  }

  @override
  void didUpdateWidget(covariant StageDisplayConfirmBanner oldWidget) {
    super.didUpdateWidget(oldWidget);
    final changed =
        oldWidget.state.confirmDeadlineMs != widget.state.confirmDeadlineMs ||
        oldWidget.state.deviceName != widget.state.deviceName ||
        oldWidget.state.currentMode != widget.state.currentMode ||
        oldWidget.state.confirmRemainingMs != widget.state.confirmRemainingMs;
    if (changed) {
      _restartClock();
    }
  }

  void _restartClock() {
    _ticker?.cancel();
    final initialRemaining = widget.state.confirmRemainingMs > 0
        ? widget.state.confirmRemainingMs
        : 15000;
    _clock = DisplayConfirmClock(confirmRemainingMs: initialRemaining);
    _remainSec = _clock.remainingSeconds;
    _expired = _clock.isExpired;
    _ticker = Timer.periodic(const Duration(milliseconds: 250), (_) {
      if (!mounted) return;
      final nextSec = _clock.remainingSeconds;
      final nextExp = _clock.isExpired;
      if (nextSec != _remainSec || nextExp != _expired) {
        setState(() {
          _remainSec = nextSec;
          _expired = nextExp;
        });
      }
      if (nextExp) {
        _ticker?.cancel();
        _ticker = null;
      }
    });
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    final modeText = widget.state.currentMode != null && widget.state.currentMode!.width > 0
        ? widget.state.currentMode!.fullLabel
        : '新分辨率';

    final titleText = _expired
        ? '正在等待电脑端自动还原原始分辨率…'
        : '已切换电脑分辨率为 $modeText，$_remainSec 秒内未确认将自动还原';

    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 540),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        decoration: BoxDecoration(
          color: const Color(0xF016171B),
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: const Color(0x33FFFFFF), width: 1),
          boxShadow: const [
            BoxShadow(color: Colors.black54, blurRadius: 16, offset: Offset(0, 4)),
          ],
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.only(top: 1),
                  child: Icon(
                    Icons.monitor_rounded,
                    color: c.accent,
                    size: 19,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    titleText,
                    style: const TextStyle(
                      color: Color(0xFFF3F4F6),
                      fontSize: 13.5,
                      fontWeight: FontWeight.w600,
                      height: 1.35,
                      fontFeatures: [FontFeature.tabularFigures()],
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Row(
              children: [
                Expanded(
                  child: SizedBox(
                    height: 48,
                    child: OutlinedButton(
                      style: OutlinedButton.styleFrom(
                        side: BorderSide(color: c.warn),
                        foregroundColor: const Color(0xFFFDE68A),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(12),
                        ),
                      ),
                      onPressed: widget.onRevert,
                      child: const Text(
                        '立即还原',
                        style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: SizedBox(
                    height: 48,
                    child: FilledButton(
                      style: FilledButton.styleFrom(
                        backgroundColor: c.accent,
                        foregroundColor: Colors.white,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(12),
                        ),
                      ),
                      onPressed: _expired ? null : widget.onConfirm,
                      child: Text(
                        _expired ? '等待还原…' : '保留 (${_remainSec}s)',
                        style: const TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w700,
                          fontFeatures: [FontFeature.tabularFigures()],
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

import 'dart:async';
// ignore: deprecated_member_use
import 'package:flutter/material.dart';

import '../../models/airdesk_models.dart';
import '../../services/display_mode_selector.dart';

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
    final modeText = widget.state.currentMode != null && widget.state.currentMode!.width > 0
        ? widget.state.currentMode!.fullLabel
        : '新分辨率';

    final titleText = _expired
        ? '正在等待电脑端自动还原原始分辨率…'
        : '已切换电脑分辨率为 $modeText，$_remainSec 秒内未确认将自动还原';

    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 540),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
        decoration: BoxDecoration(
          color: const Color(0xF20B1220),
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: const Color(0xE638BDF8), width: 1.4),
          boxShadow: const [
            BoxShadow(color: Colors.black87, blurRadius: 16, offset: Offset(0, 4)),
          ],
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Padding(
                  padding: EdgeInsets.only(top: 1),
                  child: Icon(
                    Icons.monitor_rounded,
                    color: Color(0xFF38BDF8),
                    size: 19,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    titleText,
                    style: const TextStyle(
                      color: Color(0xFFF8FAFC),
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      height: 1.35,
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
                    height: 44,
                    child: OutlinedButton(
                      style: OutlinedButton.styleFrom(
                        side: const BorderSide(color: Color(0xFFF59E0B), width: 1.3),
                        foregroundColor: const Color(0xFFFDE68A),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(10),
                        ),
                      ),
                      onPressed: widget.onRevert,
                      child: const Text(
                        '立即还原',
                        style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: SizedBox(
                    height: 44,
                    child: FilledButton(
                      style: FilledButton.styleFrom(
                        backgroundColor: const Color(0xFF0284C7),
                        foregroundColor: Colors.white,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(10),
                        ),
                      ),
                      onPressed: _expired ? null : widget.onConfirm,
                      child: Text(
                        _expired ? '等待还原…' : '保留 (${_remainSec}s)',
                        style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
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

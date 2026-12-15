import 'dart:math' as math;
import 'dart:ui' show FontFeature;
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../../services/webrtc_session_service.dart';
import '../../theme/airdesk_theme.dart';

class StageTelemetryHud extends StatefulWidget {
  final WebRtcSessionService session;

  const StageTelemetryHud({super.key, required this.session});

  @override
  State<StageTelemetryHud> createState() => _StageTelemetryHudState();
}

class _StageTelemetryHudState extends State<StageTelemetryHud> {
  bool _expanded = false;

  Color _healthColor(AirDeskColors c, int? rttMs) {
    if (rttMs == null) return c.textTertiary;
    if (rttMs < 40) return c.ok;
    if (rttMs <= 100) return c.warn;
    return c.danger;
  }

  String _compactRate(int? txKbps, double? txMbps) {
    if (txKbps != null) {
      return txKbps < 1000
          ? '${txKbps}K'
          : '${(txKbps / 1000).toStringAsFixed(1)}M';
    }
    if (txMbps != null) return '${txMbps.toStringAsFixed(1)}M';
    return '--';
  }

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    return RepaintBoundary(
      child: ListenableBuilder(
        listenable: widget.session,
        builder: (_, _) {
          final t = widget.session.telemetry;
          final dotColor = _healthColor(c, t.rttMs);
          final fpsStr = '${t.rxFps ?? t.txFps ?? "--"}fps';
          final rttStr = t.rttMs != null ? '${t.rttMs}ms' : '--ms';
          final rateCompact = _compactRate(t.txKbps, t.txMbps);

          final txHw = t.txHw == null ? '' : (t.txHw! ? '·硬编' : '·软编');
          final rxHw = t.rxHw == null ? '' : (t.rxHw! ? '·硬解' : '·软解');
          final codecStr = t.codec.isEmpty
              ? '--'
              : (t.codecProfile.isEmpty ? t.codec : '${t.codec}(${t.codecProfile})');
          final rateFull = t.txKbps != null
              ? (t.txKbps! < 1000
                  ? '${t.txKbps}kbps'
                  : '${(t.txKbps! / 1000).toStringAsFixed(1)}Mbps')
              : (t.txMbps != null ? '${t.txMbps!.toStringAsFixed(1)}Mbps' : '--');
          final abrTag = t.abrState == 'throttled' ? ' · ABR' : '';
          final pathTag = t.routeTransport.isNotEmpty ? ' · ${t.routeTransport}' : '';
          final jbTag = t.jbBloated ? ' · JB自愈' : '';

          final line1 =
              'PC: $codecStr [${t.encoder}$txHw ${t.encodeMs ?? "--"}ms] '
              '${t.txW ?? "--"}×${t.txH ?? "--"} @ ${t.txFps ?? "--"}fps · $rateFull$abrTag$pathTag · RTT:$rttStr';
          final line2 =
              '手机: ${t.rxFps ?? "--"}fps [${t.decoder}$rxHw ${t.decodeMs ?? "--"}ms] · '
              '缓冲:${t.jbMs ?? "--"}/${t.jbTargetMs ?? "--"}ms$jbTag · 掉帧:${t.dropped ?? 0}';

          final maxHudWidth = math.max(180.0, MediaQuery.sizeOf(context).width - 28.0);
          return ConstrainedBox(
            constraints: BoxConstraints(maxWidth: maxHudWidth),
            child: Material(
              color: const Color(0xCC16171B),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(_expanded ? 12 : 999),
              side: const BorderSide(color: Color(0x24FFFFFF)),
            ),
            clipBehavior: Clip.antiAlias,
            child: InkWell(
              onTap: () => setState(() => _expanded = !_expanded),
              child: Padding(
                padding: _expanded
                    ? const EdgeInsets.symmetric(horizontal: 12, vertical: 8)
                    : const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                child: _expanded
                    ? DefaultTextStyle(
                        style: const TextStyle(
                          fontSize: 11.5,
                          color: Color(0xFFF3F4F6),
                          height: 1.4,
                          fontFeatures: [FontFeature.tabularFigures()],
                        ),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Container(
                                  width: 7,
                                  height: 7,
                                  decoration: BoxDecoration(
                                    color: dotColor,
                                    shape: BoxShape.circle,
                                  ),
                                ),
                                const SizedBox(width: 6),
                                Flexible(child: Text(line1)),
                              ],
                            ),
                            const SizedBox(height: 2),
                            Text(
                              line2,
                              style: const TextStyle(color: Color(0xFF9CA3AF)),
                            ),
                          ],
                        ),
                      )
                    : Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Container(
                            width: 7,
                            height: 7,
                            decoration: BoxDecoration(
                              color: dotColor,
                              shape: BoxShape.circle,
                            ),
                          ),
                          const SizedBox(width: 6),
                          Text(
                            '$fpsStr · $rttStr · $rateCompact',
                            style: const TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w500,
                              color: Color(0xFFF3F4F6),
                              fontFeatures: [FontFeature.tabularFigures()],
                            ),
                          ),
                        ],
                      ),
              ),
            ),
          ),
          );
        },
      ),
    );
  }
}

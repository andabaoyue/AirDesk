import 'dart:math' as math;
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../../models/airdesk_models.dart';
import '../../services/traffic_meter.dart';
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
          final isMach = widget.session.engineMode == EngineMode.mach;
          final machPipelineBadge = isMach ? widget.session.machPipelineBadgeLabel : null;
          final encodeHot = t.isEncodeBottlenecked;
          final effectiveCapReason = t.txCapReason.isNotEmpty
              ? t.txCapReason
              : (widget.session.currentMachCaps?.capReason ?? '');
          final String? capBadge = switch (effectiveCapReason) {
            'relay_cap' => '中继限速',
            'codec_fallback' => '已回退 H.264',
            'display_hz_cap' => '受限刷新率',
            _ => null,
          };

          final line1 =
              'PC: $codecStr [${t.encoder}$txHw ${t.encodeMs ?? "--"}ms${encodeHot ? " 过载" : ""}] '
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
                side: BorderSide(
                  color: isMach
                      ? c.accent.withValues(alpha: 0.45)
                      : const Color(0x24FFFFFF),
                ),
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
                                      color: encodeHot ? c.danger : dotColor,
                                      shape: BoxShape.circle,
                                    ),
                                  ),
                                  const SizedBox(width: 6),
                                  Container(
                                    padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                                    decoration: BoxDecoration(
                                      color: c.accentSoft,
                                      borderRadius: BorderRadius.circular(4),
                                    ),
                                    child: Text(
                                      isMach ? (machPipelineBadge ?? '音爆') : '巡航',
                                      style: TextStyle(
                                        fontSize: 10,
                                        fontWeight: FontWeight.w700,
                                        color: c.accentText,
                                      ),
                                    ),
                                  ),
                                  if (capBadge != null) ...[
                                    const SizedBox(width: 5),
                                    Container(
                                      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                                      decoration: BoxDecoration(
                                        color: c.warn.withValues(alpha: 0.24),
                                        borderRadius: BorderRadius.circular(4),
                                      ),
                                      child: Text(
                                        capBadge,
                                        style: TextStyle(
                                          fontSize: 10,
                                          fontWeight: FontWeight.w600,
                                          color: c.warn,
                                        ),
                                      ),
                                    ),
                                  ],
                                  const SizedBox(width: 6),
                                  Flexible(
                                    child: Text(
                                      line1,
                                      style: TextStyle(
                                        color: encodeHot ? c.danger : const Color(0xFFF3F4F6),
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 2),
                              Builder(
                                builder: (_) {
                                  final isLocalFree = widget.session.isCurrentTrafficLocalFree;
                                  final isTurn =
                                      widget.session.telemetry.routeTransport == 'TURN 中继';
                                  final wanBytes = widget.session.sessionWanTrafficBytes;
                                  final localBytes = widget.session.sessionLocalTrafficBytes;
                                  final isMixed = wanBytes > 0 && localBytes > 0;
                                  final showAsLocalFree = !isMixed &&
                                      (localBytes > 0 || (wanBytes == 0 && isLocalFree));
                                  final trafficLabel = isMixed
                                      ? '外网 ${formatTrafficBytes(wanBytes)} · 免流 ${formatTrafficBytes(localBytes)}'
                                      : (showAsLocalFree
                                          ? '免流 ${formatTrafficBytes(localBytes)}'
                                          : '外网 ${formatTrafficBytes(wanBytes)}');
                                  final trafficColor = isMixed
                                      ? c.warn
                                      : (showAsLocalFree
                                          ? c.ok
                                          : (isTurn ? c.warn : const Color(0xFF9CA3AF)));
                                  return Text.rich(
                                    TextSpan(
                                      style: const TextStyle(color: Color(0xFF9CA3AF)),
                                      children: [
                                        TextSpan(
                                          text:
                                              '$line2 · ↓${formatTrafficRate(widget.session.currentRxBytesPerSec)} · ',
                                        ),
                                        TextSpan(
                                          text: trafficLabel,
                                          style: TextStyle(
                                            color: trafficColor,
                                            fontWeight: showAsLocalFree || isTurn || isMixed
                                                ? FontWeight.w600
                                                : FontWeight.w400,
                                          ),
                                        ),
                                      ],
                                    ),
                                  );
                                },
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
                                color: encodeHot ? c.danger : dotColor,
                                shape: BoxShape.circle,
                              ),
                            ),
                            if (isMach) ...[
                              const SizedBox(width: 5),
                              Text(
                                widget.session.machActivePipeline == 'mach_native'
                                    ? '音爆·原生'
                                    : '音爆',
                                style: TextStyle(
                                  fontSize: 10.5,
                                  fontWeight: FontWeight.w700,
                                  color: c.accentText,
                                ),
                              ),
                            ],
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
                            if (capBadge != null) ...[
                              const SizedBox(width: 5),
                              Text(
                                '· $capBadge',
                                style: TextStyle(
                                  fontSize: 10.5,
                                  fontWeight: FontWeight.w600,
                                  color: c.warn,
                                ),
                              ),
                            ],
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

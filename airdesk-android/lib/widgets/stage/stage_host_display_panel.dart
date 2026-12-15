import 'dart:math' as math;
// ignore: deprecated_member_use
import 'package:flutter/material.dart';

import '../../models/airdesk_models.dart';
import '../../services/display_mode_selector.dart';

class StageHostDisplayModePanel extends StatelessWidget {
  final bool controlEnabled;
  final String displayLabel;
  final double hostScaleFactor;
  final HostDisplayModesSnapshot? snapshot;
  final HostDisplayModeState modeState;
  final bool loading;
  final ViewScaleMode scaleMode;
  final double fillRatio;
  final VoidCallback onRefresh;
  final ValueChanged<HostDisplayMode> onSelectMode;
  final ValueChanged<String> onRevert;
  final ValueChanged<GroupedDisplayModes> onOpenManualList;

  const StageHostDisplayModePanel({
    super.key,
    required this.controlEnabled,
    required this.displayLabel,
    this.hostScaleFactor = 1.0,
    required this.snapshot,
    required this.modeState,
    required this.loading,
    required this.scaleMode,
    required this.fillRatio,
    required this.onRefresh,
    required this.onSelectMode,
    required this.onRevert,
    required this.onOpenManualList,
  });

  @override
  Widget build(BuildContext context) {
    final mq = MediaQuery.of(context);
    final phoneW = mq.size.width * mq.devicePixelRatio;
    final phoneH = mq.size.height * mq.devicePixelRatio;
    final modes = snapshot?.modes ?? const <HostDisplayMode>[];
    final currentMode = snapshot?.current ?? modeState.currentMode;
    final currentDevice = snapshot?.deviceName.isNotEmpty == true
        ? snapshot!.deviceName
        : modeState.deviceName;
    final originalForCurrent = modeState.originalModeForDevice(currentDevice);

    final touchMode = pickTouchFriendlyMode(
      modes: modes,
      currentMode: currentMode,
      hostScaleFactor: hostScaleFactor,
    );
    final aspectResult = pickPhoneAspectMode(
      modes: modes,
      phoneWidthPx: phoneW,
      phoneHeightPx: phoneH,
      scaleMode: scaleMode,
      fillRatio: fillRatio,
    );
    final grouped = groupDisplayModes(
      modes: modes,
      currentMode: currentMode,
      originalMode: originalForCurrent,
    );

    final snapshotError = snapshot != null && !snapshot!.ok ? snapshot!.error : '';
    final blockedReason = !controlEnabled
        ? '仅观看模式，无法修改电脑分辨率'
        : (snapshotError.isNotEmpty ? formatDisplayModeError(snapshotError) : '');
    final canSwitch = controlEnabled && snapshotError.isEmpty && modes.isNotEmpty && !loading;

    final currentModeText = currentMode != null && currentMode.width > 0
        ? currentMode.fullLabel
        : (loading ? '正在获取分辨率…' : '等待获取');
    final isCurrentModified = modeState.isModifiedForDevice(currentDevice);
    final modifiedCount = modeState.modifiedDevices.length;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Expanded(
              child: Text(
                '电脑屏幕分辨率（实际修改 PC 桌面）',
                style: TextStyle(
                  fontSize: 11.5,
                  color: Color(0xFFE2E8F0),
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
            InkWell(
              borderRadius: BorderRadius.circular(6),
              onTap: loading ? null : onRefresh,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (loading)
                      const SizedBox(
                        width: 12,
                        height: 12,
                        child: CircularProgressIndicator(strokeWidth: 1.6),
                      )
                    else
                      const Icon(Icons.refresh_rounded, size: 14, color: Color(0xFF60A5FA)),
                    const SizedBox(width: 3),
                    Text(
                      loading ? '加载中' : '刷新',
                      style: const TextStyle(fontSize: 10.5, color: Color(0xFF60A5FA)),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 5),
        Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
          decoration: BoxDecoration(
            color: const Color(0x99070B11),
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: modeState.hasModifiedMode
                  ? const Color(0x9938BDF8)
                  : const Color(0xFF243041),
            ),
          ),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '$displayLabel · $currentModeText',
                  style: const TextStyle(
                    fontSize: 11.5,
                    color: Colors.white,
                    fontWeight: FontWeight.w500,
                  ),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (modeState.hasModifiedMode) ...[
                const SizedBox(width: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                  decoration: BoxDecoration(
                    color: const Color(0x3338BDF8),
                    borderRadius: BorderRadius.circular(99),
                    border: Border.all(color: const Color(0xFF38BDF8), width: 0.8),
                  ),
                  child: Text(
                    modifiedCount > 1 ? '已临时修改($modifiedCount屏)' : '已临时修改',
                    style: const TextStyle(
                      fontSize: 9.5,
                      color: Color(0xFF7DD3FC),
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
        if (blockedReason.isNotEmpty) ...[
          const SizedBox(height: 6),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
            decoration: BoxDecoration(
              color: const Color(0x26F59E0B),
              borderRadius: BorderRadius.circular(8),
              border: Border.all(color: const Color(0x88F59E0B)),
            ),
            child: Row(
              children: [
                const Icon(Icons.lock_outline_rounded, size: 14, color: Color(0xFFFBBF24)),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    blockedReason,
                    style: const TextStyle(fontSize: 11, color: Color(0xFFFDE68A)),
                  ),
                ),
              ],
            ),
          ),
        ],
        const SizedBox(height: 6),
        Row(
          children: [
            Expanded(
              child: _QuickModeButton(
                title: '适合手机触控',
                badge: '推荐',
                subtitle: touchMode != null
                    ? '${touchMode.resolutionLabel} · ${touchMode.refreshRate}Hz'
                    : (loading ? '匹配中…' : '暂无可用档'),
                active: touchMode != null && touchMode.sameResolution(currentMode),
                enabled: canSwitch && touchMode != null,
                onTap: touchMode == null ? null : () => onSelectMode(touchMode),
              ),
            ),
            const SizedBox(width: 6),
            Expanded(
              child: _QuickModeButton(
                title: '匹配手机比例',
                badge: aspectResult.exactAspectMatch ? '同比例' : null,
                subtitle: aspectResult.mode != null
                    ? '${aspectResult.mode!.resolutionLabel} · ${aspectResult.mode!.refreshRate}Hz'
                    : (loading ? '匹配中…' : '暂无可用档'),
                active: aspectResult.mode != null &&
                    aspectResult.mode!.sameResolution(currentMode) &&
                    !(touchMode != null && touchMode.sameResolution(aspectResult.mode)),
                enabled: canSwitch && aspectResult.mode != null,
                onTap: aspectResult.mode == null ? null : () => onSelectMode(aspectResult.mode!),
              ),
            ),
          ],
        ),
        if (aspectResult.honestNotice.isNotEmpty) ...[
          const SizedBox(height: 5),
          Text(
            aspectResult.honestNotice,
            style: const TextStyle(
              fontSize: 10.5,
              color: Color(0xFF94A3B8),
              height: 1.3,
            ),
          ),
        ],
        const SizedBox(height: 6),
        SizedBox(
          width: double.infinity,
          child: OutlinedButton(
            style: OutlinedButton.styleFrom(
              visualDensity: VisualDensity.compact,
              side: BorderSide(
                color: canSwitch ? const Color(0xFF334155) : const Color(0xFF1E293B),
              ),
              backgroundColor: const Color(0xFF111927),
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(9)),
            ),
            onPressed: canSwitch ? () => onOpenManualList(grouped) : null,
            child: Row(
              children: [
                Icon(
                  Icons.tune_rounded,
                  size: 15,
                  color: canSwitch ? const Color(0xFF93C5FD) : const Color(0xFF475569),
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    '手动选择分辨率（共 ${modes.length} 档）',
                    style: TextStyle(
                      fontSize: 11.5,
                      color: canSwitch ? Colors.white : const Color(0xFF64748B),
                    ),
                  ),
                ),
                Icon(
                  Icons.chevron_right_rounded,
                  size: 16,
                  color: canSwitch ? const Color(0xFF94A3B8) : const Color(0xFF475569),
                ),
              ],
            ),
          ),
        ),
        if (modeState.hasModifiedMode) ...[
          const SizedBox(height: 6),
          if (modifiedCount > 1 && isCurrentModified && currentDevice.isNotEmpty)
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    style: OutlinedButton.styleFrom(
                      visualDensity: VisualDensity.compact,
                      side: const BorderSide(color: Color(0xFFF59E0B)),
                      foregroundColor: const Color(0xFFFDE68A),
                      padding: const EdgeInsets.symmetric(vertical: 7),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(9)),
                    ),
                    onPressed: controlEnabled ? () => onRevert(currentDevice) : null,
                    child: const Text('恢复当前屏', style: TextStyle(fontSize: 11.5)),
                  ),
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: FilledButton(
                    style: FilledButton.styleFrom(
                      visualDensity: VisualDensity.compact,
                      backgroundColor: const Color(0xFFD97706),
                      foregroundColor: Colors.white,
                      padding: const EdgeInsets.symmetric(vertical: 7),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(9)),
                    ),
                    onPressed: controlEnabled ? () => onRevert('') : null,
                    child: const Text('恢复全部屏', style: TextStyle(fontSize: 11.5)),
                  ),
                ),
              ],
            )
          else
            SizedBox(
              width: double.infinity,
              child: FilledButton.icon(
                style: FilledButton.styleFrom(
                  visualDensity: VisualDensity.compact,
                  backgroundColor: const Color(0xFFD97706),
                  foregroundColor: Colors.white,
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(9)),
                ),
                onPressed: controlEnabled ? () => onRevert('') : null,
                icon: const Icon(Icons.restore_rounded, size: 15),
                label: const Text('恢复原始分辨率', style: TextStyle(fontSize: 12)),
              ),
            ),
        ],
      ],
    );
  }
}

class _QuickModeButton extends StatelessWidget {
  final String title;
  final String? badge;
  final String subtitle;
  final bool active;
  final bool enabled;
  final VoidCallback? onTap;

  const _QuickModeButton({
    required this.title,
    this.badge,
    required this.subtitle,
    required this.active,
    required this.enabled,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Opacity(
      opacity: enabled ? 1.0 : 0.48,
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: enabled ? onTap : null,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 8),
          decoration: BoxDecoration(
            color: active ? const Color(0xFF1E3A8A) : const Color(0xFF141D2B),
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: active ? const Color(0xFF60A5FA) : const Color(0xFF263346),
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      title,
                      style: const TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        color: Colors.white,
                      ),
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  if (badge != null) ...[
                    const SizedBox(width: 4),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                      decoration: BoxDecoration(
                        color: const Color(0x3334D399),
                        borderRadius: BorderRadius.circular(99),
                      ),
                      child: Text(
                        badge!,
                        style: const TextStyle(
                          fontSize: 9,
                          color: Color(0xFF6EE7B7),
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
              const SizedBox(height: 3),
              Text(
                subtitle,
                style: const TextStyle(
                  fontSize: 10,
                  color: Color(0xFF94A3B8),
                  fontFamily: 'monospace',
                ),
                overflow: TextOverflow.ellipsis,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class StageManualDisplayModeList extends StatefulWidget {
  final GroupedDisplayModes grouped;
  final HostDisplayMode? currentMode;
  final HostDisplayMode? originalMode;
  final HostDisplayMode? recommendedMode;
  final ValueChanged<HostDisplayMode> onSelect;
  final VoidCallback? onBack;

  const StageManualDisplayModeList({
    super.key,
    required this.grouped,
    this.currentMode,
    this.originalMode,
    this.recommendedMode,
    required this.onSelect,
    this.onBack,
  });

  @override
  State<StageManualDisplayModeList> createState() => _StageManualDisplayModeListState();
}

class _StageManualDisplayModeListState extends State<StageManualDisplayModeList> {
  bool _expandAll = false;

  Widget _buildModeTile(HostDisplayMode m) {
    final isCurrent = m.sameMode(widget.currentMode);
    final isOriginal = m.sameMode(widget.originalMode);
    final isRec = m.sameMode(widget.recommendedMode);

    return Padding(
      padding: const EdgeInsets.only(bottom: 5),
      child: InkWell(
        borderRadius: BorderRadius.circular(9),
        onTap: () => widget.onSelect(m),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          decoration: BoxDecoration(
            color: isCurrent ? const Color(0xFF1E3A8A) : const Color(0xFF111927),
            borderRadius: BorderRadius.circular(9),
            border: Border.all(
              color: isCurrent ? const Color(0xFF60A5FA) : const Color(0xFF243041),
            ),
          ),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  m.fullLabel,
                  style: const TextStyle(
                    fontSize: 12,
                    color: Colors.white,
                    fontFamily: 'monospace',
                    fontWeight: FontWeight.w500,
                  ),
                ),
              ),
              if (isCurrent) _tag('当前', const Color(0xFF38BDF8)),
              if (isOriginal) _tag('原始默认', const Color(0xFFFBBF24)),
              if (isRec && !isCurrent) _tag('推荐', const Color(0xFF34D399)),
            ],
          ),
        ),
      ),
    );
  }

  Widget _tag(String label, Color color) {
    return Container(
      margin: const EdgeInsets.only(left: 5),
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.16),
        borderRadius: BorderRadius.circular(99),
        border: Border.all(color: color.withValues(alpha: 0.7), width: 0.8),
      ),
      child: Text(
        label,
        style: TextStyle(fontSize: 9.5, color: color, fontWeight: FontWeight.w600),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final common = widget.grouped.commonModes;
    final all = widget.grouped.allModes;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (widget.onBack != null) ...[
          Row(
            children: [
              InkWell(
                borderRadius: BorderRadius.circular(8),
                onTap: widget.onBack,
                child: const Padding(
                  padding: EdgeInsets.symmetric(horizontal: 4, vertical: 4),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(Icons.arrow_back_rounded, size: 16, color: Color(0xFF93C5FD)),
                      SizedBox(width: 4),
                      Text(
                        '返回画面设置',
                        style: TextStyle(fontSize: 12, color: Color(0xFF93C5FD)),
                      ),
                    ],
                  ),
                ),
              ),
              const Spacer(),
              Text(
                '共 ${all.length} 档',
                style: const TextStyle(fontSize: 11, color: Color(0xFF94A3B8)),
              ),
            ],
          ),
          const SizedBox(height: 6),
        ],
        const Text(
          '常用分辨率（优选 60Hz）',
          style: TextStyle(fontSize: 11, color: Color(0xFF94A3B8), fontWeight: FontWeight.w600),
        ),
        const SizedBox(height: 5),
        if (common.isEmpty)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 8),
            child: Text('无常用分辨率', style: TextStyle(fontSize: 11.5, color: Color(0xFF64748B))),
          )
        else
          ...common.map(_buildModeTile),
        const SizedBox(height: 6),
        InkWell(
          borderRadius: BorderRadius.circular(8),
          onTap: () => setState(() => _expandAll = !_expandAll),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: Row(
              children: [
                Text(
                  '全部可用档位（${all.length} 档，含高刷）',
                  style: const TextStyle(
                    fontSize: 11,
                    color: Color(0xFF93C5FD),
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const Spacer(),
                Icon(
                  _expandAll ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                  size: 18,
                  color: const Color(0xFF93C5FD),
                ),
              ],
            ),
          ),
        ),
        if (_expandAll) ...[
          const SizedBox(height: 4),
          ...all.map(_buildModeTile),
        ],
      ],
    );
  }
}

Future<HostDisplayMode?> showPortraitDisplayModeSheet({
  required BuildContext context,
  required GroupedDisplayModes grouped,
  HostDisplayMode? currentMode,
  HostDisplayMode? originalMode,
  HostDisplayMode? recommendedMode,
  void Function(VoidCallback dismiss)? onRegisterDismiss,
}) {
  final maxH = math.min(520.0, MediaQuery.of(context).size.height * 0.62);
  return showModalBottomSheet<HostDisplayMode>(
    context: context,
    isScrollControlled: true,
    backgroundColor: const Color(0xFF0B1220),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
    ),
    builder: (ctx) {
      onRegisterDismiss?.call(() {
        if (ctx.mounted && ModalRoute.of(ctx)?.isCurrent == true) {
          Navigator.of(ctx).pop();
        }
      });
      return SafeArea(
        top: false,
        child: SizedBox(
          height: maxH,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    const Text(
                      '手动选择电脑分辨率',
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w700,
                        color: Colors.white,
                      ),
                    ),
                    const Spacer(),
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      onPressed: () => Navigator.of(ctx).pop(),
                      icon: const Icon(Icons.close_rounded, color: Color(0xFF94A3B8)),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Expanded(
                  child: SingleChildScrollView(
                    child: StageManualDisplayModeList(
                      grouped: grouped,
                      currentMode: currentMode,
                      originalMode: originalMode,
                      recommendedMode: recommendedMode,
                      onSelect: (m) => Navigator.of(ctx).pop(m),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    },
  );
}

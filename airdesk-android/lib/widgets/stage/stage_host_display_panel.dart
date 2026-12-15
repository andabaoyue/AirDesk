import 'dart:math' as math;
import 'dart:ui' show FontFeature;
// ignore: deprecated_member_use
import 'package:flutter/material.dart';

import '../../models/airdesk_models.dart';
import '../../services/display_mode_selector.dart';
import '../../theme/airdesk_theme.dart';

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
    final c = context.adColors;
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
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '电脑桌面大小',
                    style: TextStyle(
                      fontSize: 13,
                      color: c.textPrimary,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 1),
                  Text(
                    '直接改电脑分辨率，断开自动还原',
                    style: TextStyle(fontSize: 11.5, color: c.textSecondary),
                  ),
                ],
              ),
            ),
            TextButton.icon(
              style: TextButton.styleFrom(
                minimumSize: const Size(48, 36),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                foregroundColor: c.accent,
              ),
              onPressed: loading ? null : onRefresh,
              icon: loading
                  ? SizedBox(
                      width: 13,
                      height: 13,
                      child: CircularProgressIndicator(strokeWidth: 1.6, color: c.accent),
                    )
                  : const Icon(Icons.refresh_rounded, size: 15),
              label: Text(
                loading ? '加载中' : '刷新',
                style: const TextStyle(fontSize: 12),
              ),
            ),
          ],
        ),
        const SizedBox(height: 6),
        Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          decoration: BoxDecoration(
            color: c.surfaceSubtle,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: c.divider),
          ),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '$displayLabel · $currentModeText',
                  style: TextStyle(
                    fontSize: 12.5,
                    color: c.textPrimary,
                    fontWeight: FontWeight.w500,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (modeState.hasModifiedMode) ...[
                const SizedBox(width: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                  decoration: BoxDecoration(
                    color: c.accentSoft,
                    borderRadius: BorderRadius.circular(99),
                  ),
                  child: Text(
                    modifiedCount > 1 ? '已临时修改($modifiedCount屏)' : '已临时修改',
                    style: TextStyle(
                      fontSize: 11,
                      color: c.accent,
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
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
            decoration: BoxDecoration(
              color: c.warn.withValues(alpha: 0.12),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: c.warn.withValues(alpha: 0.45)),
            ),
            child: Row(
              children: [
                Icon(Icons.lock_outline_rounded, size: 15, color: c.warn),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    blockedReason,
                    style: TextStyle(fontSize: 12, color: c.textPrimary),
                  ),
                ),
              ],
            ),
          ),
        ],
        const SizedBox(height: 8),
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
            const SizedBox(width: 8),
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
          const SizedBox(height: 6),
          Text(
            aspectResult.honestNotice,
            style: TextStyle(
              fontSize: 11.5,
              color: c.textSecondary,
              height: 1.35,
            ),
          ),
        ],
        const SizedBox(height: 8),
        SizedBox(
          width: double.infinity,
          height: 44,
          child: OutlinedButton(
            style: OutlinedButton.styleFrom(
              side: BorderSide(color: canSwitch ? c.borderStrong : c.divider),
              backgroundColor: c.surfaceSubtle,
              padding: const EdgeInsets.symmetric(horizontal: 12),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
            ),
            onPressed: canSwitch ? () => onOpenManualList(grouped) : null,
            child: Row(
              children: [
                Icon(
                  Icons.tune_rounded,
                  size: 16,
                  color: canSwitch ? c.accent : c.textTertiary,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '手动选择分辨率（共 ${modes.length} 档）',
                    style: TextStyle(
                      fontSize: 12.5,
                      color: canSwitch ? c.textPrimary : c.textTertiary,
                    ),
                  ),
                ),
                Icon(
                  Icons.chevron_right_rounded,
                  size: 18,
                  color: canSwitch ? c.textSecondary : c.textTertiary,
                ),
              ],
            ),
          ),
        ),
        if (modeState.hasModifiedMode) ...[
          const SizedBox(height: 8),
          if (modifiedCount > 1 && isCurrentModified && currentDevice.isNotEmpty)
            Row(
              children: [
                Expanded(
                  child: SizedBox(
                    height: 44,
                    child: OutlinedButton(
                      style: OutlinedButton.styleFrom(
                        side: BorderSide(color: c.warn),
                        foregroundColor: c.warn,
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                      ),
                      onPressed: controlEnabled ? () => onRevert(currentDevice) : null,
                      child: const Text('恢复当前屏', style: TextStyle(fontSize: 12.5)),
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: SizedBox(
                    height: 44,
                    child: FilledButton(
                      style: FilledButton.styleFrom(
                        backgroundColor: c.warn,
                        foregroundColor: Colors.black,
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                      ),
                      onPressed: controlEnabled ? () => onRevert('') : null,
                      child: const Text('恢复全部屏', style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600)),
                    ),
                  ),
                ),
              ],
            )
          else
            SizedBox(
              width: double.infinity,
              height: 44,
              child: FilledButton.icon(
                style: FilledButton.styleFrom(
                  backgroundColor: c.warn,
                  foregroundColor: Colors.black,
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
                ),
                onPressed: controlEnabled ? () => onRevert('') : null,
                icon: const Icon(Icons.restore_rounded, size: 17),
                label: const Text('恢复原始分辨率', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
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
    final c = context.adColors;
    return Opacity(
      opacity: enabled ? 1.0 : 0.48,
      child: Material(
        color: active ? c.accentSoft : c.surfaceSubtle,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(10),
          side: BorderSide(color: active ? c.accent : c.divider),
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: enabled ? onTap : null,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 54),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          title,
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            color: c.textPrimary,
                          ),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                      if (badge != null) ...[
                        const SizedBox(width: 4),
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
                          decoration: BoxDecoration(
                            color: c.ok.withValues(alpha: 0.16),
                            borderRadius: BorderRadius.circular(99),
                          ),
                          child: Text(
                            badge!,
                            style: TextStyle(
                              fontSize: 11,
                              color: c.ok,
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
                    style: TextStyle(
                      fontSize: 11.5,
                      color: c.textSecondary,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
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

  Widget _buildModeRow(AirDeskColors c, HostDisplayMode m) {
    final isCurrent = m.sameMode(widget.currentMode);
    final isOriginal = m.sameMode(widget.originalMode);
    final isRec = m.sameMode(widget.recommendedMode);

    return InkWell(
      onTap: () => widget.onSelect(m),
      child: Container(
        color: isCurrent ? c.accentSoft : Colors.transparent,
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
        child: Row(
          children: [
            Expanded(
              child: Text(
                m.fullLabel,
                style: TextStyle(
                  fontSize: 13,
                  color: c.textPrimary,
                  fontWeight: isCurrent ? FontWeight.w600 : FontWeight.w500,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ),
            if (isCurrent) _tag('当前', c.accent),
            if (isOriginal) _tag('原始默认', c.warn),
            if (isRec && !isCurrent) _tag('推荐', c.ok),
          ],
        ),
      ),
    );
  }

  Widget _buildModeGroup(AirDeskColors c, List<HostDisplayMode> items) {
    return Material(
      color: c.surfaceSubtle,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: c.divider),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          for (int i = 0; i < items.length; i++) ...[
            if (i > 0) Divider(height: 1, thickness: 1, color: c.divider),
            _buildModeRow(c, items[i]),
          ],
        ],
      ),
    );
  }

  Widget _tag(String label, Color color) {
    return Container(
      margin: const EdgeInsets.only(left: 6),
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.16),
        borderRadius: BorderRadius.circular(99),
      ),
      child: Text(
        label,
        style: TextStyle(fontSize: 11, color: color, fontWeight: FontWeight.w600),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    final common = widget.grouped.commonModes;
    final all = widget.grouped.allModes;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (widget.onBack != null) ...[
          Row(
            children: [
              TextButton.icon(
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  foregroundColor: c.accent,
                ),
                onPressed: widget.onBack,
                icon: const Icon(Icons.arrow_back_rounded, size: 17),
                label: const Text('返回画面设置', style: TextStyle(fontSize: 13)),
              ),
              const Spacer(),
              Text(
                '共 ${all.length} 档',
                style: TextStyle(fontSize: 12, color: c.textSecondary),
              ),
            ],
          ),
          const SizedBox(height: 6),
        ],
        Text(
          '常用分辨率（优选 60Hz）',
          style: TextStyle(fontSize: 12, color: c.textSecondary, fontWeight: FontWeight.w600),
        ),
        const SizedBox(height: 6),
        if (common.isEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 8),
            child: Text('无常用分辨率', style: TextStyle(fontSize: 12.5, color: c.textTertiary)),
          )
        else
          _buildModeGroup(c, common),
        const SizedBox(height: 8),
        InkWell(
          borderRadius: BorderRadius.circular(8),
          onTap: () => setState(() => _expandAll = !_expandAll),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 4),
            child: Row(
              children: [
                Text(
                  '全部可用档位（${all.length} 档，含高刷）',
                  style: TextStyle(
                    fontSize: 12.5,
                    color: c.accent,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const Spacer(),
                Icon(
                  _expandAll ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                  size: 19,
                  color: c.accent,
                ),
              ],
            ),
          ),
        ),
        if (_expandAll && all.isNotEmpty) ...[
          const SizedBox(height: 4),
          _buildModeGroup(c, all),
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
    backgroundColor: const Color(0xFF16171B),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
    ),
    builder: (ctx) {
      onRegisterDismiss?.call(() {
        if (ctx.mounted && ModalRoute.of(ctx)?.isCurrent == true) {
          Navigator.of(ctx).pop();
        }
      });
      return Theme(
        data: buildAirDeskDarkTheme(),
        child: SafeArea(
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
                          fontSize: 15,
                          fontWeight: FontWeight.w700,
                          color: Color(0xFFF3F4F6),
                        ),
                      ),
                      const Spacer(),
                      IconButton(
                        onPressed: () => Navigator.of(ctx).pop(),
                        icon: const Icon(Icons.close_rounded, color: Color(0xFF9CA3AF)),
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
        ),
      );
    },
  );
}

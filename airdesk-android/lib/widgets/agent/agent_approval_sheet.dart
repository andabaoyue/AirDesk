import 'dart:async';
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../../services/mobile_agent_executor.dart';
import '../../services/native_bridge.dart';
import '../../theme/airdesk_theme.dart';

/// Ultra-compact left-docked status capsule inside RemoteStagePage:
/// - Collapsed state: `[● MCP > | 熔断]` when active, or `[● MCP > | 开启]` when off/paused.
/// - Tapping `MCP` opens the in-stage Quick Settings sheet so all Mobile MCP options
///   can be tuned live without exiting the remote desktop stream.
class AgentStatusPill extends StatelessWidget {
  final MobileAgentExecutor executor;
  final VoidCallback onOpenSettings;
  final VoidCallback onEmergencyStop;
  final VoidCallback onEnableOrResume;

  const AgentStatusPill({
    super.key,
    required this.executor,
    required this.onOpenSettings,
    required this.onEmergencyStop,
    required this.onEnableOrResume,
  });

  @override
  Widget build(BuildContext context) {
    if (executor.isEphemeralSession) {
      return const SizedBox.shrink();
    }
    final c = context.adColors;
    final mode = executor.effectiveMode;
    final isOff = mode == MobileAgentBridgeMode.off;
    final paused = executor.paused;
    final isRunning = !isOff && !paused;
    final busy = executor.isBusy;

    final dotColor = isOff
        ? c.textSecondary
        : paused
            ? const Color(0xFFF59E0B)
            : busy
                ? const Color(0xFF22C55E)
                : c.accent;

    return Material(
      color: Colors.transparent,
      child: Container(
        padding: const EdgeInsets.fromLTRB(8, 4, 5, 4),
        decoration: BoxDecoration(
          color: c.surface.withValues(alpha: 0.90),
          borderRadius: BorderRadius.circular(18),
          border: Border.all(
            color: paused
                ? const Color(0xFFF59E0B)
                : busy
                    ? c.accent
                    : c.divider,
          ),
          boxShadow: [
            BoxShadow(
              color: Colors.black.withValues(alpha: 0.16),
              blurRadius: 8,
              offset: const Offset(0, 2),
            ),
          ],
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            InkWell(
              onTap: () {
                HapticFeedback.selectionClick();
                onOpenSettings();
              },
              borderRadius: BorderRadius.circular(12),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 3),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 7,
                      height: 7,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: dotColor,
                      ),
                    ),
                    const SizedBox(width: 5),
                    Text(
                      'MCP',
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w700,
                        color: c.textPrimary,
                        letterSpacing: 0.2,
                      ),
                    ),
                    const SizedBox(width: 2),
                    Icon(
                      Icons.chevron_right_rounded,
                      size: 14,
                      color: c.textSecondary,
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(width: 4),
            InkWell(
              onTap: () {
                HapticFeedback.lightImpact();
                if (isRunning) {
                  onEmergencyStop();
                } else {
                  onEnableOrResume();
                }
              },
              borderRadius: BorderRadius.circular(12),
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                decoration: BoxDecoration(
                  color: isRunning
                      ? const Color(0xFFDC2626)
                      : c.accent,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Text(
                  isRunning ? '熔断' : '开启',
                  style: const TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                    color: Colors.white,
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Opens an in-stage bottom sheet so the user can configure Reverse Mobile MCP
/// (mode, E-Stop / Enable, channel resync, auto-downgrade, system permissions,
/// and live sanitized audit log) without exiting the remote desktop session.
Future<void> showMobileMcpQuickSheet({
  required BuildContext context,
  required MobileAgentExecutor executor,
  required bool Function() isChannelOpen,
  required VoidCallback onEmergencyStop,
  required Future<bool> Function() onEnableOrResume,
  required Future<bool> Function() onResyncChannel,
  required VoidCallback onReconnectSession,
}) async {
  unawaited(executor.refreshCapabilities());
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    constraints: const BoxConstraints(maxWidth: 560),
    backgroundColor: context.adColors.surface,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
    ),
    builder: (sheetCtx) {
      return ListenableBuilder(
        listenable: executor,
        builder: (ctx, _) {
          final c = ctx.adColors;
          final mode = executor.effectiveMode;
          final paused = executor.paused;
          final channelOk = isChannelOpen();
          final tiers = executor.tiers;
          final isRunning = mode != MobileAgentBridgeMode.off && !paused;

          return SafeArea(
            child: ConstrainedBox(
              constraints: BoxConstraints(
                maxHeight: MediaQuery.of(ctx).size.height * 0.82,
              ),
              child: SingleChildScrollView(
                padding: const EdgeInsets.fromLTRB(16, 14, 16, 20),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  Text(
                                    '反向手机 MCP 快捷控制',
                                    style: TextStyle(
                                      fontSize: 15.5,
                                      fontWeight: FontWeight.w700,
                                      color: c.textPrimary,
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 7,
                                      vertical: 2,
                                    ),
                                    decoration: BoxDecoration(
                                      color: channelOk
                                          ? c.okSoft
                                          : c.surfaceSubtle,
                                      borderRadius: BorderRadius.circular(99),
                                    ),
                                    child: Text(
                                      channelOk
                                          ? (paused ? '已熔断' : '通道在线')
                                          : '通道离线',
                                      style: TextStyle(
                                        fontSize: 11,
                                        fontWeight: FontWeight.w600,
                                        color: channelOk
                                            ? (paused
                                                ? const Color(0xFFF59E0B)
                                                : c.ok)
                                            : c.textSecondary,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 2),
                              Text(
                                '串流中实时生效，无需退回首页设置（电脑端端口 47831）',
                                style: TextStyle(
                                  fontSize: 11.5,
                                  color: c.textSecondary,
                                ),
                              ),
                            ],
                          ),
                        ),
                        IconButton(
                          tooltip: '刷新权限状态',
                          onPressed: () => executor.refreshCapabilities(),
                          icon: Icon(
                            Icons.refresh_rounded,
                            color: c.textSecondary,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    SegmentedButton<MobileAgentBridgeMode>(
                      segments: const [
                        ButtonSegment(
                          value: MobileAgentBridgeMode.off,
                          label: Text('关闭'),
                        ),
                        ButtonSegment(
                          value: MobileAgentBridgeMode.readonly,
                          label: Text('只读'),
                        ),
                        ButtonSegment(
                          value: MobileAgentBridgeMode.confirm,
                          label: Text('审批'),
                        ),
                        ButtonSegment(
                          value: MobileAgentBridgeMode.full,
                          label: Text('全权'),
                        ),
                      ],
                      selected: {mode},
                      onSelectionChanged: (sel) async {
                        await executor.setConfiguredMode(sel.first);
                      },
                    ),
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: [
                        if (isRunning)
                          FilledButton.icon(
                            style: FilledButton.styleFrom(
                              backgroundColor: const Color(0xFFDC2626),
                            ),
                            onPressed: onEmergencyStop,
                            icon: const Icon(Icons.stop_circle_outlined, size: 16),
                            label: const Text('一键熔断'),
                          )
                        else
                          FilledButton.icon(
                            onPressed: () async {
                              await onEnableOrResume();
                            },
                            icon: const Icon(Icons.play_arrow_rounded, size: 16),
                            label: Text(paused ? '恢复开启' : '立即开启'),
                          ),
                        OutlinedButton.icon(
                          onPressed: () async {
                            final synced = await onResyncChannel();
                            if (!synced && ctx.mounted) {
                              Navigator.of(ctx).pop();
                              onReconnectSession();
                            }
                          },
                          icon: const Icon(Icons.sync_rounded, size: 16),
                          label: Text(channelOk ? '重新同步 MCP' : '重连会话'),
                        ),
                      ],
                    ),
                    SwitchListTile.adaptive(
                      contentPadding: EdgeInsets.zero,
                      title: Text(
                        '全权模式 30 分钟后自动回落「审批」',
                        style: TextStyle(fontSize: 13, color: c.textPrimary),
                      ),
                      value: executor.autoDowngradeFull,
                      onChanged: (v) => executor.setAutoDowngradeFull(v),
                    ),
                    Divider(color: c.divider),
                    Text(
                      '能力与系统授权',
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w700,
                        color: c.textPrimary,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 8,
                      runSpacing: 6,
                      children: [
                        ActionChip(
                          label: Text(
                            tiers.accessibility ? '无障碍: 已开' : '开启无障碍',
                            style: TextStyle(
                              fontSize: 12,
                              color: tiers.accessibility ? c.ok : c.textPrimary,
                            ),
                          ),
                          onPressed: () =>
                              NativeBridge.mobileAgentOpenAccessibilitySettings(),
                        ),
                        ActionChip(
                          label: Text(
                            tiers.overlayPermission ? '悬浮窗: 已开' : '开启悬浮窗',
                            style: TextStyle(
                              fontSize: 12,
                              color:
                                  tiers.overlayPermission ? c.ok : c.textPrimary,
                            ),
                          ),
                          onPressed: () =>
                              NativeBridge.mobileAgentOpenOverlaySettings(),
                        ),
                        ActionChip(
                          label: const Text(
                            '通知设置',
                            style: TextStyle(fontSize: 12),
                          ),
                          onPressed: () =>
                              NativeBridge.mobileAgentOpenNotificationSettings(),
                        ),
                        ActionChip(
                          label: const Text(
                            '后台弹出界面',
                            style: TextStyle(fontSize: 12),
                          ),
                          onPressed: () =>
                              NativeBridge.mobileAgentOpenAppDetailsSettings(),
                        ),
                      ],
                    ),
                    if (tiers.sandboxRoot.isNotEmpty) ...[
                      const SizedBox(height: 6),
                      Text(
                        '沙盒目录: ${tiers.sandboxRoot}',
                        style: TextStyle(fontSize: 11, color: c.textSecondary),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                    if (executor.auditLog.isNotEmpty) ...[
                      Divider(color: c.divider),
                      Text(
                        '最近调用记录 (${executor.auditLog.length})',
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w700,
                          color: c.textPrimary,
                        ),
                      ),
                      const SizedBox(height: 4),
                      for (final entry in executor.auditLog.take(8))
                        Padding(
                          padding: const EdgeInsets.only(bottom: 3),
                          child: Text(
                            '[${entry.outcome}] ${entry.tool}: ${entry.summary} (${entry.durationMs}ms)',
                            style: TextStyle(
                              fontSize: 11.5,
                              color: c.textSecondary,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                    ],
                  ],
                ),
              ),
            ),
          );
        },
      );
    },
  );
}

/// Non-blocking 25-second countdown approval sheet displayed inside the app
/// when PC Coding Agent requests a write/interactive mobile tool in `confirm` mode.
class AgentApprovalCard extends StatefulWidget {
  final MobileAgentApprovalRequest request;
  final ValueChanged<bool> onDecision;

  const AgentApprovalCard({
    super.key,
    required this.request,
    required this.onDecision,
  });

  @override
  State<AgentApprovalCard> createState() => _AgentApprovalCardState();
}

class _AgentApprovalCardState extends State<AgentApprovalCard> {
  Timer? _tick;
  int _remainingMs = 0;
  bool? _submittedDecision;

  @override
  void initState() {
    super.initState();
    _syncRemaining();
    _tick = Timer.periodic(const Duration(milliseconds: 200), (_) {
      if (!mounted) return;
      _syncRemaining();
    });
  }

  @override
  void didUpdateWidget(covariant AgentApprovalCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.request.confirmId != widget.request.confirmId) {
      _submittedDecision = null;
      _syncRemaining();
    }
  }

  void _handleDecision(bool approved) {
    if (_submittedDecision != null) return;
    HapticFeedback.lightImpact();
    setState(() => _submittedDecision = approved);
    widget.onDecision(approved);
  }

  void _syncRemaining() {
    final elapsed =
        DateTime.now().millisecondsSinceEpoch - widget.request.createdAtMs;
    final left = (widget.request.timeoutMs - elapsed).clamp(0, widget.request.timeoutMs);
    if (mounted) {
      setState(() => _remainingMs = left);
    }
  }

  @override
  void dispose() {
    _tick?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    final req = widget.request;
    final sec = (_remainingMs / 1000).ceil();
    final progress = req.timeoutMs > 0
        ? (_remainingMs / req.timeoutMs).clamp(0.0, 1.0)
        : 0.0;
    final isHigh = req.risk == 'high';

    return Material(
      color: Colors.transparent,
      child: Container(
        constraints: const BoxConstraints(maxWidth: 420),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: c.surface,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(
            color: isHigh ? const Color(0xFFF59E0B) : c.accent,
            width: 1.2,
          ),
          boxShadow: [
            BoxShadow(
              color: Colors.black.withValues(alpha: 0.24),
              blurRadius: 16,
              offset: const Offset(0, 6),
            ),
          ],
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(
                  isHigh ? Icons.shield_outlined : Icons.auto_awesome_outlined,
                  size: 18,
                  color: isHigh ? const Color(0xFFF59E0B) : c.accent,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '电脑 AI 请求操作手机 (${req.tool})',
                    style: TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w700,
                      color: c.textPrimary,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                Text(
                  '${sec}s',
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: c.textSecondary,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              req.summary,
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w600,
                color: c.textPrimary,
              ),
            ),
            if (req.detail.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(
                req.detail,
                style: TextStyle(fontSize: 12, color: c.textSecondary),
                maxLines: 4,
                overflow: TextOverflow.ellipsis,
              ),
            ],
            const SizedBox(height: 10),
            ClipRRect(
              borderRadius: BorderRadius.circular(4),
              child: LinearProgressIndicator(
                value: progress,
                minHeight: 3,
                backgroundColor: c.divider,
                color: isHigh ? const Color(0xFFF59E0B) : c.accent,
              ),
            ),
            const SizedBox(height: 10),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                OutlinedButton(
                  style: OutlinedButton.styleFrom(
                    minimumSize: const Size(84, 42),
                  ),
                  onPressed: _submittedDecision == null
                      ? () => _handleDecision(false)
                      : null,
                  child: Text(_submittedDecision == false ? '已拒绝' : '拒绝'),
                ),
                const SizedBox(width: 10),
                FilledButton(
                  style: FilledButton.styleFrom(
                    minimumSize: const Size(104, 42),
                  ),
                  onPressed: _submittedDecision == null
                      ? () => _handleDecision(true)
                      : null,
                  child: Text(_submittedDecision == true ? '已允许' : '允许本次'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

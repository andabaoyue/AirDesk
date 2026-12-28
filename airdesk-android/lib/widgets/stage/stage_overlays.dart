// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../../models/airdesk_models.dart';
import '../../services/display_mode_selector.dart';
import '../../services/engines/cruise_cas_shader.dart';
import '../../services/keyboard_remap.dart';
import '../../services/traffic_meter.dart';
import '../../services/webrtc_session_service.dart';
import '../../theme/airdesk_theme.dart';
import 'stage_host_display_panel.dart';
import 'stage_video_layer.dart';

class StageTouchpadQuickButtons extends StatefulWidget {
  final bool controlEnabled;
  final bool splitLayout;
  final bool dragLocked;
  final VoidCallback onToggleDragLock;
  final void Function(String button, String state) onMouseButton;

  const StageTouchpadQuickButtons({
    super.key,
    required this.controlEnabled,
    this.splitLayout = true,
    this.dragLocked = false,
    required this.onToggleDragLock,
    required this.onMouseButton,
  });

  @override
  State<StageTouchpadQuickButtons> createState() => _StageTouchpadQuickButtonsState();
}

class _StageTouchpadQuickButtonsState extends State<StageTouchpadQuickButtons> {
  final Map<int, String> _activePointers = {};

  void _pressPointer(int pointerId, String button) {
    if (!widget.controlEnabled) return;
    if (_activePointers.containsKey(pointerId)) return;
    if (button == 'left' && widget.dragLocked) {
      HapticFeedback.selectionClick();
      widget.onToggleDragLock();
      return;
    }
    setState(() => _activePointers[pointerId] = button);
    HapticFeedback.selectionClick();
    widget.onMouseButton(button, 'down');
  }

  void _releasePointer(int pointerId) {
    final button = _activePointers.remove(pointerId);
    if (button == null) return;
    if (mounted) setState(() {});
    if (widget.controlEnabled) {
      widget.onMouseButton(button, 'up');
    }
  }

  @override
  void dispose() {
    final dangling = _activePointers.values.toList();
    _activePointers.clear();
    if (widget.controlEnabled) {
      for (final btn in dangling) {
        widget.onMouseButton(btn, 'up');
      }
    }
    super.dispose();
  }

  Widget _holdButton({
    required String label,
    required String button,
    double minWidth = 58,
    double verticalPadding = 12,
    bool highlight = false,
  }) {
    final pressed = _activePointers.values.contains(button) || highlight;
    return Listener(
      behavior: HitTestBehavior.opaque,
      onPointerDown: (ev) => _pressPointer(ev.pointer, button),
      onPointerUp: (ev) => _releasePointer(ev.pointer),
      onPointerCancel: (ev) => _releasePointer(ev.pointer),
      child: Container(
        constraints: BoxConstraints(minWidth: minWidth),
        padding: EdgeInsets.symmetric(horizontal: 12, vertical: verticalPadding),
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: pressed ? const Color(0xCC2563EB) : const Color(0xB80F172A),
          borderRadius: BorderRadius.circular(11),
          border: Border.all(
            color: pressed ? const Color(0xFF60A5FA) : const Color(0xFF334155),
          ),
        ),
        child: Text(
          label,
          style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: Colors.white),
        ),
      ),
    );
  }

  Widget _dragLockButton() {
    final active = widget.dragLocked;
    return Listener(
      behavior: HitTestBehavior.opaque,
      onPointerDown: (_) {
        if (!widget.controlEnabled) return;
        HapticFeedback.mediumImpact();
        widget.onToggleDragLock();
      },
      child: Container(
        constraints: const BoxConstraints(minWidth: 58),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 12),
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: active ? const Color(0xD9D97706) : const Color(0xB80F172A),
          borderRadius: BorderRadius.circular(11),
          border: Border.all(
            color: active ? const Color(0xFFFBBF24) : const Color(0xFF334155),
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              active ? Icons.lock_rounded : Icons.open_with_rounded,
              size: 13,
              color: Colors.white,
            ),
            const SizedBox(width: 3),
            Text(
              active ? '拖拽中' : '拖拽锁',
              style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: Colors.white),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (!widget.splitLayout) {
      return Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          _holdButton(label: '左键', button: 'left', highlight: widget.dragLocked),
          const SizedBox(width: 8),
          _holdButton(label: '右键', button: 'right'),
        ],
      );
    }

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            _dragLockButton(),
            const SizedBox(width: 6),
            _holdButton(label: '中键', button: 'middle', minWidth: 50, verticalPadding: 11),
          ],
        ),
        const SizedBox(height: 6),
        Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            _holdButton(
              label: '左键',
              button: 'left',
              minWidth: 74,
              verticalPadding: 14,
              highlight: widget.dragLocked,
            ),
            const SizedBox(width: 6),
            _holdButton(label: '右键', button: 'right', minWidth: 62, verticalPadding: 14),
          ],
        ),
      ],
    );
  }
}

class StageTouchpadScrollStrip extends StatefulWidget {
  final bool controlEnabled;
  final ValueChanged<double> onScrollDelta;

  const StageTouchpadScrollStrip({
    super.key,
    required this.controlEnabled,
    required this.onScrollDelta,
  });

  @override
  State<StageTouchpadScrollStrip> createState() => _StageTouchpadScrollStripState();
}

class _StageTouchpadScrollStripState extends State<StageTouchpadScrollStrip> {
  int? _activePointerId;
  double? _lastY;
  double _hapticAccum = 0.0;

  @override
  Widget build(BuildContext context) {
    final active = _activePointerId != null;
    return Listener(
      behavior: HitTestBehavior.opaque,
      onPointerDown: (ev) {
        if (!widget.controlEnabled || _activePointerId != null) return;
        setState(() {
          _activePointerId = ev.pointer;
          _lastY = ev.localPosition.dy;
          _hapticAccum = 0.0;
        });
      },
      onPointerMove: (ev) {
        if (!widget.controlEnabled || ev.pointer != _activePointerId || _lastY == null) return;
        final dy = ev.localPosition.dy - _lastY!;
        _lastY = ev.localPosition.dy;
        if (dy.abs() < 0.8) return;
        widget.onScrollDelta((-dy / 18.0).clamp(-4.0, 4.0));
        _hapticAccum += dy.abs();
        if (_hapticAccum >= 22.0) {
          _hapticAccum = 0.0;
          HapticFeedback.selectionClick();
        }
      },
      onPointerUp: (ev) {
        if (ev.pointer != _activePointerId) return;
        setState(() {
          _activePointerId = null;
          _lastY = null;
          _hapticAccum = 0.0;
        });
      },
      onPointerCancel: (ev) {
        if (ev.pointer != _activePointerId) return;
        setState(() {
          _activePointerId = null;
          _lastY = null;
          _hapticAccum = 0.0;
        });
      },
      child: Container(
        width: 28,
        height: 156,
        decoration: BoxDecoration(
          color: active ? const Color(0xBB1E3A8A) : const Color(0x880F172A),
          borderRadius: BorderRadius.circular(14),
          border: Border.all(
            color: active ? const Color(0xFF60A5FA) : const Color(0xFF334155),
          ),
        ),
        child: const Column(
          mainAxisAlignment: MainAxisAlignment.spaceEvenly,
          children: [
            Icon(Icons.keyboard_arrow_up_rounded, size: 15, color: Color(0xFF94A3B8)),
            Icon(Icons.drag_handle_rounded, size: 14, color: Color(0xFFCBD5E1)),
            Icon(Icons.keyboard_arrow_down_rounded, size: 15, color: Color(0xFF94A3B8)),
          ],
        ),
      ),
    );
  }
}

class StageVirtualKeyboard extends StatelessWidget {
  final TextEditingController imeController;
  final Set<String> lockedMods;
  final bool controlEnabled;
  final ValueChanged<String> onKeyTap;
  final ValueChanged<String> onToggleMod;
  final ValueChanged<List<String>> onCombo;
  final VoidCallback onSendText;
  final VoidCallback onSendSas;
  final VoidCallback onHide;

  const StageVirtualKeyboard({
    super.key,
    required this.imeController,
    required this.lockedMods,
    required this.controlEnabled,
    required this.onKeyTap,
    required this.onToggleMod,
    required this.onCombo,
    required this.onSendText,
    required this.onSendSas,
    required this.onHide,
  });

  Widget _keyBtn(String label, {String? code, String? mod, VoidCallback? onTap}) {
    final isModActive = mod != null && lockedMods.contains(mod);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 2),
      child: InkWell(
        onTap: onTap ??
            () {
              if (mod != null) {
                onToggleMod(mod);
              } else if (code != null) {
                onKeyTap(code);
              }
            },
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          decoration: BoxDecoration(
            color: isModActive ? const Color(0xFF2F6FEB) : const Color(0xFF1E2026),
            borderRadius: BorderRadius.circular(7),
            border: Border.all(color: const Color(0xFF475569)),
          ),
          child: Text(label, style: const TextStyle(fontSize: 12, fontFamily: 'monospace')),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
      decoration: const BoxDecoration(
        color: Color(0xEB090D14),
        border: Border(top: BorderSide(color: Color(0x4494A3B8))),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Expanded(
                child: TextField(
                  controller: imeController,
                  decoration: const InputDecoration(
                    hintText: '输入中文或任意文本后点右侧发送...',
                    isDense: true,
                    contentPadding: EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    border: OutlineInputBorder(),
                  ),
                ),
              ),
              const SizedBox(width: 6),
              FilledButton(
                onPressed: onSendText,
                child: const Text('发送文本'),
              ),
              IconButton(
                onPressed: onHide,
                icon: const Icon(Icons.keyboard_hide_rounded),
              ),
            ],
          ),
          const SizedBox(height: 6),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                _keyBtn('Esc', code: 'Escape'),
                _keyBtn('Tab', code: 'Tab'),
                _keyBtn('Ctrl', mod: 'ControlLeft'),
                _keyBtn('Alt', mod: 'AltLeft'),
                _keyBtn('Shift', mod: 'ShiftLeft'),
                _keyBtn('Win', mod: 'MetaLeft'),
                _keyBtn('Bksp', code: 'Backspace'),
                _keyBtn('Del', code: 'Delete'),
                _keyBtn('Enter', code: 'Enter'),
                _keyBtn('←', code: 'ArrowLeft'),
                _keyBtn('↑', code: 'ArrowUp'),
                _keyBtn('↓', code: 'ArrowDown'),
                _keyBtn('→', code: 'ArrowRight'),
                _keyBtn('Ctrl+C', onTap: () => onCombo(['ControlLeft', 'KeyC'])),
                _keyBtn('Ctrl+V', onTap: () => onCombo(['ControlLeft', 'KeyV'])),
                _keyBtn('Ctrl+Z', onTap: () => onCombo(['ControlLeft', 'KeyZ'])),
                _keyBtn('Alt+Tab', onTap: () => onCombo(['AltLeft', 'Tab'])),
                _keyBtn('Win+D', onTap: () => onCombo(['MetaLeft', 'KeyD'])),
                _keyBtn(
                  'Ctrl+Alt+Del',
                  onTap: () {
                    if (!controlEnabled) return;
                    onSendSas();
                  },
                ),
                _keyBtn('F4', code: 'F4'),
                _keyBtn('F5', code: 'F5'),
                _keyBtn('F11', code: 'F11'),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class StageControlDrawer extends StatelessWidget {
  final WebRtcSessionService session;
  final int activeTab;
  final ScenePreset preset;
  final ViewScaleMode scaleMode;
  final double fillRatio;
  final InputControlMode inputMode;
  final String contentHint;
  final bool preferHevc;
  final bool pointerCaptureEnabled;
  final bool autoSyncClipboard;
  final bool showHud;
  final bool showVkb;
  final String streamOrientation;
  final KeyRemapMode keyRemapMode;
  final ValueChanged<KeyRemapMode>? onChangeKeyRemapMode;
  final bool touchpadSplitLayout;
  final bool touchpadLeftHanded;
  final bool showShortcutBar;
  final bool showManualDisplayModes;
  final ValueChanged<int> onTabChanged;
  final ValueChanged<ScenePreset> onApplyPreset;
  final VoidCallback? onRefreshHostDisplayModes;
  final ValueChanged<HostDisplayMode>? onSelectHostDisplayMode;
  final ValueChanged<String>? onRevertHostDisplayMode;
  final ValueChanged<GroupedDisplayModes>? onOpenManualDisplayModes;
  final VoidCallback? onCloseManualDisplayModes;
  final ValueChanged<String>? onSwitchDisplay;
  final ValueChanged<ViewScaleMode> onChangeScaleMode;
  final ValueChanged<double> onPreviewFillRatio;
  final ValueChanged<double> onCommitFillRatio;
  final ValueChanged<InputControlMode> onChangeInputMode;
  final ValueChanged<String> onChangeContentHint;
  final ValueChanged<bool> onChangePreferHevc;
  final ValueChanged<bool> onChangePointerCapture;
  final ValueChanged<bool> onChangeAutoClipboard;
  final ValueChanged<String>? onChangeStreamOrientation;
  final ValueChanged<bool>? onChangeTouchpadSplitLayout;
  final ValueChanged<bool>? onChangeTouchpadLeftHanded;
  final ValueChanged<bool>? onToggleShortcutBar;
  final VoidCallback onToggleAudio;
  final VoidCallback onToggleHud;
  final VoidCallback onToggleVkb;
  final VoidCallback onPullClipboard;
  final VoidCallback onPushClipboard;
  final VoidCallback? onPickAndSendClipboardImage;
  final ValueChanged<bool>? onTogglePrivacyCurtain;
  final VoidCallback onPickAndSendFile;
  final VoidCallback onEnterPip;
  final VoidCallback onReconnect;
  final VoidCallback onCloseDrawer;
  final VoidCallback onExitStage;

  const StageControlDrawer({
    super.key,
    required this.session,
    required this.activeTab,
    required this.preset,
    required this.scaleMode,
    required this.fillRatio,
    required this.inputMode,
    required this.contentHint,
    required this.preferHevc,
    required this.pointerCaptureEnabled,
    required this.autoSyncClipboard,
    required this.showHud,
    required this.showVkb,
    this.streamOrientation = 'landscape',
    this.keyRemapMode = KeyRemapMode.auto,
    this.onChangeKeyRemapMode,
    this.touchpadSplitLayout = true,
    this.touchpadLeftHanded = false,
    this.showShortcutBar = true,
    this.showManualDisplayModes = false,
    required this.onTabChanged,
    required this.onApplyPreset,
    this.onRefreshHostDisplayModes,
    this.onSelectHostDisplayMode,
    this.onRevertHostDisplayMode,
    this.onOpenManualDisplayModes,
    this.onCloseManualDisplayModes,
    this.onSwitchDisplay,
    required this.onChangeScaleMode,
    required this.onPreviewFillRatio,
    required this.onCommitFillRatio,
    required this.onChangeInputMode,
    required this.onChangeContentHint,
    required this.onChangePreferHevc,
    required this.onChangePointerCapture,
    required this.onChangeAutoClipboard,
    this.onChangeStreamOrientation,
    this.onChangeTouchpadSplitLayout,
    this.onChangeTouchpadLeftHanded,
    this.onToggleShortcutBar,
    required this.onToggleAudio,
    required this.onToggleHud,
    required this.onToggleVkb,
    required this.onPullClipboard,
    required this.onPushClipboard,
    this.onPickAndSendClipboardImage,
    this.onTogglePrivacyCurtain,
    required this.onPickAndSendFile,
    required this.onEnterPip,
    required this.onReconnect,
    required this.onCloseDrawer,
    required this.onExitStage,
  });

  String _shortPresetSpec(ScenePreset p) {
    final bps = p.bitrateKbps >= 1000
        ? '${(p.bitrateKbps / 1000).round()}M'
        : '${p.bitrateKbps}K';
    final res = p.resolution == 'native' ? '原生' : p.resolution;
    return '$res·${p.fps}f·$bps';
  }

  String _formatFileBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
    return '${(bytes / (1024 * 1024)).toStringAsFixed(2)} MB';
  }

  Widget _buildResolutionAdapterSection(BuildContext context) {
    final c = context.adColors;
    final mq = MediaQuery.of(context);
    final stageW = mq.size.width;
    final stageH = mq.size.height;
    final isPortrait = stageH > stageW;
    final stageSize = Size(stageW, stageH);
    final physW = (stageW * mq.devicePixelRatio).round();
    final physH = (stageH * mq.devicePixelRatio).round();
    final phoneRatio9 = stageH > 0 ? (stageW / stageH * 9).toStringAsFixed(1) : '--';

    final eff = effectiveStageVideoSize(
      renderer: session.remoteRenderer,
      fallbackTxW: session.telemetry.txW,
      fallbackTxH: session.telemetry.txH,
      rotation: session.remoteRenderer.value.rotation,
    );
    final pcW = eff.width.round();
    final pcH = eff.height.round();
    final pcRatio9 = eff.height > 0 ? (eff.width / eff.height * 9).toStringAsFixed(1) : '--';

    final rect = computeStageVideoRect(
      stageSize: stageSize,
      renderer: session.remoteRenderer,
      scaleMode: scaleMode,
      fillRatio: fillRatio,
      fallbackTxW: session.telemetry.txW,
      fallbackTxH: session.telemetry.txH,
      rotation: session.remoteRenderer.value.rotation,
    );
    final pcAspect = eff.width / eff.height;
    final drawAspect = rect.height > 0 ? rect.width / rect.height : pcAspect;
    final stretchRatio = pcAspect > 0 ? (drawAspect / pcAspect) : 1.0;

    final pct = (fillRatio * 100).round();
    final summaryText = isPortrait
        ? '竖屏等比防拉伸 · 支持双指缩放漫游'
        : (scaleMode == ViewScaleMode.adaptiveFill
            ? '填充 $pct% · 横向 ${stretchRatio.toStringAsFixed(2)}× · 零裁切'
            : (scaleMode == ViewScaleMode.freeZoom
                ? '双指缩放漫游 · 原比例 1.00×'
                : '原比例完整 · 1.00×'));

    Widget quickPresetBtn(String label, double ratio) {
      final selected = (fillRatio - ratio).abs() < 0.025;
      return Expanded(
        child: Material(
          color: selected ? c.accentSoft : c.surfaceSubtle,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(9),
            side: BorderSide(color: selected ? c.accent : c.divider),
          ),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: () => onCommitFillRatio(ratio),
            child: Container(
              height: 36,
              alignment: Alignment.center,
              child: Text(
                label,
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                  color: selected ? c.accent : c.textPrimary,
                ),
              ),
            ),
          ),
        ),
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          '画面显示',
          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: c.textPrimary),
        ),
        const SizedBox(height: 6),
        Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 8),
          decoration: BoxDecoration(
            color: c.surfaceSubtle,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: c.divider),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '手机 $physW×$physH ($phoneRatio9:9)  ·  电脑 $pcW×$pcH ($pcRatio9:9)',
                style: TextStyle(
                  fontSize: 11.5,
                  color: c.textSecondary,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
              const SizedBox(height: 2),
              Text(
                summaryText,
                style: TextStyle(
                  fontSize: 12,
                  color: c.ok,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 8),
        Row(
          children: ViewScaleMode.values.map((m) {
            final selected = scaleMode == m;
            final shortLabel = switch (m) {
              ViewScaleMode.adaptiveFill => '自适应铺满',
              ViewScaleMode.contain => '原比例',
              ViewScaleMode.freeZoom => '自由缩放',
            };
            return Expanded(
              child: Padding(
                padding: EdgeInsets.only(right: m == ViewScaleMode.values.last ? 0 : 6),
                child: Material(
                  color: selected ? c.accentSoft : c.surfaceSubtle,
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(9),
                    side: BorderSide(color: selected ? c.accent : c.divider),
                  ),
                  clipBehavior: Clip.antiAlias,
                  child: InkWell(
                    onTap: () => onChangeScaleMode(m),
                    child: Container(
                      height: 38,
                      alignment: Alignment.center,
                      child: Text(
                        shortLabel,
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                          color: selected ? c.accent : c.textPrimary,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            );
          }).toList(),
        ),
        if (scaleMode == ViewScaleMode.adaptiveFill) ...[
          const SizedBox(height: 8),
          Row(
            children: [
              Text('黑边填充度', style: TextStyle(fontSize: 12, color: c.textSecondary)),
              const Spacer(),
              Text(
                '$pct%',
                style: TextStyle(
                  fontSize: 12,
                  color: c.accent,
                  fontWeight: FontWeight.w600,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ],
          ),
          SliderTheme(
            data: SliderTheme.of(context).copyWith(
              trackHeight: 3,
              thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 7),
              overlayShape: const RoundSliderOverlayShape(overlayRadius: 14),
            ),
            child: Slider(
              value: fillRatio,
              min: 0.0,
              max: 1.0,
              divisions: 20,
              onChanged: onPreviewFillRatio,
              onChangeEnd: onCommitFillRatio,
            ),
          ),
          Row(
            children: [
              quickPresetBtn('50% 均衡', 0.5),
              const SizedBox(width: 6),
              quickPresetBtn('80% 避挖孔', 0.8),
              const SizedBox(width: 6),
              quickPresetBtn('100% 全满', 1.0),
            ],
          ),
        ],
      ],
    );
  }

  Widget _buildMachQualityPanel(BuildContext context) {
    final c = context.adColors;
    final cfg = session.machConfig;
    final caps = session.currentMachCaps;
    final maxHz = session.hostDisplayRefreshHz > 0 ? session.hostDisplayRefreshHz : 60;
    final effectiveMbps = ((caps?.maxBitrateKbps ?? cfg.maxBitrateKbps) / 1000).round();
    final relayCapped = session.relayMaxBitrateKbps != null &&
        session.relayMaxBitrateKbps! > 0 &&
        cfg.maxBitrateKbps > session.relayMaxBitrateKbps!;

    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: c.surfaceSubtle,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.accent.withValues(alpha: 0.45)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.bolt_rounded, size: 16, color: c.accent),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  '音爆 · 满码控制台',
                  style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: c.textPrimary),
                ),
              ),
              TextButton(
                onPressed: session.engineSwitching
                    ? null
                    : () => session.switchEngineMode(EngineMode.cruise),
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                child: const Text('切回巡航', style: TextStyle(fontSize: 12)),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Row(
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                decoration: BoxDecoration(
                  color: c.accentSoft,
                  borderRadius: BorderRadius.circular(6),
                ),
                child: Text(
                  '1:1 原生已锁定 · 屏幕 ${maxHz}Hz',
                  style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: c.accentText),
                ),
              ),
              if (relayCapped) ...[
                const SizedBox(width: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                  decoration: BoxDecoration(
                    color: c.warn.withValues(alpha: 0.2),
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Text(
                    '中继限速 ${effectiveMbps}M',
                    style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: c.warn),
                  ),
                ),
              ],
            ],
          ),
          if (session.machFallbackNotice != null) ...[
            const SizedBox(height: 6),
            Text(
              session.machFallbackNotice!,
              style: TextStyle(fontSize: 11.5, color: c.warn),
            ),
          ],
          const SizedBox(height: 10),
          Text('目标帧率', style: TextStyle(fontSize: 12, color: c.textSecondary)),
          const SizedBox(height: 6),
          Row(
            children: [
              for (final fps in const [60, 90, 120]) ...[
                if (fps != 60) const SizedBox(width: 6),
                Expanded(
                  child: ChoiceChip(
                    label: Center(
                      child: Text(
                        '${fps}fps',
                        style: const TextStyle(fontSize: 11.5),
                      ),
                    ),
                    selected: cfg.targetFps == fps,
                    onSelected: fps <= maxHz
                        ? (_) => session.updateMachConfig(
                              cfg.copyWith(targetFps: fps),
                              rebuildIfCodecChanged: false,
                            )
                        : null,
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 10),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text('满码率上限', style: TextStyle(fontSize: 12, color: c.textSecondary)),
              Text(
                '${(cfg.maxBitrateKbps / 1000).round()} Mbps',
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w700,
                  color: c.accent,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ],
          ),
          Slider(
            value: (cfg.maxBitrateKbps / 1000).clamp(20, 80).toDouble(),
            min: 20,
            max: 80,
            divisions: 12,
            onChanged: (v) {
              session.updateMachConfig(
                cfg.copyWith(maxBitrateKbps: v.round() * 1000),
                rebuildIfCodecChanged: false,
              );
            },
          ),
          const SizedBox(height: 4),
          Text('编码偏好（切换约 1 秒重建通道）', style: TextStyle(fontSize: 12, color: c.textSecondary)),
          const SizedBox(height: 6),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final item in const [
                ('auto', '自动'),
                ('hevc', 'HEVC'),
                ('h264', 'H.264'),
                ('av1', 'AV1'),
              ])
                ChoiceChip(
                  label: Text(item.$2, style: const TextStyle(fontSize: 11.5)),
                  selected: cfg.codecPreference == item.$1,
                  onSelected: (_) => session.updateMachConfig(
                    cfg.copyWith(codecPreference: item.$1),
                    rebuildIfCodecChanged: true,
                  ),
                ),
            ],
          ),
          const SizedBox(height: 8),
          Text('底层管线（异常自动回退 WebRTC）', style: TextStyle(fontSize: 12, color: c.textSecondary)),
          const SizedBox(height: 6),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final item in const [
                ('auto', '原生硬解优先'),
                ('webrtc_only', 'WebRTC 兼容'),
              ])
                ChoiceChip(
                  label: Text(item.$2, style: const TextStyle(fontSize: 11.5)),
                  selected: cfg.pipelinePreference == item.$1,
                  onSelected: (_) => session.updateMachConfig(
                    cfg.copyWith(pipelinePreference: item.$1),
                    rebuildIfCodecChanged: true,
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildDrawerVideoTab(BuildContext context) {
    final c = context.adColors;
    final presets = ScenePreset.values;
    final rows = <Widget>[];
    for (var i = 0; i < presets.length; i += 2) {
      final left = presets[i];
      final right = i + 1 < presets.length ? presets[i + 1] : null;
      Widget presetTile(ScenePreset p) {
        final selected = preset == p;
        return Expanded(
          child: Material(
            color: selected ? c.accentSoft : c.surfaceSubtle,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(10),
              side: BorderSide(color: selected ? c.accent : c.divider),
            ),
            clipBehavior: Clip.antiAlias,
            child: InkWell(
              onTap: () => onApplyPreset(p),
              child: ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 50),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      Text(
                        p.label,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: selected ? c.accent : c.textPrimary,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        _shortPresetSpec(p),
                        style: TextStyle(
                          fontSize: 11,
                          color: c.textSecondary,
                          fontFeatures: const [FontFeature.tabularFigures()],
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        );
      }

      rows.add(
        Padding(
          padding: const EdgeInsets.only(bottom: 6),
          child: Row(
            children: [
              presetTile(left),
              const SizedBox(width: 6),
              if (right != null) presetTile(right) else const Spacer(),
            ],
          ),
        ),
      );
    }

    RemoteDisplayInfo? activeDisp;
    for (final d in session.displays) {
      if (d.id == session.activeDisplayId) {
        activeDisp = d;
        break;
      }
    }
    activeDisp ??= session.displays.isNotEmpty ? session.displays.first : null;
    final displayLabel = activeDisp?.label.isNotEmpty == true
        ? activeDisp!.label
        : (activeDisp?.isPrimary == false ? '副屏' : '主屏');
    final hostScaleFactor = activeDisp?.scaleFactor ?? 1.0;

    if (showManualDisplayModes && session.hostDisplayModes != null) {
      final snap = session.hostDisplayModes!;
      final currentMode = snap.current ?? session.hostDisplayModeState.currentMode;
      final currentDevice = snap.deviceName.isNotEmpty
          ? snap.deviceName
          : session.hostDisplayModeState.deviceName;
      final originalForCurrent =
          session.hostDisplayModeState.originalModeForDevice(currentDevice);
      final grouped = groupDisplayModes(
        modes: snap.modes,
        currentMode: currentMode,
        originalMode: originalForCurrent,
      );
      final touchMode = pickTouchFriendlyMode(
        modes: snap.modes,
        currentMode: currentMode,
        hostScaleFactor: hostScaleFactor,
      );
      return StageManualDisplayModeList(
        grouped: grouped,
        currentMode: currentMode,
        originalMode: originalForCurrent,
        recommendedMode: touchMode,
        onBack: onCloseManualDisplayModes,
        onSelect: (m) {
          onSelectHostDisplayMode?.call(m);
        },
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        StageHostDisplayModePanel(
          controlEnabled: session.controlEnabled,
          displayLabel: displayLabel,
          hostScaleFactor: hostScaleFactor,
          snapshot: session.hostDisplayModes,
          modeState: session.hostDisplayModeState,
          loading: session.hostDisplayModesLoading,
          scaleMode: scaleMode,
          fillRatio: fillRatio,
          onRefresh: () => onRefreshHostDisplayModes?.call(),
          onSelectMode: (m) => onSelectHostDisplayMode?.call(m),
          onRevert: (dev) => onRevertHostDisplayMode?.call(dev),
          onOpenManualList: (grouped) => onOpenManualDisplayModes?.call(grouped),
        ),
        const SizedBox(height: 14),
        if (session.engineMode == EngineMode.mach) ...[
          _buildMachQualityPanel(context),
        ] else ...[
          Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '巡航 · 画面清晰度',
                      style: TextStyle(fontSize: 13, color: c.textPrimary, fontWeight: FontWeight.w600),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '调整传输清晰度与帧率，不改变电脑桌面大小',
                      style: TextStyle(fontSize: 11.5, color: c.textSecondary),
                    ),
                  ],
                ),
              ),
              TextButton.icon(
                onPressed: session.engineSwitching
                    ? null
                    : () => session.switchEngineMode(EngineMode.mach),
                icon: const Icon(Icons.bolt_rounded, size: 15),
                label: const Text('切至音爆', style: TextStyle(fontSize: 12)),
              ),
            ],
          ),
          const SizedBox(height: 8),
          ...rows,
          const SizedBox(height: 10),
          ListenableBuilder(
            listenable: session,
            builder: (context, _) {
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '巡航 · GPU 锐化（CAS）',
                    style: TextStyle(fontSize: 12.5, color: c.textPrimary, fontWeight: FontWeight.w600),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    CruiseCasShaderController.isShaderSupported
                        ? '本地零流量锐化小字与代码边缘'
                        : '当前渲染器不支持着色器，自动启用高阶缩放滤波',
                    style: TextStyle(fontSize: 11, color: c.textSecondary),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      for (final lvl in CruiseCasLevel.values) ...[
                        if (lvl != CruiseCasLevel.off) const SizedBox(width: 6),
                        Expanded(
                          child: Material(
                            color: session.cruiseCasLevel == lvl ? c.accentSoft : c.surfaceSubtle,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(10),
                              side: BorderSide(
                                color: session.cruiseCasLevel == lvl ? c.accent : c.divider,
                              ),
                            ),
                            child: InkWell(
                              borderRadius: BorderRadius.circular(10),
                              onTap: () => session.setCruiseCasLevel(lvl),
                              child: Padding(
                                padding: const EdgeInsets.symmetric(vertical: 8),
                                child: Center(
                                  child: Text(
                                    lvl.label,
                                    style: TextStyle(
                                      fontSize: 12,
                                      fontWeight: session.cruiseCasLevel == lvl
                                          ? FontWeight.w600
                                          : FontWeight.w500,
                                      color: session.cruiseCasLevel == lvl
                                          ? c.accent
                                          : c.textPrimary,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 10),
                  Builder(
                    builder: (context) {
                      final decision = session.resolveCruiseCodecDecision();
                      final isHevcSelected = session.cruiseSmartHevcEnabled;
                      final String subtitleText;
                      final Color subtitleColor;
                      if (!isHevcSelected) {
                        subtitleText = '通用硬编 · 延迟最低，兼容性最好';
                        subtitleColor = c.textSecondary;
                      } else if (decision.preferHevc) {
                        subtitleText = '双端真硬编/硬解就绪 · 优先 HEVC（实验性）';
                        subtitleColor = c.textSecondary;
                      } else if (decision.reason == 'runtime_overload_fallback') {
                        subtitleText = '已自动回退 H.264（点击「优先 HEVC」可重试）';
                        subtitleColor = c.warn;
                      } else {
                        subtitleText = '当前设备不支持双端 HEVC 硬编/硬解，自动走 H.264';
                        subtitleColor = c.textSecondary;
                      }
                      return Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            '巡航 · 视频编码',
                            style: TextStyle(fontSize: 12.5, color: c.textPrimary, fontWeight: FontWeight.w600),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            subtitleText,
                            style: TextStyle(fontSize: 11, color: subtitleColor),
                          ),
                          const SizedBox(height: 6),
                          Row(
                            children: [
                              for (final (i, opt) in const [
                                (false, 'H.264 通用'),
                                (true, '优先 HEVC'),
                              ].indexed) ...[
                                if (i > 0) const SizedBox(width: 6),
                                Expanded(
                                  child: Material(
                                    color: isHevcSelected == opt.$1 ? c.accentSoft : c.surfaceSubtle,
                                    shape: RoundedRectangleBorder(
                                      borderRadius: BorderRadius.circular(10),
                                      side: BorderSide(
                                        color: isHevcSelected == opt.$1 ? c.accent : c.divider,
                                      ),
                                    ),
                                    child: InkWell(
                                      borderRadius: BorderRadius.circular(10),
                                      onTap: () => session.setCruiseSmartHevcEnabled(opt.$1),
                                      child: Padding(
                                        padding: const EdgeInsets.symmetric(vertical: 8),
                                        child: Center(
                                          child: Text(
                                            opt.$2,
                                            style: TextStyle(
                                              fontSize: 12,
                                              fontWeight: isHevcSelected == opt.$1
                                                  ? FontWeight.w600
                                                  : FontWeight.w500,
                                              color: isHevcSelected == opt.$1
                                                  ? c.accent
                                                  : c.textPrimary,
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                              ],
                            ],
                          ),
                        ],
                      );
                    },
                  ),
                ],
              );
            },
          ),
        ],
        const SizedBox(height: 10),
        _buildResolutionAdapterSection(context),
        if (onChangeStreamOrientation != null) ...[
          const SizedBox(height: 12),
          Text('屏幕方向', style: TextStyle(fontSize: 12.5, color: c.textSecondary)),
          const SizedBox(height: 6),
          Row(
            children: [
              for (final (i, opt) in const [
                ('landscape', '横屏'),
                ('portrait', '竖屏'),
                ('auto', '跟随系统'),
              ].indexed) ...[
                if (i > 0) const SizedBox(width: 8),
                Expanded(
                  child: Material(
                    color: streamOrientation == opt.$1 ? c.accentSoft : c.surfaceSubtle,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(10),
                      side: BorderSide(
                        color: streamOrientation == opt.$1 ? c.accent : c.divider,
                      ),
                    ),
                    clipBehavior: Clip.antiAlias,
                    child: InkWell(
                      onTap: () => onChangeStreamOrientation!(opt.$1),
                      child: Container(
                        height: 40,
                        alignment: Alignment.center,
                        child: Text(
                          opt.$2,
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: streamOrientation == opt.$1
                                ? FontWeight.w600
                                : FontWeight.w400,
                            color: streamOrientation == opt.$1 ? c.accent : c.textPrimary,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ],
          ),
        ],
        if (session.displays.length > 1) ...[
          const SizedBox(height: 12),
          Text('切换电脑显示器', style: TextStyle(fontSize: 12.5, color: c.textSecondary)),
          const SizedBox(height: 6),
          Wrap(
            spacing: 8,
            runSpacing: 6,
            children: session.displays
                .map(
                  (d) => ChoiceChip(
                    label: Text(d.label, style: const TextStyle(fontSize: 12)),
                    selected: session.activeDisplayId == d.id,
                    onSelected: (_) {
                      if (onSwitchDisplay != null) {
                        onSwitchDisplay!(d.id);
                      } else {
                        session.switchDisplay(d.id);
                      }
                    },
                  ),
                )
                .toList(),
          ),
        ],
      ],
    );
  }

  Widget _buildDrawerControlTab(BuildContext context) {
    final c = context.adColors;

    Widget modeCard(InputControlMode m, String desc) {
      final selected = inputMode == m;
      return Expanded(
        child: Material(
          color: selected ? c.accentSoft : c.surfaceSubtle,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
            side: BorderSide(color: selected ? c.accent : c.divider),
          ),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: () => onChangeInputMode(m),
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 58),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 10),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Text(
                      m.label,
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: selected ? c.accent : c.textPrimary,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      desc,
                      style: TextStyle(fontSize: 11.5, color: c.textSecondary),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
    }

    final hints = [('auto', '自动硬编'), ('detail', '锐利硬编'), ('text', '文字锐化')];

    final commonSwitches = <Widget>[];
    if (inputMode == InputControlMode.touchpad && onChangeTouchpadSplitLayout != null) {
      commonSwitches.add(
        SwitchListTile.adaptive(
          dense: true,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          title: Text(
            '分体触控板（拖拽锁 + 边缘滚轮）',
            style: TextStyle(fontSize: 12.5, color: c.textPrimary),
          ),
          value: touchpadSplitLayout,
          onChanged: onChangeTouchpadSplitLayout,
        ),
      );
    }
    if (inputMode == InputControlMode.touchpad &&
        onChangeTouchpadLeftHanded != null &&
        touchpadSplitLayout) {
      commonSwitches.add(
        SwitchListTile.adaptive(
          dense: true,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          title: Text(
            '左手镜像（按键移至右下 · 滚轮移至左侧）',
            style: TextStyle(fontSize: 12, color: c.textSecondary),
          ),
          value: touchpadLeftHanded,
          onChanged: onChangeTouchpadLeftHanded,
        ),
      );
    }
    if (onToggleShortcutBar != null) {
      commonSwitches.add(
        SwitchListTile.adaptive(
          dense: true,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          title: Text(
            '快捷组合键悬浮条',
            style: TextStyle(fontSize: 12.5, color: c.textPrimary),
          ),
          value: showShortcutBar,
          onChanged: onToggleShortcutBar,
        ),
      );
    }
    if (onTogglePrivacyCurtain != null) {
      final pc = session.privacyCurtain;
      final canToggle = pc.supported && pc.allowRemote && session.controlEnabled;
      String subtitle;
      if (!session.controlEnabled) {
        subtitle = '当前为只读模式，无法切换隐私幕布';
      } else if (!pc.supported) {
        subtitle = pc.reason.isNotEmpty
            ? pc.reason
            : '电脑端不支持隐私幕布（需 Windows 10 2004+）';
      } else if (!pc.allowRemote) {
        subtitle = '需在电脑端开启“允许远端隐私幕布”';
      } else {
        subtitle = pc.active ? '电脑物理屏幕已黑屏防窥' : '隐藏电脑物理屏幕，仅手机可见';
      }
      commonSwitches.add(
        SwitchListTile.adaptive(
          dense: true,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          title: Text(
            '电脑防窥黑屏（隐私幕布）',
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w500,
              color: canToggle ? c.textPrimary : c.textTertiary,
            ),
          ),
          subtitle: Text(
            subtitle,
            style: TextStyle(fontSize: 11.5, color: c.textSecondary),
          ),
          value: pc.active,
          onChanged: canToggle ? onTogglePrivacyCurtain : null,
        ),
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          '触控方式',
          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: c.textPrimary),
        ),
        const SizedBox(height: 8),
        Row(
          children: [
            modeCard(InputControlMode.direct, '指哪点哪 · 长按右键'),
            const SizedBox(width: 8),
            modeCard(InputControlMode.touchpad, '双指滚轮 · 相对移动'),
          ],
        ),
        if (commonSwitches.isNotEmpty) ...[
          const SizedBox(height: 10),
          Material(
            color: c.surfaceSubtle,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(12),
              side: BorderSide(color: c.divider),
            ),
            clipBehavior: Clip.antiAlias,
            child: Column(
              children: [
                for (int i = 0; i < commonSwitches.length; i++) ...[
                  if (i > 0) Divider(height: 1, thickness: 1, color: c.divider),
                  commonSwitches[i],
                ],
              ],
            ),
          ),
        ],
        const SizedBox(height: 12),
        Text(
          '输入与剪贴板',
          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: c.textPrimary),
        ),
        const SizedBox(height: 8),
        SizedBox(
          width: double.infinity,
          height: 44,
          child: OutlinedButton.icon(
            onPressed: onToggleVkb,
            icon: const Icon(Icons.keyboard_rounded, size: 17),
            label: Text(showVkb ? '隐藏虚拟键盘' : '打开虚拟键盘 / 中文输入'),
          ),
        ),
        const SizedBox(height: 8),
        Row(
          children: [
            Expanded(
              child: SizedBox(
                height: 44,
                child: OutlinedButton(
                  onPressed: onPullClipboard,
                  child: const Text('拉电脑剪贴板', style: TextStyle(fontSize: 12.5)),
                ),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: SizedBox(
                height: 44,
                child: OutlinedButton(
                  onPressed: onPushClipboard,
                  child: const Text('发手机剪贴板', style: TextStyle(fontSize: 12.5)),
                ),
              ),
            ),
          ],
        ),
        if (onPickAndSendClipboardImage != null) ...[
          const SizedBox(height: 8),
          SizedBox(
            width: double.infinity,
            height: 44,
            child: OutlinedButton.icon(
              onPressed: onPickAndSendClipboardImage,
              icon: const Icon(Icons.image_outlined, size: 16),
              label: const Text('选图粘贴到电脑剪贴板 (PNG)', style: TextStyle(fontSize: 12.5)),
            ),
          ),
        ],
        const SizedBox(height: 12),
        Material(
          color: c.surfaceSubtle,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
            side: BorderSide(color: c.divider),
          ),
          clipBehavior: Clip.antiAlias,
          child: Theme(
            data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
            child: ExpansionTile(
              initiallyExpanded: false,
              tilePadding: const EdgeInsets.symmetric(horizontal: 12),
              childrenPadding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
              title: Text(
                '进阶操控与编码',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: c.textPrimary,
                ),
              ),
              subtitle: Text(
                '外接鼠标捕获 · 自动剪贴板 · 编码与 HEVC',
                style: TextStyle(fontSize: 11.5, color: c.textSecondary),
              ),
              children: [
                Align(
                  alignment: Alignment.centerLeft,
                  child: Text(
                    'PC 编码策略',
                    style: TextStyle(fontSize: 12, color: c.textSecondary),
                  ),
                ),
                const SizedBox(height: 6),
                Row(
                  children: hints.map((pair) {
                    final selected = contentHint == pair.$1;
                    return Expanded(
                      child: Padding(
                        padding: EdgeInsets.only(right: pair == hints.last ? 0 : 6),
                        child: Material(
                          color: selected ? c.accentSoft : c.surface,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(8),
                            side: BorderSide(color: selected ? c.accent : c.divider),
                          ),
                          clipBehavior: Clip.antiAlias,
                          child: InkWell(
                            onTap: () => onChangeContentHint(pair.$1),
                            child: Container(
                              height: 36,
                              alignment: Alignment.center,
                              child: Text(
                                pair.$2,
                                style: TextStyle(
                                  fontSize: 11.5,
                                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                                  color: selected ? c.accent : c.textPrimary,
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    );
                  }).toList(),
                ),
                if (session.engineMode == EngineMode.mach) ...[
                  const SizedBox(height: 10),
                  Align(
                    alignment: Alignment.centerLeft,
                    child: Text(
                      '视频编码格式偏好（重连后生效）',
                      style: TextStyle(fontSize: 12, color: c.textSecondary),
                    ),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Expanded(
                        child: Material(
                          color: !preferHevc ? c.accentSoft : c.surface,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(8),
                            side: BorderSide(color: !preferHevc ? c.accent : c.divider),
                          ),
                          clipBehavior: Clip.antiAlias,
                          child: InkWell(
                            onTap: () => onChangePreferHevc(false),
                            child: Container(
                              height: 38,
                              alignment: Alignment.center,
                              child: Text(
                                'H.264 通用硬解',
                                style: TextStyle(
                                  fontSize: 11.5,
                                  fontWeight: !preferHevc ? FontWeight.w600 : FontWeight.w400,
                                  color: !preferHevc ? c.accent : c.textPrimary,
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Material(
                          color: preferHevc ? c.accentSoft : c.surface,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(8),
                            side: BorderSide(color: preferHevc ? c.accent : c.divider),
                          ),
                          clipBehavior: Clip.antiAlias,
                          child: InkWell(
                            onTap: () => onChangePreferHevc(true),
                            child: Container(
                              height: 38,
                              alignment: Alignment.center,
                              child: Text(
                                'H.265 (HEVC)',
                                style: TextStyle(
                                  fontSize: 11.5,
                                  fontWeight: preferHevc ? FontWeight.w600 : FontWeight.w400,
                                  color: preferHevc ? c.accent : c.textPrimary,
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
                const SizedBox(height: 6),
                SwitchListTile.adaptive(
                  contentPadding: EdgeInsets.zero,
                  dense: true,
                  title: Text(
                    '外接鼠标无限边界捕获',
                    style: TextStyle(fontSize: 12, color: c.textPrimary),
                  ),
                  subtitle: Text(
                    '外接实体鼠标全屏零边界相对移动；打开抽屉或键盘时自动暂释',
                    style: TextStyle(fontSize: 11, color: c.textSecondary),
                  ),
                  value: pointerCaptureEnabled,
                  onChanged: onChangePointerCapture,
                ),
                SwitchListTile.adaptive(
                  contentPadding: EdgeInsets.zero,
                  dense: true,
                  title: Text(
                    '切回前台自动同步剪贴板',
                    style: TextStyle(fontSize: 12, color: c.textPrimary),
                  ),
                  subtitle: Text(
                    '切回 App 且允许操控时，自动把手机新复制的文本发往电脑',
                    style: TextStyle(fontSize: 11, color: c.textSecondary),
                  ),
                  value: autoSyncClipboard,
                  onChanged: onChangeAutoClipboard,
                ),
                if (onChangeKeyRemapMode != null) ...[
                  Divider(height: 16, color: c.divider),
                  Text(
                    '外接键盘 Cmd ↔ Ctrl 映射',
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: c.textPrimary,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    '切换前自动释放远端修饰键防粘键',
                    style: TextStyle(fontSize: 11, color: c.textSecondary),
                  ),
                  const SizedBox(height: 8),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: [
                      for (final mode in KeyRemapMode.values)
                        ChoiceChip(
                          label: Text(
                            mode.labelZh,
                            style: const TextStyle(fontSize: 11.5),
                          ),
                          selected: keyRemapMode == mode,
                          onSelected: (_) => onChangeKeyRemapMode!(mode),
                        ),
                    ],
                  ),
                ],
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildDrawerToolsTab(BuildContext context) {
    final c = context.adColors;

    Widget toolTile({
      required IconData icon,
      required String title,
      required String subtitle,
      required VoidCallback onTap,
      bool active = false,
    }) {
      return Expanded(
        child: Material(
          color: active ? c.accentSoft : c.surfaceSubtle,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
            side: BorderSide(color: active ? c.accent : c.divider),
          ),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: onTap,
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 68),
              child: Padding(
                padding: const EdgeInsets.all(11),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Icon(
                      icon,
                      size: 19,
                      color: active ? c.accent : c.textSecondary,
                    ),
                    const SizedBox(height: 6),
                    Text(
                      title,
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w600,
                        color: c.textPrimary,
                      ),
                    ),
                    const SizedBox(height: 1),
                    Text(
                      subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 11, color: c.textSecondary),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
    }

    final hasAudio = session.hostAudioEnabled;
    final audioLabel = !hasAudio
        ? '点此开启'
        : (session.audioMuted ? '已静音 · 恢复' : '同步中 · 关闭');

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            toolTile(
              icon: (!hasAudio || session.audioMuted) ? Icons.volume_off : Icons.volume_up,
              title: '电脑声音',
              subtitle: audioLabel,
              active: hasAudio && !session.audioMuted,
              onTap: onToggleAudio,
            ),
            const SizedBox(width: 8),
            toolTile(
              icon: Icons.speed_rounded,
              title: '状态悬浮条',
              subtitle: showHud ? '已开启' : '已隐藏',
              active: showHud,
              onTap: onToggleHud,
            ),
          ],
        ),
        const SizedBox(height: 8),
        Row(
          children: [
            toolTile(
              icon: Icons.picture_in_picture_alt_rounded,
              title: '画中画小窗',
              subtitle: '悬浮继续看屏',
              onTap: onEnterPip,
            ),
            const SizedBox(width: 8),
            toolTile(
              icon: Icons.refresh_rounded,
              title: '重连会话',
              subtitle: '刷新视频链路',
              onTap: onReconnect,
            ),
          ],
        ),
        const SizedBox(height: 12),
        Text(
          '双向文件互传',
          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: c.textPrimary),
        ),
        const SizedBox(height: 6),
        ListenableBuilder(
          listenable: session,
          builder: (_, _) {
            final ready = session.fileChannelReady;
            final active = session.activeFileTransfer;
            final history = session.recentTransfers;
            return Container(
              width: double.infinity,
              padding: const EdgeInsets.all(11),
              decoration: BoxDecoration(
                color: c.surfaceSubtle,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: c.divider),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: double.infinity,
                    height: 44,
                    child: FilledButton.tonalIcon(
                      onPressed: (!ready || active != null) ? null : onPickAndSendFile,
                      icon: const Icon(Icons.upload_file_rounded, size: 17),
                      label: Text(
                        ready ? '选择文件发送给电脑' : '文件通道等待就绪...',
                        style: const TextStyle(fontSize: 12.5),
                      ),
                    ),
                  ),
                  if (active != null) ...[
                    const SizedBox(height: 8),
                    Text(
                      '${active.isOutgoing ? "↑ 发送" : "↓ 接收"} ${active.name} (${_formatFileBytes(active.transferredBytes)} / ${_formatFileBytes(active.totalBytes)})',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11.5,
                        color: c.accent,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                    const SizedBox(height: 4),
                    LinearProgressIndicator(
                      value: active.progress,
                      minHeight: 4,
                      borderRadius: BorderRadius.circular(4),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      active.message,
                      style: TextStyle(fontSize: 11, color: c.textSecondary),
                    ),
                  ] else if (history.isEmpty) ...[
                    const SizedBox(height: 6),
                    Text(
                      '电脑发来的文件将自动保存至 Download/AirDesk',
                      style: TextStyle(fontSize: 11.5, color: c.textSecondary),
                    ),
                  ],
                  for (final item in history.take(3)) ...[
                    const SizedBox(height: 5),
                    Text(
                      '${item.state == FileTransferState.completed ? "✓" : "✕"} ${item.isOutgoing ? "发出" : "收到"} ${item.name}${item.savedPath != null ? " (${item.savedPath})" : ""}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11.5,
                        color: item.state == FileTransferState.completed ? c.ok : c.danger,
                      ),
                    ),
                  ],
                ],
              ),
            );
          },
        ),
        const SizedBox(height: 12),
        Text(
          '实时链路状态',
          style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: c.textPrimary),
        ),
        const SizedBox(height: 6),
        ListenableBuilder(
          listenable: session,
          builder: (_, _) {
            final t = session.telemetry;
            final rttStr = t.rttMs != null ? '${t.rttMs}ms' : '--';
            final encHw = t.txHw == null ? '' : (t.txHw! ? '硬编' : '软编');
            final decHw = t.rxHw == null ? '' : (t.rxHw! ? '硬解' : '软解');
            return Container(
              width: double.infinity,
              padding: const EdgeInsets.all(11),
              decoration: BoxDecoration(
                color: c.surfaceSubtle,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: c.divider),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '编码 ${t.txW ?? "--"}×${t.txH ?? "--"} @ ${t.txFps ?? "--"}fps · $encHw ${t.encodeMs ?? "--"}ms · RTT $rttStr',
                    style: TextStyle(
                      fontSize: 11.5,
                      color: c.textPrimary,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '解码 ${t.rxFps ?? "--"}fps · $decHw ${t.decodeMs ?? "--"}ms · 缓冲 ${t.jbMs ?? "--"}ms · 掉帧 ${t.dropped ?? 0}',
                    style: TextStyle(
                      fontSize: 11.5,
                      color: c.textSecondary,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ],
              ),
            );
          },
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    final tabLabels = ['画面', '操控', '工具'];
    final ctrlEnabled = session.controlEnabled;
    final hasAudio = session.hostAudioEnabled && !session.audioMuted;

    return Container(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
      decoration: BoxDecoration(
        color: const Color(0xEB141519),
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: const Color(0x1FFFFFFF)),
        boxShadow: const [BoxShadow(color: Colors.black54, blurRadius: 20)],
      ),
      child: Column(
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
                decoration: BoxDecoration(
                  color: (ctrlEnabled ? c.ok : c.warn).withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(99),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 7,
                      height: 7,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: ctrlEnabled ? c.ok : c.warn,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      ctrlEnabled ? '允许操控' : '仅观看',
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: ctrlEnabled ? c.ok : c.warn,
                      ),
                    ),
                  ],
                ),
              ),
              const Spacer(),
              IconButton(
                tooltip: '声音开关',
                visualDensity: VisualDensity.compact,
                onPressed: onToggleAudio,
                icon: Icon(
                  hasAudio ? Icons.volume_up_rounded : Icons.volume_off_rounded,
                  size: 19,
                  color: hasAudio ? c.accent : c.textSecondary,
                ),
              ),
              IconButton(
                tooltip: '状态悬浮条',
                visualDensity: VisualDensity.compact,
                onPressed: onToggleHud,
                icon: Icon(
                  Icons.speed_rounded,
                  size: 19,
                  color: showHud ? c.ok : c.textSecondary,
                ),
              ),
              IconButton(
                tooltip: '断开连接',
                visualDensity: VisualDensity.compact,
                onPressed: onExitStage,
                icon: Icon(
                  Icons.power_settings_new_rounded,
                  size: 19,
                  color: c.danger,
                ),
              ),
              IconButton(
                tooltip: '收起',
                visualDensity: VisualDensity.compact,
                onPressed: onCloseDrawer,
                icon: Icon(Icons.close_rounded, size: 19, color: c.textSecondary),
              ),
            ],
          ),
          const SizedBox(height: 8),
          ListenableBuilder(
            listenable: session,
            builder: (context, _) {
              final isLocalFree = session.isCurrentTrafficLocalFree;
              final isTurn = session.telemetry.routeTransport == 'TURN 中继';
              final wanBytes = session.sessionWanTrafficBytes;
              final localBytes = session.sessionLocalTrafficBytes;
              final isMixed = wanBytes > 0 && localBytes > 0;
              final showAsLocalFree = !isMixed &&
                  (localBytes > 0 || (wanBytes == 0 && isLocalFree));
              final badgeText = isMixed
                  ? '外网 ${formatTrafficBytes(wanBytes)} · 免流 ${formatTrafficBytes(localBytes)}'
                  : (showAsLocalFree
                      ? '免流 ${formatTrafficBytes(localBytes)}'
                      : '外网 ${formatTrafficBytes(wanBytes)}');
              final badgeBg = isMixed
                  ? c.warnSoft
                  : (showAsLocalFree ? c.okSoft : (isTurn ? c.warnSoft : c.surfaceHover));
              final badgeFg = isMixed
                  ? c.warn
                  : (showAsLocalFree ? c.ok : (isTurn ? c.warn : c.textSecondary));
              return Container(
                margin: const EdgeInsets.only(bottom: 8),
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                decoration: BoxDecoration(
                  color: c.surfaceSubtle,
                  borderRadius: BorderRadius.circular(9),
                  border: Border.all(color: c.divider),
                ),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        '速率 ↓ ${formatTrafficRate(session.currentRxBytesPerSec)} · ↑ ${formatTrafficRate(session.currentTxBytesPerSec)}',
                        style: TextStyle(
                          fontSize: 11.5,
                          color: c.textPrimary,
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                      decoration: BoxDecoration(
                        color: badgeBg,
                        borderRadius: BorderRadius.circular(5),
                      ),
                      child: Text(
                        badgeText,
                        style: TextStyle(
                          fontSize: 11,
                          color: badgeFg,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                  ],
                ),
              );
            },
          ),
          Container(
            padding: const EdgeInsets.all(3),
            decoration: BoxDecoration(
              color: const Color(0xFF0D0E10),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: c.divider),
            ),
            child: Row(
              children: List.generate(tabLabels.length, (i) {
                final selected = activeTab == i;
                return Expanded(
                  child: GestureDetector(
                    onTap: () => onTabChanged(i),
                    child: Container(
                      height: 36,
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: selected ? c.surfaceSubtle : Colors.transparent,
                        borderRadius: BorderRadius.circular(8),
                        border: selected ? Border.all(color: c.borderStrong) : null,
                      ),
                      child: Text(
                        tabLabels[i],
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                          color: selected ? c.textPrimary : c.textSecondary,
                        ),
                      ),
                    ),
                  ),
                );
              }),
            ),
          ),
          const SizedBox(height: 10),
          Expanded(
            child: SingleChildScrollView(
              child: switch (activeTab) {
                0 => _buildDrawerVideoTab(context),
                1 => _buildDrawerControlTab(context),
                _ => _buildDrawerToolsTab(context),
              },
            ),
          ),
        ],
      ),
    );
  }
}
